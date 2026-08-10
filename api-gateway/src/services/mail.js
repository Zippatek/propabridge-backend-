/**
 * Transactional email — Resend primary, SendGrid fallback.
 * Used for password reset and other fail-loud prod paths.
 */
const axios = require('axios');

const FROM_EMAIL = process.env.FROM_EMAIL || 'noreply@propabridge.com';
const FROM_NAME = process.env.FROM_NAME || 'Propabridge';

function hasEmailProvider() {
    const resend = process.env.RESEND_API_KEY;
    if (resend && !resend.startsWith('SG.')) return true;
    if (process.env.SENDGRID_API_KEY) return true;
    if (process.env.SMTP_HOST) return true;
    return false;
}

/**
 * @param {{ to: string, subject: string, text?: string, html?: string }} opts
 */
async function sendEmail({ to, subject, text = '', html = '' }) {
    const recipient = String(to || '').trim();
    if (!recipient || !recipient.includes('@')) {
        throw new Error('Invalid email recipient');
    }

    const resendKey = process.env.RESEND_API_KEY;
    if (resendKey && !resendKey.startsWith('SG.')) {
        const r = await axios.post(
            'https://api.resend.com/emails',
            {
                from: `${FROM_NAME} <${FROM_EMAIL}>`,
                to: [recipient],
                subject,
                html: html || text.replace(/\n/g, '<br>'),
                text: text || '',
            },
            {
                headers: { Authorization: `Bearer ${resendKey}` },
                timeout: 15000,
                validateStatus: () => true,
            },
        );
        if (r.status >= 200 && r.status < 300) {
            return { success: true, provider: 'resend', id: r.data?.id };
        }
        throw new Error(`Resend failed (${r.status}): ${typeof r.data === 'string' ? r.data : JSON.stringify(r.data)}`);
    }

    const sendgridKey = process.env.SENDGRID_API_KEY;
    if (sendgridKey) {
        const r = await axios.post(
            'https://api.sendgrid.com/v3/mail/send',
            {
                personalizations: [{ to: [{ email: recipient }], subject }],
                from: { email: FROM_EMAIL, name: FROM_NAME },
                content: [
                    { type: 'text/plain', value: text || '' },
                    { type: 'text/html', value: html || text.replace(/\n/g, '<br>') },
                ],
            },
            {
                headers: { Authorization: `Bearer ${sendgridKey}` },
                timeout: 15000,
                validateStatus: () => true,
            },
        );
        if (r.status >= 200 && r.status < 300) {
            return { success: true, provider: 'sendgrid' };
        }
        throw new Error(`SendGrid failed (${r.status})`);
    }

    throw new Error('No email provider configured (RESEND_API_KEY / SENDGRID_API_KEY / SMTP_HOST)');
}

module.exports = { sendEmail, hasEmailProvider };
