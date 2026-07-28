/**
 * PROPABRIDGE — Twilio Notifications Service
 * WhatsApp + SMS outreach pipeline
 *
 * Mock sends are allowed only when:
 *   - ALLOW_WHATSAPP_MOCK=true, OR
 *   - NODE_ENV is not "production"
 * In production without ALLOW_WHATSAPP_MOCK, missing/broken Twilio fails loudly.
 */

let client = null;
let clientInitError = null;

function allowWhatsAppMock() {
    if (process.env.ALLOW_WHATSAPP_MOCK === 'true') return true;
    if (process.env.ALLOW_WHATSAPP_MOCK === 'false') return false;
    return process.env.NODE_ENV !== 'production';
}

function credentialsConfigured() {
    const sid = process.env.TWILIO_ACCOUNT_SID;
    const token = process.env.TWILIO_AUTH_TOKEN;
    return Boolean(sid && token && !String(sid).startsWith('ACxx'));
}

function getWhatsAppStatus() {
    const sid = process.env.TWILIO_ACCOUNT_SID || '';
    const token = process.env.TWILIO_AUTH_TOKEN || '';
    const from = process.env.TWILIO_WHATSAPP_FROM || '';
    const configured = credentialsConfigured();
    let moduleOk = false;
    let moduleError = null;
    try {
        require.resolve('twilio');
        moduleOk = true;
    } catch (err) {
        moduleError = err.message || 'twilio package missing';
    }
    if (clientInitError) {
        moduleError = moduleError || clientInitError;
    }
    const ready = configured && moduleOk && !clientInitError;
    const mockAllowed = allowWhatsAppMock();
    return {
        configured,
        moduleOk,
        moduleError,
        fromSet: Boolean(from),
        ready,
        mockAllowed,
        will_mock: !ready && mockAllowed,
        accountSidPrefix: sid ? `${String(sid).slice(0, 4)}…` : null,
    };
}

function getClient() {
    if (client) return client;

    if (!credentialsConfigured()) {
        const msg = 'Twilio not configured (TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN)';
        if (!allowWhatsAppMock()) {
            throw new Error(msg);
        }
        console.warn(`⚠️  ${msg} — WhatsApp/SMS will be logged but not sent`);
        return null;
    }

    try {
        const twilio = require('twilio');
        client = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
        clientInitError = null;
        console.log('✅ Twilio client initialized');
        return client;
    } catch (err) {
        clientInitError = err.message || 'Twilio init failed';
        console.warn('⚠️  Twilio init failed:', clientInitError);
        if (!allowWhatsAppMock()) {
            throw new Error(`Twilio init failed: ${clientInitError}`);
        }
        return null;
    }
}

// ─── Format Nigerian phone numbers ───────────────────────────────────────────
function formatNigerianPhone(phone) {
    if (!phone) return null;
    // Strip WhatsApp channel prefix before digit normalization
    // (e.g. "whatsapp:+234801…") — otherwise we produce "+234whatsapp:+234…".
    let clean = String(phone).replace(/^whatsapp:/i, '').replace(/[\s\-\(\)]/g, '');
    if (clean.startsWith('0') && clean.length === 11) return '+234' + clean.slice(1);
    if (clean.startsWith('234') && !clean.startsWith('+')) return '+' + clean;
    if (clean.startsWith('+')) return clean;
    return '+234' + clean;
}

// ─── Phone Validation ────────────────────────────────────────────────────────
function isSendablePhone(phone) {
    if (!phone) return false;
    let clean = String(phone).toLowerCase().trim();
    if (!clean || ['none', 'null', '0', 'n/a'].includes(clean)) return false;
    if (
        clean.startsWith('web:') ||
        clean.startsWith('sess_') ||
        clean.startsWith('wa_') ||
        clean.startsWith('radar:')
    ) {
        return false;
    }
    let digits = clean.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15) return false;
    if (new Set(digits).size <= 1) return false; // all same digits
    return true;
}

