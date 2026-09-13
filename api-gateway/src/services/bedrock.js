/**
 * Amazon Bedrock Converse (Nova) — text + vision.
 * Auth: AWS_BEARER_TOKEN_BEDROCK (Secrets Manager propabridge/prod/bedrock)
 * or default AWS credentials. Never Gemini.
 */

const https = require('https');

const REGION = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1';
const NOVA_PRO = process.env.BEDROCK_VISION_MODEL || 'amazon.nova-pro-v1:0';
const NOVA_LITE = process.env.BEDROCK_TEXT_MODEL || 'amazon.nova-lite-v1:0';

function bedrockConfigured() {
    return Boolean(
        (process.env.AWS_BEARER_TOKEN_BEDROCK || '').trim() ||
            process.env.AWS_ACCESS_KEY_ID ||
            process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ||
            process.env.AWS_EXECUTION_ENV
    );
}

function mimeToFormat(mime) {
    const m = String(mime || '').toLowerCase();
    if (m.includes('png')) return 'png';
    if (m.includes('gif')) return 'gif';
    if (m.includes('webp')) return 'webp';
    return 'jpeg';
}

function mimeToDocumentFormat(mime, url) {
    const m = String(mime || '').toLowerCase();
    const path = String(url || '').toLowerCase();
    if (m.includes('pdf') || path.endsWith('.pdf')) return 'pdf';
    if (m.includes('html') || path.endsWith('.html')) return 'html';
    if (m.includes('csv')) return 'csv';
    if (m.includes('text/plain') || path.endsWith('.txt')) return 'txt';
    if (m.includes('msword') || path.endsWith('.doc')) return 'doc';
    if (m.includes('wordprocessingml') || path.endsWith('.docx')) return 'docx';
    return null;
}

function parseJsonFromModel(raw) {
    const text = String(raw || '')
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/, '');
    try {
        return JSON.parse(text);
    } catch {
        const m = text.match(/\{[\s\S]*\}/);
        if (m) {
            try {
                return JSON.parse(m[0]);
            } catch {
                /* ignore */
            }
        }
        return null;
    }
}

function converseHttp({ modelId, body }) {
    const token = (process.env.AWS_BEARER_TOKEN_BEDROCK || '').trim();
    if (!token) {
        return Promise.reject(new Error('AWS_BEARER_TOKEN_BEDROCK is not set'));
    }
    const payload = JSON.stringify(body);
    const path = `/model/${encodeURIComponent(modelId)}/converse`;
    return new Promise((resolve, reject) => {
        const req = https.request(
            {
                hostname: `bedrock-runtime.${REGION}.amazonaws.com`,
                path,
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json',
                    Accept: 'application/json',
                    'Content-Length': Buffer.byteLength(payload),
                },
            },
            (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => {
                    const raw = Buffer.concat(chunks).toString('utf8');
                    let json = {};
                    try {
                        json = JSON.parse(raw);
                    } catch {
                        json = { message: raw };
                    }
                    if (res.statusCode >= 400) {
                        const msg =
                            json.message || json.Message || json.error?.message || raw.slice(0, 400);
                        const err = new Error(`Bedrock ${res.statusCode}: ${msg}`);
                        err.status = res.statusCode;
                        return reject(err);
                    }
                    resolve(json);
                });
            }
        );
        req.on('error', reject);
        req.setTimeout(45000, () => {
            req.destroy();
            reject(new Error('Bedrock Converse timed out'));
        });
        req.write(payload);
        req.end();
    });
}

function extractText(resp) {
    const blocks = resp?.output?.message?.content;
    if (!Array.isArray(blocks)) return '';
    return blocks
        .map((b) => (b && typeof b.text === 'string' ? b.text : ''))
        .join('')
        .trim();
}

/**
 * @param {object} opts
 * @param {string} opts.prompt
 * @param {Array<{ bytes: Buffer, mimeType?: string }>} [opts.images]
 * @param {'vision'|'text'} [opts.tier]
 * @param {number} [opts.maxTokens]
 * @param {number} [opts.temperature]
 * @param {string} [opts.system]
 */
async function converse({
    prompt,
    images = [],
    documents = [],
    tier = 'text',
    maxTokens = 2048,
    temperature = 0.2,
    system,
    model,
} = {}) {
    const modelId =
        model ||
        (tier === 'vision' || (images && images.length) || (documents && documents.length)
            ? NOVA_PRO
            : NOVA_LITE);
    const content = [];
    for (const img of images || []) {
        if (!img || !img.bytes) continue;
        const buf = Buffer.isBuffer(img.bytes) ? img.bytes : Buffer.from(img.bytes);
        const { toJpegForVision } = require('./media/imageBytes');
        const prepared = await toJpegForVision(buf);
        content.push({
            image: {
                format: mimeToFormat(prepared.mimeType),
                source: { bytes: prepared.bytes.toString('base64') },
            },
        });
    }
    for (const doc of documents || []) {
        if (!doc || !doc.bytes) continue;
        const buf = Buffer.isBuffer(doc.bytes) ? doc.bytes : Buffer.from(doc.bytes);
        const format = mimeToDocumentFormat(doc.mimeType, doc.name || doc.url);
        if (!format) continue;
        content.push({
            document: {
                format,
                name:
                    String(doc.name || 'document')
                        .replace(/[^A-Za-z0-9 _\-()[\]]/g, ' ')
                        .replace(/\s+/g, ' ')
                        .trim()
                        .slice(0, 80) || 'document',
                source: { bytes: buf.toString('base64') },
            },
        });
    }
    content.push({ text: String(prompt || '') });
    const body = {
        messages: [{ role: 'user', content }],
        inferenceConfig: {
            maxTokens,
            temperature,
        },
    };
    if (system) {
        body.system = [{ text: String(system) }];
    }
    const resp = await converseHttp({ modelId, body });
    return extractText(resp);
}

async function converseJson(opts) {
    const text = await converse(opts);
    const parsed = parseJsonFromModel(text);
    if (!parsed) {
        const err = new Error('Nova returned non-JSON');
        err.raw = text;
        throw err;
    }
    return parsed;
}

module.exports = {
    REGION,
    NOVA_PRO,
    NOVA_LITE,
    bedrockConfigured,
    converse,
    converseJson,
    parseJsonFromModel,
    mimeToFormat,
    mimeToDocumentFormat,
};
