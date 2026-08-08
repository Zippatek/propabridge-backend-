/**
 * verificationOutcomes — the outcome label ledger (Track C of the data-moat plan).
 *
 * The gap this closes: we issue a verdict and the story ends. Nothing records
 * whether the property turned out to be real, whether the inspection happened,
 * whether a deal closed, or whether anyone complained. Every threshold in the
 * scoring path is therefore an uncalibrated guess that can never be corrected,
 * because there is no ground truth to check it against.
 *
 * Two rules make this table worth having:
 *
 *   1. Append-only. Labels are observations, not opinions to be revised.
 *   2. Every label freezes the decision snapshot — the trust score, band,
 *      coverage, cap reason, open findings, pin provenance and VOS tier AS THEY
 *      WERE when the label was observed. Without that freeze the label is
 *      untrainable: the live verification row keeps moving, so six months later
 *      you cannot tell what we actually claimed at the time.
 *
 * Scoring reads this table via a small documented weight table in
 * `computeTrustScore` (outcomeScoreAdjustment). Frozen snapshots still make
 * future calibration / model training possible — do not drop the freeze.
 */

const OUTCOME_LABELS = new Set([
    'inspection_attended',
    'inspection_no_show',
    'property_matched_listing',
    'property_did_not_exist',
    'wrong_location',
    'seller_not_authorised',
    'price_misrepresented',
    'deal_closed',
    'complaint_raised',
    'listing_withdrawn_unexplained',
]);

const OUTCOME_SOURCES = new Set([
    'looker', 'ops', 'buyer', 'agency', 'payment', 'whatsapp_transcript', 'system',
]);

/**
 * Freeze what we knew and claimed about a listing right now.
 *
 * Read-only and defensive: a missing verification row or a table that predates a
 * migration must not stop a label from being recorded. A label with a thin
 * snapshot is still worth far more than no label.
 */
async function freezeDecisionSnapshot(client, listingId) {
    const snapshot = {
        frozen_at: new Date().toISOString(),
        trust_score: null,
        trust_score_band: null,
        cap_reason: null,
        coverage: null,
        breakdown: null,
        findings: [],
        pin: null,
        vos_tier: null,
        verification_status: null,
    };

    let verificationId = null;

    try {
        const { rows } = await client.query(
            `SELECT lv.id,
                    lv.trust_score,
                    lv.trust_score_band,
                    lv.trust_score_breakdown,
                    lv.trust_score_computed_at,
                    lv.detected_built_footprint_sqm,
                    lv.imagery_source,
                    lv.model_confidence
               FROM listing_verifications lv
              WHERE lv.listing_id = $1
              ORDER BY lv.updated_at DESC NULLS LAST
              LIMIT 1`,
            [String(listingId)]
        );
        if (rows[0]) {
            const v = rows[0];
            verificationId = v.id;
            const breakdown = v.trust_score_breakdown || null;
            snapshot.trust_score = v.trust_score != null ? Number(v.trust_score) : null;
            snapshot.trust_score_band = v.trust_score_band || null;
            snapshot.trust_score_computed_at = v.trust_score_computed_at
                ? new Date(v.trust_score_computed_at).toISOString()
                : null;
            snapshot.breakdown = breakdown;
            snapshot.cap_reason = breakdown && breakdown.cap_reason ? breakdown.cap_reason : null;
            snapshot.coverage = breakdown && breakdown.coverage ? breakdown.coverage : null;
        }
    } catch (e) {
        snapshot.snapshot_error = `verification: ${e.message}`;
    }

    if (verificationId) {
        try {
            const { rows } = await client.query(
                `SELECT code, severity, state, section
                   FROM verification_findings
                  WHERE verification_id = $1
                  ORDER BY section, code`,
                [verificationId]
            );
            snapshot.findings = rows.map((r) => ({
                code: r.code, severity: r.severity, state: r.state, section: r.section,
            }));
        } catch (e) {
            snapshot.snapshot_error = `${snapshot.snapshot_error || ''} findings: ${e.message}`.trim();
        }
    }

    try {
        const { rows } = await client.query(
            `SELECT p.latitude, p.longitude, p.pin_source, p.pin_accuracy_m, p.pin_observed_at,
                    p.status, p.verification_status, p.property_type, p.asking_price_ngn
               FROM properties p
              WHERE p.property_id = $1 OR p.id::text = $1
              LIMIT 1`,
            [String(listingId)]
        );
        if (rows[0]) {
            const p = rows[0];
            snapshot.pin = {
                lat: p.latitude != null ? Number(p.latitude) : null,
                lng: p.longitude != null ? Number(p.longitude) : null,
                source: p.pin_source || null,
                accuracy_m: p.pin_accuracy_m != null ? Number(p.pin_accuracy_m) : null,
                observed_at: p.pin_observed_at ? new Date(p.pin_observed_at).toISOString() : null,
            };
            snapshot.listing_status = p.status || null;
            snapshot.verification_status = p.verification_status || null;
            snapshot.property_type = p.property_type || null;
            snapshot.asking_price_ngn = p.asking_price_ngn != null ? Number(p.asking_price_ngn) : null;
        }
    } catch (e) {
        snapshot.snapshot_error = `${snapshot.snapshot_error || ''} property: ${e.message}`.trim();
    }

    // The publicly claimed tier lives on the most recent certificate, not on the
    // listing — same lateral-join convention used by the agency listing reads.
    try {
        const { rows } = await client.query(
            `SELECT tier, badge, decision_source, issued_at
               FROM verification_os_certificates
              WHERE listing_id = $1
              ORDER BY issued_at DESC NULLS LAST
              LIMIT 1`,
            [String(listingId)]
        );
        if (rows[0]) {
            snapshot.vos_tier = rows[0].tier || null;
            snapshot.vos_badge = rows[0].badge || null;
            snapshot.vos_decision_source = rows[0].decision_source || null;
            snapshot.vos_issued_at = rows[0].issued_at ? new Date(rows[0].issued_at).toISOString() : null;
        }
    } catch (e) {
        snapshot.snapshot_error = `${snapshot.snapshot_error || ''} certificate: ${e.message}`.trim();
    }

    return { snapshot, verificationId };
}

