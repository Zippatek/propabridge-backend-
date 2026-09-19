/**
 * Listing-photo authenticity for paid Property Verification.
 *
 * Amazon Nova Pro vision (Bedrock). Never Gemini.
 *
 * This answers "does the physical reality match the claim/photos" — stock or
 * recycled marketing shots, AI-generated renders, and photos that contradict the
 * claimed property. It is deliberately separate from captureVisionGate.js, which
 * only asks "is this a laptop screen or a selfie" on live seller captures.
 *
 * Nova Pro is rate limited (~13 RPM on this account), so we cap the batch and
 * run the images one at a time.
 */

'use strict';

const MAX_PHOTOS = 3;
// Candidates, not analyses. A dead CDN object costs one 404 and no vision
// call, so the budget has to allow for a stale gallery ahead of good photos.
const MAX_CANDIDATES = 12;

function isPdfBuffer(buf) {
    return Boolean(buf && buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === '%PDF');
}

/** Findings a buyer should see as a caution rather than a pass. */
const CAUTION_VERDICTS = new Set(['stock_or_marketing', 'ai_generated', 'screenshot_or_reshoot']);

function claimSentence(claim = {}) {
    const bits = [];
    if (claim.property_type) bits.push(String(claim.property_type));
    if (claim.bedrooms != null) bits.push(`${claim.bedrooms} bedrooms`);
    if (claim.listing_type === 'rent') bits.push('advertised to rent');
    if (claim.listing_type === 'sale') bits.push('advertised for sale');
    if (claim.area) bits.push(`in ${claim.area}`);
    return bits.length ? bits.join(', ') : 'no structured claim was supplied';
}

function buildPrompt(claim) {
    return `You are an independent property-verification analyst in Nigeria. You are shown ONE photo taken from a property advert.

The advert claims: ${claimSentence(claim)}.

Judge only what is visible. Return ONLY valid JSON:
{
  "verdict": "<real_property_photo|stock_or_marketing|ai_generated|screenshot_or_reshoot|not_a_property|unclear>",
  "matches_claim": <true|false|null>,
  "scene": "<exterior|interior|land|aerial|floorplan|document|other>",
  "confidence": <0.0-1.0>,
  "observations": ["<short factual observation>", "..."],
  "concern": "<one short sentence naming the single biggest concern, or empty string>"
}

Definitions:
- real_property_photo = an ordinary photo of an actual building, room, or plot of land.
- stock_or_marketing = glossy catalogue/stock imagery, visible watermark or agency branding, a developer render or brochure image rather than the actual property.
- ai_generated = tell-tale generative artefacts: warped railings or window frames, melted text, impossible reflections, plants or bricks that repeat, physically wrong shadows.
- screenshot_or_reshoot = a photo of a screen, a cropped screenshot, or a re-photograph of a printed picture.
- not_a_property = person, vehicle, pet, or unrelated subject with no property context.
- unclear = too dark, too blurry, or too tightly cropped to judge.

matches_claim rules:
- false if the photo clearly contradicts the claim (bare land where a finished house is claimed, a high-rise block where a detached bungalow is claimed, an obviously smaller or larger unit).
- null if the photo simply cannot confirm or deny the claim.
- Do NOT mark false merely because one photo shows a single room.

Be conservative. Do not assert fraud. Report only what the pixels support.`;
}

async function analyzeOnePhoto(url, claim) {
    const { fetchUrlBuffer } = require('./captureVisionGate');
    const { converseJson } = require('./bedrock');

    if (/\.pdf(\?|$)/i.test(String(url || ''))) {
        return { url, status: 'not_run', note: 'skipped pdf', skipped: true };
    }
    const { toPublicMediaUrl } = require('./media/publicMediaUrl');
    const fetchUrl = toPublicMediaUrl(url) || url;
    const buffer = await fetchUrlBuffer(fetchUrl, { maxBytes: 6_000_000 });
    if (!buffer) {
        return { url: fetchUrl, status: 'not_run', note: 'could not download photo' };
    }
    if (isPdfBuffer(buffer)) {
        return { url: fetchUrl, status: 'not_run', note: 'skipped pdf', skipped: true };
    }
    try {
        const { toJpegForVision } = require('./media/imageBytes');
        const prepared = await toJpegForVision(buffer);
        const out = await converseJson({
            prompt: buildPrompt(claim),
            images: [{ bytes: prepared.bytes, mimeType: prepared.mimeType }],
            tier: 'vision',
            temperature: 0.1,
            maxTokens: 640,
        });
        const verdict = String(out.verdict || 'unclear').toLowerCase().trim();
        return {
            url,
            status: 'complete',
            verdict,
            scene: String(out.scene || '').toLowerCase().trim() || null,
            matches_claim: out.matches_claim === true ? true : out.matches_claim === false ? false : null,
            confidence: Math.max(0, Math.min(1, Number(out.confidence) || 0)),
            observations: Array.isArray(out.observations)
                ? out.observations.map((o) => String(o).slice(0, 160)).slice(0, 4)
                : [],
            concern: String(out.concern || '').slice(0, 200) || null,
        };
    } catch (e) {
        return { url, status: 'not_run', note: e.message };
    }
}

