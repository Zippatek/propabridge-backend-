#!/usr/bin/env node
/**
 * Pin calibration harness.
 *
 * Answers one question: when we tell a buyer "block tier, about 150 m", is
 * that true?
 *
 * Reads hand-labelled fixtures, runs the resolver over each advert string,
 * measures the distance from the prediction to the on-site truth, and reports
 * the fraction of predictions that actually fell inside the accuracy their
 * tier claims. If a tier is over-claiming, the thresholds in
 * pinPrecisionTier.js are wrong and should move — that is the whole point of
 * having this.
 *
 * Rows marked `pending_ground_truth` are SKIPPED, not scored. We ship a few
 * honest stubs rather than inventing labels; a fabricated ground truth would
 * read as evidence while being worthless.
 *
 * Usage:
 *   node api-gateway/scripts/pin-calibration.js --file data/calibration/durumi.json
 *   node api-gateway/scripts/pin-calibration.js --file ... --persist   # write to DB
 *   node api-gateway/scripts/pin-calibration.js --report               # score stored rows
 */

'use strict';

require('dotenv').config();

const fs = require('fs');
const path = require('path');

const { haversineM } = require('../src/services/landmark/geo');
const { resolveLandmarkPin } = require('../src/services/landmark');

/** What each tier promises. A prediction is "within tier" if it beats this. */
const TIER_ACCURACY_M = {
    rooftop: 15,
    street: 40,
    block: 150,
    // District tier makes no point claim at all, so a point error cannot
    // falsify it. Scored separately as "no claim made".
    district: null,
    unresolved: null,
};

function arg(name, fallback = null) {
    const i = process.argv.indexOf(`--${name}`);
    if (i === -1) return fallback;
    const next = process.argv[i + 1];
    return next && !next.startsWith('--') ? next : true;
}

function loadFixtures(file) {
    const p = path.isAbsolute(file) ? file : path.join(__dirname, '..', file);
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Array.isArray(raw) ? raw : raw.labels || [];
}

function isScorable(label) {
    // Guard against null/'' before coercing: Number(null) is 0, which is
    // finite, and treating a missing label as a coordinate on the equator
    // would silently manufacture ground truth.
    const has = (v) => v != null && v !== '' && Number.isFinite(Number(v));
    return !label.pending_ground_truth && has(label.truth_lat) && has(label.truth_lng);
}

async function predict(label, db) {
    const resolved = await resolveLandmarkPin(
        { text: label.advert_text, db },
        { useModel: false },
    );
    return {
        lat: resolved.pin ? resolved.pin.lat : null,
        lng: resolved.pin ? resolved.pin.lng : null,
        tier: resolved.tier ? resolved.tier.tier : 'unresolved',
        anchor: resolved.anchor_landmark ? resolved.anchor_landmark.name : null,
        candidate_count: resolved.ranking ? resolved.ranking.count : null,
        region_radius_m: resolved.region ? resolved.region.radius_m : null,
        wording: resolved.wording,
    };
}

function score(label, prediction) {
    const claim = TIER_ACCURACY_M[prediction.tier] ?? null;
    if (prediction.lat == null || prediction.lng == null) {
        return { error_m: null, within_tier: null, note: 'no point predicted' };
    }
    const error = haversineM(
        Number(label.truth_lat),
        Number(label.truth_lng),
        prediction.lat,
        prediction.lng,
    );
    return {
        error_m: Math.round(error),
        within_tier: claim == null ? null : error <= claim,
        claimed_m: claim,
    };
}

async function persist(db, label, prediction, scored) {
    await db.query(
        `INSERT INTO pin_calibration_labels
            (label_ref, advert_text, district, state,
             truth_lat, truth_lng, truth_source, truth_note,
             predicted_lat, predicted_lng, predicted_tier, predicted_anchor,
             candidate_count, region_radius_m, error_m, within_tier, predicted_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,NOW())
         ON CONFLICT (label_ref) DO UPDATE SET
             predicted_lat = EXCLUDED.predicted_lat,
             predicted_lng = EXCLUDED.predicted_lng,
             predicted_tier = EXCLUDED.predicted_tier,
             predicted_anchor = EXCLUDED.predicted_anchor,
             candidate_count = EXCLUDED.candidate_count,
             region_radius_m = EXCLUDED.region_radius_m,
             error_m = EXCLUDED.error_m,
             within_tier = EXCLUDED.within_tier,
             predicted_at = NOW(),
             updated_at = NOW()`,
        [
            label.label_ref,
            label.advert_text,
            label.district || null,
            label.state || null,
            label.truth_lat,
            label.truth_lng,
            label.truth_source || 'unknown',
            label.truth_note || null,
            prediction.lat,
            prediction.lng,
            prediction.tier,
            prediction.anchor,
            prediction.candidate_count,
            prediction.region_radius_m,
            scored.error_m,
            scored.within_tier,
        ],
    );
}