/**
 * Record one outcome label. Idempotent on
 * (listing_id, label, source, COALESCE(source_ref, observed_at)).
 *
 * Best-effort by design: this is an observation ledger, and failing to write an
 * observation must never break the operational flow that produced it. Callers
 * get null back instead of an exception.
 */
async function recordOutcome(client, opts = {}) {
    const listingId = opts.listingId != null ? String(opts.listingId).trim() : '';
    const label = String(opts.label || '').trim();
    const source = String(opts.source || '').trim();

    if (!listingId) return null;
    if (!OUTCOME_LABELS.has(label)) {
        console.warn(`[outcomes] refusing unknown label "${label}"`);
        return null;
    }
    if (!OUTCOME_SOURCES.has(source)) {
        console.warn(`[outcomes] refusing unknown source "${source}"`);
        return null;
    }

    try {
        const observedAt = opts.observedAt ? new Date(opts.observedAt) : new Date();
        const { snapshot, verificationId } = await freezeDecisionSnapshot(client, listingId);

        // Sweeping history means the freeze happens after the fact. Say so rather
        // than letting a later reader assume the snapshot is contemporaneous.
        if (observedAt.getTime() < Date.now() - 60_000) {
            snapshot.frozen_late = true;
            snapshot.frozen_lag_seconds = Math.round((Date.now() - observedAt.getTime()) / 1000);
        }

        const { rows } = await client.query(
            `INSERT INTO verification_outcomes
                 (listing_id, verification_id, label, source, source_ref,
                  observed_at, confidence, note, evidence_urls, snapshot, recorded_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11)
             ON CONFLICT DO NOTHING
             RETURNING id`,
            [
                listingId,
                verificationId,
                label,
                source,
                opts.sourceRef != null ? String(opts.sourceRef) : null,
                observedAt.toISOString(),
                opts.confidence != null ? Number(opts.confidence) : null,
                opts.note || null,
                JSON.stringify(Array.isArray(opts.evidenceUrls) ? opts.evidenceUrls : []),
                JSON.stringify(snapshot),
                opts.recordedBy || 'system',
            ]
        );
        return rows[0] ? rows[0].id : null;
    } catch (e) {
        console.warn(`[outcomes] failed to record ${label} for ${listingId}:`, e.message);
        return null;
    }
}

