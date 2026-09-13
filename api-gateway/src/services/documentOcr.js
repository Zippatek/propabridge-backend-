/**
 * Document OCR → verification findings.
 *
 * Prefer Amazon Nova Pro vision (Bedrock). Optional fraud-service Cloud Vision
 * path when FRAUD_SERVICE_URL + INTERNAL_API_KEY are set.
 *
 * Honesty: OCR proves the *document text* matches (or doesn't) the form fields.
 * It does NOT claim a government registry match.
 */

'use strict';

const crypto = require('crypto');
const { bedrockConfigured, converse, mimeToDocumentFormat } = require('./bedrock');

function isPdfBuffer(buf) {
    return Boolean(buf && buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === '%PDF');
}

/** Route PDFs (including wrong MIME / .webp names) to Nova document blocks, never image/jpeg. */
function novaOcrInput(buf, contentType, documentUrl) {
    const mime = String(contentType || '').split(';')[0].trim();
    const format =
        isPdfBuffer(buf) || mimeToDocumentFormat(mime, documentUrl) === 'pdf'
            ? 'pdf'
            : mimeToDocumentFormat(mime, documentUrl);
    if (format) {
        return {
            images: [],
            documents: [
                {
                    bytes: buf,
                    mimeType: format === 'pdf' ? 'application/pdf' : mime || `application/${format}`,
                    name: 'title-document',
                    url: documentUrl,
                },
            ],
        };
    }
    return {
        images: [{ bytes: buf, mimeType: mime || 'image/jpeg' }],
        documents: [],
    };
}

async function ocrViaFraudService(documentUrl) {
    const base = process.env.FRAUD_SERVICE_URL;
    const key = process.env.INTERNAL_API_KEY;
    if (!base || !key) return null;
    try {
        const res = await fetch(`${base.replace(/\/$/, '')}/fraud/analyze-document`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-internal-api-key': key,
            },
            body: JSON.stringify({ document_url: documentUrl }),
            signal: AbortSignal.timeout(60_000),
        });
        if (!res.ok) return null;
        return await res.json();
    } catch (e) {
        console.warn('[documentOcr] fraud-service OCR failed:', e.message);
        return null;
    }
}

async function ocrViaNova(documentUrl) {
    if (!bedrockConfigured()) return null;
    try {
        const imgRes = await fetch(documentUrl, { signal: AbortSignal.timeout(30_000) });
        if (!imgRes.ok) throw new Error(`could not download document (HTTP ${imgRes.status})`);
        const buf = Buffer.from(await imgRes.arrayBuffer());
        const contentType = (imgRes.headers.get('content-type') || 'image/jpeg').split(';')[0];
        const routed = novaOcrInput(buf, contentType, documentUrl);
        const prompt = `You extract fields from a Nigerian land/title document (C of O, Governor's Consent, Deed of Assignment, survey plan, or similar).
Return ONLY JSON:
{
  "document_kind": "certificate_of_occupancy|governors_consent|deed_of_assignment|survey_plan|other|unreadable",
  "title_file_no": string|null,
  "title_holder_name": string|null,
  "plot_number": string|null,
  "cadastral_zone": string|null,
  "issue_date": string|null,
  "issuing_authority": string|null,
  "address_text": string|null,
  "plot_description": string|null,
  "coordinates": {"lat": number|null, "lng": number|null, "raw": string|null},
  "readable": boolean,
  "confidence": number,
  "notes": string
}
If this is a survey plan, copy any printed coordinates (decimal or degrees/minutes/seconds) into coordinates.raw and convert to WGS-84 lat/lng when you can. Do NOT claim the title is valid or registered. Only extract visible text.`;
        const text = await converse({
            prompt,
            images: routed.images,
            documents: routed.documents,
            tier: 'vision',
            temperature: 0.1,
            maxTokens: 1024,
        });
        const match = text.match(/\{[\s\S]*\}/);
        if (!match) return { extracted_text: text, parsed_fields: { readable: false } };
        const parsed = JSON.parse(match[0]);
        return {
            extracted_text: text.slice(0, 4000),
            parsed_fields: parsed,
            engine: 'nova',
        };
    } catch (e) {
        console.warn('[documentOcr] Nova OCR failed:', e.message);
        return { error: e.message, parsed_fields: { readable: false } };
    }
}

