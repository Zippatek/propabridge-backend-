/**
 * PROPABRIDGE — AI Agent HTTP Routes
 *
 * This file is a THIN HTTP ADAPTER only.
 * All orchestration logic lives in /services/agent/index.js.
 *
 * Routes:
 *   POST /ai/chat         → Main conversational agent
 *   GET  /ai/session/:id  → Retrieve session data
 *   POST /ai/summarize/:id → Manually trigger CRM summary
 *   POST /ai/followup      → Generate & optionally send WhatsApp follow-up
 */

const router = require('express').Router();
const agent = require('../services/agent');
const { getSession } = require('../services/db');
const { sendWhatsApp } = require('../services/twilio');
const gemini = require('../services/gemini');

/**
 * @swagger
 * /ai/chat:
 *   post:
 *     tags: [AI Agent]
 *     summary: Send a message to Propa (the AI property agent)
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [message]
 *             properties:
 *               message:
 *                 type: string
 *                 example: "I want a 4-bedroom house in Lokogoma, budget around 100 million"
 *               session_id:
 *                 type: string
 *                 description: Omit to start a new session
 *     responses:
 *       200:
 *         description: Agent response with properties and lead status
 */
router.post('/chat', async (req, res) => {
    try {
        const { message, session_id } = req.body;

        if (!message?.trim()) {
            return res.status(400).json({ error: 'Message is required' });
        }

        const result = await agent.processChat(message, session_id || null);
        res.json(result);

    } catch (err) {
        console.error('[AI Route Error]', err);
        res.status(500).json({
            error: 'Agent temporarily unavailable',
            fallback: 'Please contact us at hello@propabridge.com or +234 805 641 9040',
            details: process.env.NODE_ENV === 'development' ? err.message : undefined,
        });
    }
});

/**
 * @swagger
 * /ai/session/{session_id}:
 *   get:
 *     tags: [AI Agent]
 *     summary: Get full session data including conversation history
 */
router.get('/session/:session_id', async (req, res) => {
    const session = await getSession(req.params.session_id).catch(() => null);
    if (!session) return res.status(404).json({ error: 'Session not found' });
    res.json(session);
});

/**
 * @swagger
 * /ai/summarize/{session_id}:
 *   post:
 *     tags: [AI Agent]
 *     summary: Manually generate an AI summary of a session for CRM
 */
router.post('/summarize/:session_id', async (req, res) => {
    try {
        const session = await getSession(req.params.session_id);
        if (!session) return res.status(404).json({ error: 'Session not found' });

        const summary = await gemini.summarizeConversation(session.history || []);
        res.json({ summary, session_id: req.params.session_id, lead: session.lead });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * @swagger
 * /ai/followup:
 *   post:
 *     tags: [AI Agent]
 *     summary: Generate and optionally send a personalized WhatsApp follow-up
 */
router.post('/followup', async (req, res) => {
    try {
        const { name, phone, intent, location, budget, followup_type, send_whatsapp = false } = req.body;

        const message = await gemini.generateFollowUp({
            name, intent, location, budget,
            followupType: followup_type,
            daysAgo: req.body.days_ago || 1,
            propertiesShown: req.body.properties_shown || 'none',
        });

        let sent = false;
        if (send_whatsapp && phone) {
            await sendWhatsApp(phone, message);
            sent = true;
        }

        res.json({ message, sent, followup_type });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * @swagger
 * /ai/generate-listing:
 *   post:
 *     tags: [AI Agent]
 *     summary: Generate a property description using AI and location intelligence
 */
router.post('/generate-listing', async (req, res) => {
    try {
        const { propertyData, lat, lng } = req.body;
        if (!propertyData) {
            return res.status(400).json({ error: 'Property data is required' });
        }

        const mapsService = require('../services/maps');
        let locationIntelligence = null;
        let addressFallback = propertyData.neighborhood ? `${propertyData.neighborhood}, ${propertyData.city || 'Abuja'}, Nigeria` : null;
        
        locationIntelligence = await mapsService.getLocationIntelligence(lat, lng, addressFallback);

        const description = await gemini.generateListingDescription({ propertyData, locationIntelligence });
        res.json({ description, locationIntelligence });
    } catch (err) {
        console.error('[Generate Listing Error]', err);
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
