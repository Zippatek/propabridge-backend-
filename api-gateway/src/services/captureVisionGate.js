/**
 * Capture photo content QA — Amazon Nova vision gate so laptop screens, selfies,
 * documents, and other junk cannot count as property live-capture evidence.
 */

'use strict';

const https = require('https');
const http = require('http');

/** Building / street exteriors (residential + commercial + shared street keys). */
const EXTERIOR_KINDS = new Set([
    'exterior_front',
    'exterior_gate',
    'exterior_frontage',
    'entrance_signage',
    'street_left',
    'street_right',
    'street_context',
    'rear_access',
]);

/** Built-space interiors (residential rooms + commercial floor plates). */
const INTERIOR_KINDS = new Set([
    'interior_living',
    'kitchen',
    'bedroom_1',
    'bedroom_2',
    'bathroom',
    'interior_floor',
    'interior_depth',
]);

/**
 * Land / plot evidence — vacant lots, beacons, corners, access roads.
 * Expected scene is property_exterior (real outdoor site), not interiors.
 */
const LAND_SITE_KINDS = new Set([
    'site_overview',
    'boundary_corner_1',
    'boundary_corner_2',
    'boundary_corner_3',
    'boundary_corner_4',
    'road_access',
    'site_marker',
]);

/** Needs-info title / C of O photo — document category is allowed. */
const DOCUMENT_OK_KINDS = new Set(['title_document']);

const JUNK_CATEGORIES = new Set([
    'screen',
    'selfie',
    'document',
    'irrelevant',
    'other_person',
]);

function expectedScene(kind) {
    if (DOCUMENT_OK_KINDS.has(kind)) return 'title_document';
    if (EXTERIOR_KINDS.has(kind) || LAND_SITE_KINDS.has(kind)) return 'property_exterior';
    if (INTERIOR_KINDS.has(kind)) return 'property_interior';
    return 'property_any';
}

function parseModelJson(raw) {
    const cleaned = String(raw || '')
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/, '');
    return JSON.parse(cleaned);
}

async function fetchUrlBuffer(url, { maxBytes = 4_000_000 } = {}) {
    if (!url || !/^https?:\/\//i.test(url)) return null;
    const lib = url.startsWith('https') ? https : http;
    return new Promise((resolve) => {
        const req = lib.get(
            url,
            {
                timeout: 12000,
                headers: {
                    'User-Agent':
                        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
                    Accept: 'image/jpeg,image/png,image/gif,image/webp;q=0.8,image/*;q=0.5',
                },
            },
            (res) => {
            if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume();
                return fetchUrlBuffer(res.headers.location, { maxBytes }).then(resolve);
            }
            if (res.statusCode !== 200) {
                res.resume();
                return resolve(null);
            }
            const chunks = [];
            let size = 0;
            res.on('data', (d) => {
                size += d.length;
                if (size > maxBytes) {
                    req.destroy();
                    return resolve(null);
                }
                chunks.push(d);
            });
            res.on('end', () => resolve(Buffer.concat(chunks)));
            res.on('error', () => resolve(null));
        });
        req.on('error', () => resolve(null));
        req.on('timeout', () => {
            req.destroy();
            resolve(null);
        });
    });
}

/**
 * Classify one capture shot. Never throws — returns unavailable on config/API failure.
 *
 * @returns {Promise<{
 *   ok: boolean,
 *   available: boolean,
 *   category: string,
 *   expected: string,
 *   expected_match: boolean|null,
 *   confidence: number,
 *   reason: string,
 *   junk: boolean,
 * }>}
 */