function normName(s) {
    return String(s || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function namesLooselyMatch(a, b) {
    const aa = normName(a);
    const bb = normName(b);
    if (!aa || !bb) return null;
    if (aa === bb) return true;
    if (aa.includes(bb) || bb.includes(aa)) return true;
    const ta = new Set(aa.split(' ').filter((w) => w.length > 2));
    const tb = new Set(bb.split(' ').filter((w) => w.length > 2));
    let overlap = 0;
    for (const t of ta) if (tb.has(t)) overlap += 1;
    return overlap >= 2;
}

function fileNosMatch(a, b) {
    const aa = String(a || '').replace(/[\s\-_./]/g, '').toUpperCase();
    const bb = String(b || '').replace(/[\s\-_./]/g, '').toUpperCase();
    if (!aa || !bb) return null;
    return aa === bb || aa.includes(bb) || bb.includes(aa);
}

/**
 * Run OCR on a document URL, persist on verification_documents, emit findings.
 */
async function runDocumentOcrCheck(client, verificationId, {
    documentUrl,
    documentKind = null,
    uploadedBy = null,
} = {}) {
    if (!documentUrl) {
        return { status: 'error', note: 'documentUrl required' };
    }

    const { rows: vr } = await client.query(
        `SELECT id, listing_id, title_holder_name, title_file_no, plot_number,
                cadastral_zone, address_line
           FROM listing_verifications WHERE id = $1`,
        [verificationId],
    );
    if (!vr[0]) return { status: 'missing_verification' };
    const v = vr[0];

    let ocr = await ocrViaFraudService(documentUrl);
    if (!ocr) ocr = await ocrViaNova(documentUrl);
    if (!ocr) {
        return {
            status: 'unavailable',
            note: 'OCR engines unavailable (Amazon Nova / Bedrock or FRAUD_SERVICE_URL)',
        };
    }

    const fields = ocr.parsed_fields || {};
    const sha = crypto.createHash('sha256').update(String(documentUrl)).digest('hex');

    // Persist document row (schema: kind/url from migration 002; ocr_* from 063)
    let docId = null;
    const kind = documentKind || fields.document_kind || 'c_of_o';
    try {
        const { rows } = await client.query(
            `INSERT INTO verification_documents
                (verification_id, section, field, kind, url, sha256, ocr_result, ocr_at, document_kind, note)
             VALUES ($1, 2, 'title_document', $2, $3, $4, $5::jsonb, NOW(), $6, $7)
             RETURNING id`,
            [
                verificationId,
                kind,
                documentUrl,
                sha,
                JSON.stringify({ ...ocr, honesty: 'ocr_text_only_no_registry_claim' }),
                kind,
                'OCR text consistency only — not a government registry check.',
            ],
        );
        docId = rows[0]?.id || null;
    } catch (e) {
        try {
            const { rows } = await client.query(
                `INSERT INTO verification_documents
                    (verification_id, section, field, kind, url, sha256, note)
                 VALUES ($1, 2, 'title_document', $2, $3, $4, $5)
                 RETURNING id`,
                [
                    verificationId,
                    kind,
                    documentUrl,
                    sha,
                    'OCR text consistency only — not a government registry check.',
                ],
            );
            docId = rows[0]?.id || null;
        } catch (e2) {
            console.warn('[documentOcr] document insert failed:', e2.message);
        }
    }

    // Reuse check
    let reused = false;
    try {
        const { rows: dup } = await client.query(
            `SELECT verification_id FROM verification_documents
              WHERE sha256 = $1 AND verification_id IS DISTINCT FROM $2
              LIMIT 1`,
            [sha, verificationId],
        );
        reused = dup.length > 0;
    } catch { /* ignore */ }

    const findings = [];
    const readable = fields.readable !== false && (fields.title_holder_name || fields.title_file_no || ocr.extracted_text);

    if (!readable) {
        findings.push({
            code: 'title.ocr_mismatch',
            severity: 'flag',
            state: 'inconclusive',
            message: 'Document uploaded but OCR could not read title fields clearly.',
        });
    } else {
        const holderOk = namesLooselyMatch(fields.title_holder_name, v.title_holder_name);
        const fileOk = fileNosMatch(fields.title_file_no, v.title_file_no);

        if (holderOk === false || fileOk === false) {
            const bits = [];
            if (holderOk === false) bits.push('holder name');
            if (fileOk === false) bits.push('file number');
            findings.push({
                code: 'title.ocr_mismatch',
                severity: 'flag',
                state: 'fail',
                message: `OCR text does not match form ${bits.join(' / ')}. This is an internal consistency check — not a government registry verification.`,
            });
        } else if (holderOk === true || fileOk === true) {
            findings.push({
                code: 'title.ocr_coherent_or_waived',
                severity: 'info',
                state: 'pass',
                message: 'OCR fields are consistent with the verification form (not a registry confirmation).',
            });
        } else {
            findings.push({
                code: 'title.ocr_coherent_or_waived',
                severity: 'info',
                state: 'inconclusive',
                message: 'OCR ran but form fields were empty — nothing to cross-check yet.',
            });
        }
    }

    if (reused) {
        findings.push({
            code: 'title.doc_reused',
            severity: 'block',
            state: 'fail',
            message: 'Same document hash appears on another verification.',
        });
    }

    // Sync findings
    for (const f of findings) {
        await client.query(
            `DELETE FROM verification_findings
              WHERE verification_id = $1 AND code = $2 AND state = 'open'`,
            [verificationId, f.code],
        ).catch(() => {});
        await client.query(
            `INSERT INTO verification_findings
                (verification_id, section, code, severity, state, message, payload)
             VALUES ($1, 3, $2, $3, $4, $5, $6::jsonb)`,
            [
                verificationId,
                f.code,
                f.severity,
                f.state === 'pass' || f.state === 'inconclusive' ? 'open' : 'open',
                f.message,
                JSON.stringify({
                    document_id: docId,
                    document_url: documentUrl,
                    parsed_fields: fields,
                    engine: ocr.engine || 'fraud-service-or-gemini',
                    no_registry_claim: true,
                    uploaded_by: uploadedBy,
                }),
            ],
        ).catch((e) => console.warn('[documentOcr] finding write skipped:', e.message));
    }

    return {
        status: 'complete',
        document_id: docId,
        findings,
        parsed_fields: fields,
        engine: ocr.engine || 'unknown',
        note: 'OCR is document-text consistency only — not a government registry check.',
    };
}

module.exports = {
    runDocumentOcrCheck,
    ocrViaNova,
    ocrViaGemini: ocrViaNova,
    ocrViaFraudService,
    namesLooselyMatch,
    fileNosMatch,
    normName,
    novaOcrInput,
    isPdfBuffer,
};