/**
 * Analyse up to three advert photos.
 *
 * @param {string[]} photoUrls
 * @param {{ property_type?: string, bedrooms?: number, listing_type?: string, area?: string }} claim
 * @returns {Promise<{
 *   status: 'complete'|'not_run'|'no_photos',
 *   note?: string,
 *   analyzed: number,
 *   photos: object[],
 *   concerns: string[],
 *   contradicts_claim: boolean,
 *   suspect: boolean,
 * }>}
 */
async function analyzeListingPhotos(photoUrls = [], claim = {}) {
    const urls = (photoUrls || [])
        .filter((u) => /^https?:\/\//i.test(String(u || '')))
        .filter((u) => !/\.pdf(\?|$)/i.test(String(u)));
    if (!urls.length) {
        return { status: 'no_photos', analyzed: 0, photos: [], concerns: [], contradicts_claim: false, suspect: false };
    }

    const { bedrockConfigured } = require('./bedrock');
    if (!bedrockConfigured()) {
        return {
            status: 'not_run',
            note: 'vision not configured',
            analyzed: 0,
            photos: urls.slice(0, MAX_PHOTOS).map((url) => ({ url, status: 'not_run' })),
            concerns: [],
            contradicts_claim: false,
            suspect: false,
        };
    }

    const photos = [];
    let novaCalls = 0;
    for (const url of urls.slice(0, MAX_CANDIDATES)) {
        if (photos.filter((p) => p.status === 'complete').length >= MAX_PHOTOS) break;
        // Sequential: Nova Pro RPM on this account is low enough that a burst throttles.
        const one = await analyzeOnePhoto(url, claim);
        if (one.skipped) continue;
        photos.push(one);
        if (one.status === 'complete' || !/could not download/i.test(one.note || '')) {
            novaCalls += 1;
        }
        if (novaCalls >= MAX_PHOTOS) break;
    }

    const done = photos.filter((p) => p.status === 'complete');
    const notProperty = done.filter(
        (p) =>
            p.verdict === 'not_a_property' ||
            p.scene === 'document' ||
            p.scene === 'other'
    );
    const notPropertyMedia = done.length > 0 && notProperty.length === done.length;
    const suspect = !notPropertyMedia && done.some((p) => CAUTION_VERDICTS.has(p.verdict));
    const contradicts = !notPropertyMedia && done.some((p) => p.matches_claim === false);
    const concerns = done
        .filter((p) => p.concern && (CAUTION_VERDICTS.has(p.verdict) || p.matches_claim === false))
        .map((p) => p.concern);
    const failNotes = photos.map((p) => p.note).filter(Boolean);

    return {
        status: done.length ? 'complete' : 'not_run',
        note: done.length
            ? undefined
            : failNotes[0]
              ? `vision failed: ${String(failNotes[0]).slice(0, 160)}`
              : 'vision failed: no usable result',
        analyzed: done.length,
        photos,
        concerns: Array.from(new Set(concerns)).slice(0, 3),
        contradicts_claim: contradicts,
        suspect,
        not_property_media: notPropertyMedia,
    };
}

/** Plain-language sentence for the customer report. Never names the model. */
function photoText(result, photoCount, opts = {}) {
    const source = opts.source || 'listing';
    const nounFor = (n) => {
        if (source === 'upload') return `${n} photo${n === 1 ? '' : 's'} you sent`;
        if (source === 'listing') return `${n} listing photo${n === 1 ? '' : 's'}`;
        return `${n} advert photo${n === 1 ? '' : 's'}`;
    };
    if (!result || result.status === 'no_photos') {
        return photoCount
            ? 'Property media could not be read or processed.'
            : 'No public photos were found on this listing. The seller has restricted or omitted property imagery.';
    }
    if (result.status === 'not_run') {
        return 'Photo analysis did not complete. Upload the listing photos on this report or send them on WhatsApp.';
    }
    const n = result.analyzed;
    const noun = nounFor(n);
    if (result.not_property_media) {
        return `${noun} checked. They are not photos of the property (ID, document, or unrelated image), so this is not an advert-photo check.`;
    }
    if (result.contradicts_claim) {
        return `${noun} checked. At least one photo does not match what the advert claims. ${result.concerns[0] || ''}`.trim();
    }
    if (result.suspect) {
        return `${noun} checked. ${result.concerns[0] || 'One or more photos look like marketing or re-used imagery rather than the actual property.'}`;
    }
    return `${noun} checked. They look like ordinary photographs of a real property, consistent with the advert.`;
}

/**
 * Caption for one photo in the evidence strip.
 *
 * `concern` is written by vision for every photo, including the ones it passed,
 * so printing it unconditionally put "the photo does not provide enough detail
 * to confirm the specific features" under a finding that said the photos look
 * like ordinary photographs. Only a photo we actually flagged gets its concern.
 */
function photoCaption(p) {
    if (!p) return 'Listing photo';
    if (p.scene === 'document' || p.verdict === 'not_a_property') return 'Not a listing photo';
    const flagged = CAUTION_VERDICTS.has(p.verdict) || p.matches_claim === false;
    if (flagged && p.concern) return String(p.concern);
    return p.scene ? `Listing photo — ${p.scene}` : 'Listing photo';
}

module.exports = {
    MAX_PHOTOS,
    MAX_CANDIDATES,
    CAUTION_VERDICTS,
    analyzeListingPhotos,
    analyzeOnePhoto,
    photoText,
    photoCaption,
    isPdfBuffer,
};