function normalizeOpsPhone(raw) {
    if (!raw) return null;
    let digits = String(raw).replace(/whatsapp:/i, '').replace(/\D/g, '');
    if (!digits) return null;
    if (digits.startsWith('0') && digits.length === 11) {
        digits = '234' + digits.slice(1);
    } else if (digits.length === 10 && '789'.includes(digits[0])) {
        digits = '234' + digits;
    }
    if (digits.length < 10 || digits.length > 15) return null;
    if (new Set(digits).size <= 1) return null;
    return `+${digits}`;
}

function opsAlertPhones() {
    // Prefer multi-phone OPS_ALERT_PHONES; then legacy aliases; then ADMIN_PHONE.
    const groups = [
        process.env.OPS_ALERT_PHONES,
        process.env.OPS_WHATSAPP_NUMBER,
        process.env.ADMIN_ALERT_PHONE,
        process.env.ADMIN_PHONE,
    ];
    for (const raw of groups) {
        if (!raw) continue;
        const phones = String(raw)
            .split(/[,;]/)
            .map((p) => normalizeOpsPhone(p.trim()))
            .filter(Boolean);
        const seen = new Set();
        const out = [];
        for (const p of phones) {
            if (!seen.has(p)) {
                seen.add(p);
                out.push(p);
            }
        }
        if (out.length) return out;
    }
    return [];
}

function opsWhatsAppFrom() {
    // Prefer explicit ops From; fall back to UK voice sender so admin alerts
    // can WhatsApp without using the NG Propa consumer From.
    return (
        process.env.OPS_TWILIO_WHATSAPP_FROM ||
        process.env.OPS_WHATSAPP_FROM ||
        process.env.TWILIO_WHATSAPP_VOICE_FROM ||
        ''
    ).trim() || null;
}

/** Ops alert: WhatsApp via separate From when available, plus SMS backup.
 *  Freeform WA can accept then fail async (63016) for numbers without an
 *  open session — SMS ensures customer-care still gets the ping.
 */
async function sendOpsAlert(message) {
    const phones = opsAlertPhones();
    if (!phones.length || !(message || '').trim()) return 0;
    const from = opsWhatsAppFrom();
    const smsBody = String(message).slice(0, 1500);
    let sent = 0;
    for (const phone of phones) {
        let ok = false;
        if (from) {
            try {
                const sid = await sendWhatsApp(phone, message, {
                    fromNumber: from,
                    opsChannel: true,
                });
                if (sid) ok = true;
            } catch (e) {
                console.warn('[ops] WA alert failed for ***' + phone.slice(-4), e.message);
            }
        }
        try {
            const sid = await sendSMS(phone, smsBody);
            if (sid) ok = true;
        } catch (e) {
            console.warn('[ops] SMS alert failed for ***' + phone.slice(-4), e.message);
        }
        if (ok) sent += 1;
    }
    return sent;
}

function isRealE164Phone(phone) {
    return isSendablePhone(phone);
}

function formatAlertPhoneDisplay(phone, sourceUrl) {
    if (isRealE164Phone(phone)) return phone;
    if (sourceUrl) return 'not in post — open source URL';
    return null;
}

// ─── Auto-Chunking for Long Messages ─────────────────────────────────────────
function chunkForWhatsApp(text, maxLen = 1500) {
    if (!text) return [];
    if (text.length <= maxLen) return [text];

    function splitOn(separator, parts) {
        let out = [];
        let current = "";
        for (let piece of parts) {
            let candidate = current + (current ? separator : "") + piece;
            if (candidate.length <= maxLen) {
                current = candidate;
            } else {
                if (current) out.push(current);
                if (piece.length > maxLen) {
                    out.push(...chunkForWhatsApp(piece, maxLen));
                    current = "";
                } else {
                    current = piece;
                }
            }
        }
        if (current) out.push(current);
        return out;
    }

    if (text.includes('\n\n')) {
        let chunks = splitOn('\n\n', text.split('\n\n'));
        if (chunks.every(c => c.length <= maxLen)) return chunks;
    }
    if (text.includes('\n')) {
        let chunks = splitOn('\n', text.split('\n'));
        if (chunks.every(c => c.length <= maxLen)) return chunks;
    }
    let sentences = text.split(/(?<=[.!?])\s+/);
    if (sentences.length > 1) {
        let chunks = splitOn(' ', sentences);
        if (chunks.every(c => c.length <= maxLen)) return chunks;
    }
    let words = text.split(' ');
    if (words.length > 1) {
        let chunks = splitOn(' ', words);
        if (chunks.every(c => c.length <= maxLen)) return chunks;
    }
    let hardChunks = [];
    for (let i = 0; i < text.length; i += maxLen) {
        hardChunks.push(text.substring(i, i + maxLen));
    }
    return hardChunks;
}

