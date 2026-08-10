/**
 * PROPABRIDGE — Notifications Route
 * WhatsApp + SMS + AI-generated follow-up messages
 */

const router = require('express').Router();
const { sendWhatsApp, sendSMS } = require('../services/twilio');
const { generateFollowUp } = require('../services/gemini');

/**
 * @swagger
 * /notifications/whatsapp:
 *   post:
 *     tags: [Notifications]
 *     summary: Send a WhatsApp message
 */
router.post('/whatsapp', async (req, res) => {
    try {
        const { phone, message } = req.body;
        if (!phone || !message) return res.status(400).json({ error: 'phone and message are required' });
        const result = await sendWhatsApp(phone, message);
        const sid =
            typeof result === 'string'
                ? result
                : result && result.sid
                  ? String(result.sid)
                  : null;
        const mock = Boolean(result && result.mock) || (sid && String(sid).startsWith('mock_'));
        res.json({
            success: true,
            message_sid: sid,
            to: phone,
            mock: Boolean(mock),
            will_mock: Boolean(mock),
            configured: !mock,
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * @swagger
 * /notifications/sms:
 *   post:
 *     tags: [Notifications]
 *     summary: Send an SMS message
 */
router.post('/sms', async (req, res) => {
    try {
        const { phone, message } = req.body;
        if (!phone || !message) return res.status(400).json({ error: 'phone and message are required' });
        const result = await sendSMS(phone, message);
        res.json({ success: true, message_sid: result.sid });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * @swagger
 * /notifications/ai-followup:
 *   post:
 *     tags: [Notifications]
 *     summary: Generate an AI-personalized follow-up and optionally send via WhatsApp
 */
router.post('/ai-followup', async (req, res) => {
    try {
        const { name, phone, intent, location, budget, followup_type, send_now = false } = req.body;

        if (!followup_type) return res.status(400).json({ error: 'followup_type is required' });

        const message = await generateFollowUp({
            name, intent, location, budget,
            followupType: followup_type,
            daysAgo: req.body.days_ago || 1,
            propertiesShown: req.body.properties_shown || 'none',
        });

        let sent = false;
        if (send_now && phone) {
            await sendWhatsApp(phone, message);
            sent = true;
        }

        res.json({ success: true, message, sent, followup_type });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