function summarise(results) {
    const byTier = {};
    for (const r of results) {
        const t = r.prediction.tier;
        byTier[t] = byTier[t] || { n: 0, scored: 0, within: 0, errors: [] };
        byTier[t].n++;
        if (r.scored && r.scored.within_tier != null) {
            byTier[t].scored++;
            if (r.scored.within_tier) byTier[t].within++;
            byTier[t].errors.push(r.scored.error_m);
        }
    }
    const lines = [];
    for (const [t, s] of Object.entries(byTier)) {
        const claim = TIER_ACCURACY_M[t];
        const median =
            s.errors.length
                ? s.errors.slice().sort((a, b) => a - b)[Math.floor(s.errors.length / 2)]
                : null;
        lines.push({
            tier: t,
            predictions: s.n,
            scored: s.scored,
            claimed_accuracy_m: claim,
            within_claim: s.scored ? `${s.within}/${s.scored}` : 'n/a — no ground truth yet',
            median_error_m: median,
        });
    }
    return lines;
}

async function main() {
    const file = arg('file', 'data/calibration/durumi.json');
    const shouldPersist = Boolean(arg('persist', false));

    let db = null;
    if (shouldPersist || arg('use-db', false)) {
        try {
            db = require('../src/db').pool || require('../src/db');
        } catch (e) {
            console.warn(`[calibration] no database available (${e.message}); running without one.`);
        }
    }

    const labels = loadFixtures(file);
    const scorable = labels.filter(isScorable);
    const pending = labels.filter((l) => !isScorable(l));

    console.log(`\nPin calibration — ${labels.length} label(s) in ${file}`);
    console.log(`  scorable now:            ${scorable.length}`);
    console.log(`  pending ground truth:    ${pending.length}`);
    if (pending.length) {
        console.log(
            '\n  These have no on-site coordinate yet and are NOT scored. Collect a capture-GPS\n' +
            '  or ops reading at the gate, fill truth_lat/truth_lng, and remove\n' +
            '  pending_ground_truth. Do not invent coordinates to fill them in.',
        );
        for (const p of pending) console.log(`    · ${p.label_ref} — ${p.advert_text.slice(0, 70)}`);
    }

    const results = [];
    for (const label of labels) {
        const prediction = await predict(label, db);
        const scored = isScorable(label) ? score(label, prediction) : null;
        results.push({ label, prediction, scored });

        console.log(`\n── ${label.label_ref}`);
        console.log(`   advert:    ${label.advert_text.slice(0, 90)}`);
        console.log(`   tier:      ${prediction.tier}`);
        console.log(`   anchor:    ${prediction.anchor || '—'}`);
        console.log(`   candidates:${prediction.candidate_count ?? '—'}`);
        console.log(`   wording:   ${prediction.wording}`);
        if (scored) {
            console.log(`   error:     ${scored.error_m}m against a ${scored.claimed_m ?? 'n/a'}m claim → ${scored.within_tier === null ? 'no point claim' : scored.within_tier ? 'WITHIN' : 'OUTSIDE'}`);
        } else {
            console.log('   error:     not scored — no ground truth');
        }

        if (shouldPersist && db && scored) {
            try {
                await persist(db, label, prediction, scored);
            } catch (e) {
                console.warn(`   persist failed: ${e.message}`);
            }
        }
    }

    console.log('\n── Summary by tier ──');
    console.table(summarise(results));

    if (!scorable.length) {
        console.log(
            '\nNo tier accuracy can be claimed yet: there is no ground truth in this file.\n' +
            'The harness runs end to end, but the calibration numbers are genuinely unknown\n' +
            'until on-site coordinates are collected.',
        );
    }
    process.exit(0);
}

if (require.main === module) {
    main().catch((e) => {
        console.error('calibration failed:', e);
        process.exit(1);
    });
}

module.exports = { TIER_ACCURACY_M, isScorable, score, summarise, loadFixtures };