async function classifyCaptureShot({ buffer, mimeType = 'image/jpeg', expectedKind } = {}) {
    const { bedrockConfigured, converseJson } = require('./bedrock');
    if (!bedrockConfigured()) {
        return {
            ok: true,
            available: false,
            category: 'unknown',
            expected: expectedScene(expectedKind),
            expected_match: null,
            confidence: 0,
            reason: 'AI Vision not configured — content QA skipped',
            junk: false,
        };
    }
    if (!buffer || !Buffer.isBuffer(buffer) || buffer.length < 32) {
        return {
            ok: false,
            available: true,
            category: 'irrelevant',
            expected: expectedScene(expectedKind),
            expected_match: false,
            confidence: 1,
            reason: 'Empty or invalid image buffer',
            junk: true,
        };
    }

    const expected = expectedScene(expectedKind);

    const prompt = `You are a property live-capture fraud gate for Nigerian real-estate verification.

The seller claimed this photo is: "${expectedKind || 'unknown'}" (expect scene type: ${expected}).

Classify the IMAGE CONTENT (not GPS). Return ONLY valid JSON:
{
  "category": "<property_exterior|property_interior|screen|selfie|document|other_person|irrelevant>",
  "expected_match": <true|false>,
  "confidence": <0.0-1.0>,
  "reason": "<one short sentence>"
}

Rules:
- screen = photo of a laptop/phone/TV/monitor showing UI, code, chat, map, or another photo (picture-of-picture).
- selfie = face-forward person photo that is not documenting a room/building/site.
- document = paper/ID/title/screenshot of text forms.
- other_person = people posed without clear property context.
- irrelevant = anything that is not a real property exterior/interior/street/land site.
- property_exterior = real building, gate, street, shop frontage, land plot, boundary corner, beacon/marker, access road, vacant lot overview.
- property_interior = real room, kitchen, bathroom, bedroom, shop/office floor plate, commercial interior depth.
- Land/plot shots (site overview, corners, road access, markers) are VALID as property_exterior even with no building or kitchen.
- Commercial floor / depth shots are VALID as property_interior — do NOT fail for missing kitchen/bedroom/bathroom.
- If expectedKind is title_document: a clear photo of a title / C of O / paper document is VALID (category may be document). Screenshots of documents on a laptop are still screen = junk.
- expected_match=true only if category matches the expected scene type (exterior/land kinds need property_exterior; interior kinds need property_interior; title_document accepts document or property_any readable paper). Street shots of a real street/building count as property_exterior.
- Be strict: laptop screens and selfies are NEVER property evidence (except title_document may be paper under a phone camera).`;

    try {
        const analysis = await converseJson({
            prompt,
            images: [{
                bytes: buffer,
                mimeType: mimeType.includes('png') ? 'image/png' : 'image/jpeg',
            }],
            tier: 'vision',
            temperature: 0.1,
            maxTokens: 512,
        });
        const category = String(analysis.category || 'irrelevant').toLowerCase().trim();
        const confidence = Math.max(0, Math.min(1, Number(analysis.confidence) || 0));
        let junk = JUNK_CATEGORIES.has(category);
        let expectedMatch = analysis.expected_match === true;
        // Title/C of O requests explicitly allow document photos.
        if (expected === 'title_document') {
            const docOk = category === 'document' || category === 'property_exterior' || category === 'property_interior';
            junk = category === 'screen' || category === 'selfie' || category === 'other_person' || category === 'irrelevant';
            expectedMatch = docOk && !junk;
            const ok = docOk && !junk;
            return {
                ok,
                available: true,
                category,
                expected,
                expected_match: expectedMatch,
                confidence,
                reason: String(analysis.reason || '').slice(0, 240) || (ok ? 'Document looks usable' : 'Need a clear title document photo'),
                junk: !ok,
            };
        }
        if (junk) expectedMatch = false;
        else if (expected === 'property_exterior' && category !== 'property_exterior') expectedMatch = false;
        else if (expected === 'property_interior' && category !== 'property_interior') expectedMatch = false;

        // Soft: wrong room type (kitchen vs bedroom) is a flag, not hard junk —
        // only hard-fail junk categories + clear non-property.
        const ok = !junk && (category === 'property_exterior' || category === 'property_interior');

        return {
            ok,
            available: true,
            category,
            expected,
            expected_match: expectedMatch,
            confidence,
            reason: String(analysis.reason || '').slice(0, 240) || (ok ? 'Looks like property evidence' : 'Not property evidence'),
            junk: junk || !ok,
        };
    } catch (e) {
        console.warn('[captureVisionGate] classify failed:', e.message);
        return {
            ok: true,
            available: false,
            category: 'unknown',
            expected,
            expected_match: null,
            confidence: 0,
            reason: `Vision gate unavailable: ${e.message}`,
            junk: false,
        };
    }
}

async function classifyCaptureShotFromUrl(url, expectedKind) {
    const buffer = await fetchUrlBuffer(url);
    if (!buffer) {
        return {
            ok: false,
            available: true,
            category: 'irrelevant',
            expected: expectedScene(expectedKind),
            expected_match: false,
            confidence: 0.5,
            reason: 'Could not download capture image for content QA',
            junk: true,
        };
    }
    const mimeType = /\.png(\?|$)/i.test(url) ? 'image/png' : 'image/jpeg';
    return classifyCaptureShot({ buffer, mimeType, expectedKind });
}

function shotContentQaOk(shot) {
    if (!shot) return false;
    const qa = shot.contentQa || shot.antiSpoof?.contentQa;
    if (!qa || qa.available === false) return true; // unavailable ≠ fail closed on historical shots until scanned
    if (qa.junk === true || qa.ok === false) return false;
    return true;
}

function summarizeSessionContentQa(session) {
    const required = new Set(session?.requiredShots || []);
    const shots = (session?.shots || []).filter((s) => required.has(s.kind));
    const junk = [];
    const unchecked = [];
    for (const s of shots) {
        const qa = s.contentQa || s.antiSpoof?.contentQa;
        if (!qa || qa.available === false) {
            if (!qa) unchecked.push(s.kind);
            continue;
        }
        if (qa.junk || qa.ok === false) {
            junk.push({
                kind: s.kind,
                category: qa.category,
                reason: qa.reason,
            });
        }
    }
    return {
        total: shots.length,
        junk_count: junk.length,
        junk,
        unchecked_count: unchecked.length,
        unchecked,
        pass: junk.length === 0,
    };
}

module.exports = {
    EXTERIOR_KINDS,
    INTERIOR_KINDS,
    LAND_SITE_KINDS,
    DOCUMENT_OK_KINDS,
    JUNK_CATEGORIES,
    expectedScene,
    classifyCaptureShot,
    classifyCaptureShotFromUrl,
    shotContentQaOk,
    summarizeSessionContentQa,
    fetchUrlBuffer,
};