/**
 * Backfill / catch-up sweep over events that already fire.
 *
 * Deliberately conservative. Only four label sources exist in the schema today,
 * and this writes exactly those. The remaining labels in the migration's CHECK
 * list (`complaint_raised`, `property_did_not_exist`, `wrong_location`,
 * `seller_not_authorised`, `price_misrepresented`, `inspection_no_show`) have NO
 * event source in this codebase — there is no complaint table, and the
 * appointments status CHECK does not permit 'no_show' — so nothing fabricates
 * them. They stay available for ops/Looker entry via recordOutcome.
 *
 * Runs on a fresh pool connection per query set, outside any caller transaction.
 */
async function sweepOutcomeLabels(pool, { limitPerSource = 500 } = {}) {
    const result = {
        inspection_attended_field: 0,
        inspection_attended_appointment: 0,
        property_matched_listing: 0,
        deal_closed: 0,
        listing_withdrawn_unexplained: 0,
        errors: [],
    };

    // 1. A Looker actually attended and the evidence gate passed. This is the
    //    strongest signal we have and it is the one that matters most: it pairs a
    //    remote decision with a human who stood on the plot.
    try {
        const { rows } = await pool.query(
            `SELECT id, listing_id, completed_at, evidence, kind
               FROM field_jobs
              WHERE status = 'qa_pass'
                AND qa_evidence_ok IS TRUE
              ORDER BY completed_at DESC NULLS LAST
              LIMIT $1`,
            [limitPerSource]
        );
        for (const job of rows) {
            const urls = Array.isArray(job.evidence)
                ? job.evidence.map((e) => e && e.url).filter(Boolean)
                : [];
            const attended = await recordOutcome(pool, {
                listingId: job.listing_id,
                label: 'inspection_attended',
                source: 'looker',
                sourceRef: job.id,
                observedAt: job.completed_at,
                confidence: 0.95,
                note: `Field job ${job.kind} passed QA with evidence.`,
                evidenceUrls: urls,
                recordedBy: 'sweep:field_jobs',
            });
            if (attended) result.inspection_attended_field += 1;

            // A Looker who uploaded photos of the property and completed the
            // checklist is direct evidence the property exists as listed. Lower
            // confidence than a purpose-built "did it match?" question, which we
            // do not yet ask — that is the next thing to add to the checklist.
            const matched = await recordOutcome(pool, {
                listingId: job.listing_id,
                label: 'property_matched_listing',
                source: 'looker',
                sourceRef: job.id,
                observedAt: job.completed_at,
                confidence: 0.7,
                note: 'Inferred from a passed field job with evidence — not an explicit match question.',
                evidenceUrls: urls,
                recordedBy: 'sweep:field_jobs',
            });
            if (matched) result.property_matched_listing += 1;
        }
    } catch (e) {
        result.errors.push(`field_jobs: ${e.message}`);
    }

    // 2. A buyer inspection that was marked completed. Weaker than a Looker job
    //    (nobody photographed anything) but it is a real attendance signal.
    try {
        const { rows } = await pool.query(
            `SELECT id, COALESCE(listing_id, property_id) AS listing_id,
                    COALESCE(scheduled_at, updated_at, created_at) AS observed_at
               FROM appointments
              WHERE status = 'completed'
                AND COALESCE(listing_id, property_id) IS NOT NULL
              ORDER BY COALESCE(scheduled_at, updated_at, created_at) DESC NULLS LAST
              LIMIT $1`,
            [limitPerSource]
        );
        for (const appt of rows) {
            const id = await recordOutcome(pool, {
                listingId: appt.listing_id,
                label: 'inspection_attended',
                source: 'agency',
                sourceRef: String(appt.id),
                observedAt: appt.observed_at,
                confidence: 0.6,
                note: 'Appointment marked completed by the agency — no evidence attached.',
                recordedBy: 'sweep:appointments',
            });
            if (id) result.inspection_attended_appointment += 1;
        }
    } catch (e) {
        result.errors.push(`appointments: ${e.message}`);
    }

    // 3. Money actually moved to completion. Land-plot product only — there is no
    //    general property-sale table, so this covers LandMap reservations. A
    //    successful deposit is NOT a closed deal and is not labelled.
    try {
        const { rows } = await pool.query(
            `SELECT id, listing_id, updated_at, created_at, total_price, amount_paid
               FROM plot_reservations
              WHERE status = 'completed'
                AND listing_id IS NOT NULL
              ORDER BY COALESCE(updated_at, created_at) DESC NULLS LAST
              LIMIT $1`,
            [limitPerSource]
        );
        for (const r of rows) {
            const id = await recordOutcome(pool, {
                listingId: r.listing_id,
                label: 'deal_closed',
                source: 'payment',
                sourceRef: r.id,
                observedAt: r.updated_at || r.created_at,
                confidence: 0.95,
                note: `Plot reservation completed (paid ${r.amount_paid} of ${r.total_price}).`,
                recordedBy: 'sweep:plot_reservations',
            });
            if (id) result.deal_closed += 1;
        }
    } catch (e) {
        result.errors.push(`plot_reservations: ${e.message}`);
    }

    // 4. A listing we had scored disappeared and no reason was recorded. Not an
    //    accusation — 'unexplained' means exactly that, we do not know why, and
    //    it is only emitted when there is no deal_closed label to explain it.
    try {
        const { rows } = await pool.query(
            `SELECT p.property_id, p.id, p.status, p.deleted_at, p.updated_at
               FROM properties p
               JOIN listing_verifications lv
                 ON lv.listing_id = p.property_id OR lv.listing_id = p.id::text
              WHERE (p.status = 'archived' OR p.deleted_at IS NOT NULL)
                AND lv.trust_score IS NOT NULL
                AND NOT EXISTS (
                    SELECT 1 FROM verification_outcomes vo
                     WHERE vo.label = 'deal_closed'
                       AND (vo.listing_id = p.property_id OR vo.listing_id = p.id::text)
                )
              ORDER BY COALESCE(p.deleted_at, p.updated_at) DESC NULLS LAST
              LIMIT $1`,
            [limitPerSource]
        );
        for (const p of rows) {
            const id = await recordOutcome(pool, {
                listingId: p.property_id || p.id,
                label: 'listing_withdrawn_unexplained',
                source: 'system',
                sourceRef: `${p.property_id || p.id}:${p.deleted_at ? 'deleted' : 'archived'}`,
                observedAt: p.deleted_at || p.updated_at,
                confidence: 0.5,
                note: `Listing ${p.deleted_at ? 'soft-deleted' : 'archived'} after being scored; no reason recorded and no closed deal. Neutral observation.`,
                recordedBy: 'sweep:properties',
            });
            if (id) result.listing_withdrawn_unexplained += 1;
        }
    } catch (e) {
        result.errors.push(`properties: ${e.message}`);
    }

    return result;
}

/** Label counts for the admin coverage view. */
async function outcomeLabelCounts(pool) {
    try {
        const { rows } = await pool.query(
            `SELECT label, source, COUNT(*)::int AS n,
                    MAX(observed_at) AS latest
               FROM verification_outcomes
              GROUP BY label, source
              ORDER BY n DESC`
        );
        const { rows: totals } = await pool.query(
            `SELECT COUNT(*)::int AS total,
                    COUNT(DISTINCT listing_id)::int AS listings_labelled
               FROM verification_outcomes`
        );
        return {
            total: totals[0] ? totals[0].total : 0,
            listings_labelled: totals[0] ? totals[0].listings_labelled : 0,
            by_label: rows.map((r) => ({
                label: r.label,
                source: r.source,
                count: r.n,
                latest: r.latest ? new Date(r.latest).toISOString() : null,
            })),
        };
    } catch (e) {
        return { total: 0, listings_labelled: 0, by_label: [], error: e.message };
    }
}

module.exports = {
    OUTCOME_LABELS,
    OUTCOME_SOURCES,
    freezeDecisionSnapshot,
    recordOutcome,
    sweepOutcomeLabels,
    outcomeLabelCounts,
};