// ─── Template Parameter Sanitization ─────────────────────────────────────────
function sanitizeParam(param) {
    if (!param) return '';
    // Strip emojis and non-alphanumeric/spaces/basic punctuation to prevent template validation failure
    return String(param).replace(/[\u1000-\uFFFF]/g, '').trim();
}

function mockResult(channel, to, message) {
    console.log(`[${channel} Mock] To: ${to}\n${message}\n---`);
    return { sid: 'mock_' + Date.now(), status: 'mock_sent', mock: true };
}

// ─── Send WhatsApp message ────────────────────────────────────────────────────
/**
 * @param {string} phone
 * @param {string} message
 * @param {{ fromNumber?: string|null, opsChannel?: boolean }} [opts]
 *   opsChannel: use OPS_TWILIO_WHATSAPP_FROM when set so Ops notifies don't share
 *   the Propa AI consumer chat From (separate WhatsApp thread when configured).
 */
async function sendWhatsApp(phone, message, opts = {}) {
    if (!isSendablePhone(phone)) {
        console.warn('⚠️ sendWhatsApp: rejecting non-phone target', phone);
        return null;
    }

    const to = formatNigerianPhone(phone);
    if (!to) throw new Error('Invalid phone number');

    const twilioClient = getClient();
    if (!twilioClient) {
        return mockResult('WhatsApp', to, message);
    }

    const fromOverride =
        (opts && opts.fromNumber) ||
        (opts && opts.opsChannel ? opsWhatsAppFrom() : null);
    const from =
        fromOverride ||
        process.env.TWILIO_WHATSAPP_FROM ||
        'whatsapp:+2348055551300';

    let chunks = chunkForWhatsApp(message);
    let lastSid = null;

    try {
        for (let i = 0; i < chunks.length; i++) {
            let msg = await twilioClient.messages.create({
                body: chunks[i],
                from,
                to: `whatsapp:${to}`,
            });
            lastSid = msg.sid;
            if (i < chunks.length - 1) {
                await new Promise(r => setTimeout(r, 400));
            }
        }
        return lastSid;
    } catch (err) {
        if (err.code === 21656) {
            console.error(`⚠️ Non-WhatsApp number detected (21656): ${to}. Updating database.`);
            try {
                const { getPool } = require('./db');
                const pool = getPool();
                await pool.query('UPDATE leads SET whatsapp_valid = false WHERE phone = $1 OR phone = $2', [phone, to]);
            } catch (dbErr) {
                console.error('Failed to update DB for non-WhatsApp number:', dbErr.message);
            }
        }
        throw err;
    }
}

// ─── Send SMS ─────────────────────────────────────────────────────────────────
async function sendSMS(phone, message) {
    const to = formatNigerianPhone(phone);
    if (!to) throw new Error('Invalid phone number');

    const from = process.env.TWILIO_SMS_NUMBER || process.env.TWILIO_SMS_FROM;
    if (!from) {
        throw new Error('TWILIO_SMS_FROM / TWILIO_SMS_NUMBER is not configured');
    }

    const twilioClient = getClient();
    if (!twilioClient) {
        return mockResult('SMS', to, message);
    }

    return await twilioClient.messages.create({
        body: message,
        from,
        to,
    });
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Returns the right emoji and noun for a property based on its type.
 * Fixes the bug where commercial/land listings were labelled as "home".
 */
function propertyTypeLabel(propertyType) {
    const t = (propertyType || '').toLowerCase();
    if (['land', 'plot', 'plots'].includes(t)) return { icon: '🌍', noun: 'land parcel' };
    if (['commercial', 'office', 'shop', 'warehouse', 'retail'].includes(t)) return { icon: '🏢', noun: 'commercial property' };
    if (['villa', 'penthouse'].includes(t)) return { icon: '🏡', noun: t };
    return { icon: '🏠', noun: 'property' };
}

// ─── Message Templates ────────────────────────────────────────────────────────
const templates = {

    leadWelcome: (name, location, budget) => `
Hi ${sanitizeParam(name) || 'there'} 👋

Thanks for reaching out on *Propabridge*!

I'm putting together your personalized list of verified properties${location ? ` in *${location}*` : ''}${budget ? ` within *${budget}*` : ''}.

✅ Every property on Propabridge is fraud-checked and agent-verified.

I'll send your shortlist shortly. Browse now:
🔗 propabridge.com

— Propa, your AI property guide
`.trim(),

    // ── leadWelcomeCommercial — used when intent is commercial/land/investment
    leadWelcomeCommercial: (name, location, budget) => `
Hi ${sanitizeParam(name) || 'there'} 👋

Thanks for reaching out on *Propabridge*!

I'm sourcing verified *commercial & investment properties*${location ? ` in *${location}*` : ''}${budget ? ` within *${budget}*` : ''} for you right now.

✅ All listings are fraud-checked and title-verified.

I'll send your options shortly. Explore now:
🔗 propabridge.com/commercial

— Propa, Propabridge Commercial Desk
`.trim(),

    // ── leadWelcomeLand — used when intent is land purchase
    leadWelcomeLand: (name, location, budget) => `
Hi ${sanitizeParam(name) || 'there'} 👋

Thanks for contacting *Propabridge*!

I'm putting together verified *land & plot listings*${location ? ` in *${location}*` : ''}${budget ? ` within *${budget}*` : ''} for you.

✅ Title documents verified. Survey plans confirmed.

Your shortlist is on its way. Explore now:
🔗 propabridge.com/land

— Propa, your AI property guide
`.trim(),

    // ── leadWelcomeRental — used when intent is short-let or rental
    leadWelcomeRental: (name, location, budget) => `
Hi ${sanitizeParam(name) || 'there'} 👋

Thanks for reaching out on *Propabridge*!

I'm finding the best *rental & short-let options*${location ? ` in *${location}*` : ''}${budget ? ` within *${budget}*` : ''} for you.

✅ Every landlord is verified. No agency scams.

I'll send your matches shortly.
🔗 propabridge.com

— Propa, your AI property guide
`.trim(),

    // ── leadWelcomeOffPlan — used when intent is off-plan / new development
    leadWelcomeOffPlan: (name, location, budget) => `
Hi ${sanitizeParam(name) || 'there'} 👋

Thanks for your interest in *Propabridge*!

I'm compiling *off-plan & new development opportunities*${location ? ` in *${location}*` : ''}${budget ? ` within *${budget}*` : ''} for you.

✅ Agencies verified. Milestone payment plans confirmed.

Your tailored list is coming. Explore now:
🔗 propabridge.com/off-plan

— Propa, your AI property guide
`.trim(),

    newPropertyMatch: (name, property) => {
        const { icon, noun } = propertyTypeLabel(property.property_type);
        const bedsLine = property.bedrooms && !['land', 'commercial'].includes((property.property_type || '').toLowerCase())
            ? `🛏 ${property.bedrooms} bedrooms | ` : '';
        return `
Hi ${name} ${icon}

*New match just listed!*

*${property.title}*
💰 ${property.price}
📍 ${property.neighbourhood || property.neighborhood}, ${property.city || 'Nigeria'}
${bedsLine}✅ Verified ${noun}

Interested? Reply *VIEW* to book a visit or *MORE* for full details.

— Propabridge
`.trim();
    },

    // ── newCommercialMatch — dedicated template for commercial property alerts
    newCommercialMatch: (name, property) => `
Hi ${name} 🏢

*New commercial listing — just in!*

*${property.title}*
💰 ${property.price}
📍 ${property.neighbourhood || property.neighborhood}, ${property.city || 'Nigeria'}
📐 ${property.size_sqm ? `${property.size_sqm} sqm | ` : ''}✅ Title Verified

Perfect for offices, retail, or investment.

Reply *VIEW* to arrange an inspection or *DETAILS* for the full spec sheet.

— Propabridge Commercial
`.trim(),

    // ── newLandMatch — dedicated template for land/plot alerts
    newLandMatch: (name, property) => `
Hi ${name} 🌍

*New land listing — just listed!*

*${property.title}*
💰 ${property.price}
📍 ${property.neighbourhood || property.neighborhood}, ${property.city || 'Nigeria'}
📐 ${property.size_sqm ? `${property.size_sqm} sqm | ` : ''}✅ Title Verified

Secure your plot before it sells. Reply *VIEW* to arrange a site visit.

— Propabridge
`.trim(),

    // ── newOffPlanMatch — dedicated template for off-plan property alerts
    newOffPlanMatch: (name, property) => `
Hi ${name} 🏗️

*New off-plan opportunity!*

*${property.title}*
💰 From ${property.price}
📍 ${property.neighbourhood || property.neighborhood}, ${property.city || 'Nigeria'}
📅 ${property.construction_status || 'Under construction'} | ✅ Agency Verified

Flexible payment plans available.

Reply *VIEW* for a detailed brochure or *CALL* to speak with an advisor.

— Propabridge
`.trim(),

    viewingConfirmation: (name, property, date, time, agentName) => `
✅ *Viewing Confirmed!*

Hi ${name}, your property viewing is booked:

🏠 *${property.title}*
📍 ${property.location || property.address}
📅 *${date}*
⏰ *${time}*
👤 Agent: ${agentName || 'Propabridge Agent'}

*What to bring:* Valid ID and any previous tenancy documents.

Reply *CANCEL* to cancel or *RESCHEDULE* to change the time.

— Propabridge 🏠
propabridge.com
`.trim(),

    viewingReminder24h: (name, property, time, address) => `
Hi ${name} ⏰

*Reminder:* Your property viewing is *TOMORROW* at *${time}*

🏠 ${property.title}
📍 ${address}

Need directions? Reply *DIRECTIONS*.
Need to reschedule? Reply *RESCHEDULE*.

See you tomorrow! 😊

— Propabridge
`.trim(),

    viewingReminder1h: (name, propertyTitle, time, address) => `
Hi ${name}! Your viewing is in *1 hour* ⏰

📍 *${address}*
⏰ ${time}

Safe travels — see you soon!

— Propabridge 🏠
`.trim(),

    postViewing: (name, propertyTitle) => `
Hi ${name} 😊

Hope your viewing of *${propertyTitle}* went well!

What did you think? Reply:
1️⃣ *INTERESTED* — I want to proceed
2️⃣ *MAYBE* — I need to think about it
3️⃣ *NOT FOR ME* — Show me other options

— Propabridge 🏠
`.trim(),

    hotLeadAlert: (lead) => {
        const phoneDisplay = formatAlertPhoneDisplay(
            lead.phone,
            lead.source_url || lead.sourceUrl,
        );
        const phoneLine = phoneDisplay ? `*Phone:* ${phoneDisplay}` : null;
        return `
🔥 *HOT LEAD ALERT*
*Name:* ${sanitizeParam(lead.name) || 'Unknown'}
${phoneLine ? phoneLine + '\n' : ''}*Budget:* ${lead.budget || 'Not specified'}
*Location:* ${lead.location_preference || lead.location || 'Not specified'}
*Intent:* ${lead.intent || 'Unknown'}
*Score:* ${lead.score}/100

Session: ${lead.session_id || '—'}
Time: ${new Date().toLocaleString('en-NG')}
`.trim();
    },

};

module.exports = {
    sendWhatsApp,
    sendSMS,
    sendOpsAlert,
    formatNigerianPhone,
    templates,
    getWhatsAppStatus,
    allowWhatsAppMock,
    opsAlertPhones,
    opsWhatsAppFrom,
    isSendablePhone,
    isRealE164Phone,
    formatAlertPhoneDisplay,
};
