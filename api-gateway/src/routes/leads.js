/**
 * PROPABRIDGE — Leads Route
 * PostgreSQL-backed lead management
 */

const router = require('express').Router();
const { saveLead, getLeads, getLead, updateLead, resolveAgencyForProperty } = require('../services/db');
const { sendWhatsApp } = require('../services/twilio');
const logger = require('../utils/logger');
const { proxyRoute } = require('../middleware/route-contracts');

/**
 * @swagger
 * /leads:
 *   get:
 *     tags: [Leads]
 *     summary: Get all captured leads
 */
router.get('/', proxyRoute(async (req, res) => {
    try {
        const data = await getLeads({ status: req.query.status, limit: parseInt(req.query.limit) || 50 });
        res.json({ success: true, count: data.length, data });
    } catch (err) {
        logger.error('GET /leads failed', { message: err.message, stack: err.stack });
        res.status(500).json({ error: err.message });
    }
}));

/**
 * @swagger
 * /leads/{id}:
 *   get:
 *     tags: [Leads]
 *     summary: Get a single lead by ID
 */
router.get('/:id', proxyRoute(async (req, res) => {
    try {
        const lead = await getLead(req.params.id);
        if (!lead) return res.status(404).json({ error: 'Lead not found' });
        res.json({ success: true, data: lead });
    } catch (err) {
        logger.error('GET /leads/:id failed', { message: err.message, stack: err.stack, id: req.params.id });
        res.status(500).json({ error: err.message });
    }
}));

/**
 * @swagger
 * /leads/{id}/status:
 *   patch:
 *     tags: [Leads]
 *     summary: Update lead status
 */
router.patch('/:id/status', proxyRoute(async (req, res) => {
    try {
        await updateLead(req.params.id, { status: req.body.status, notes: req.body.notes });
        res.json({ success: true, id: req.params.id, status: req.body.status });
    } catch (err) {
        logger.error('PATCH /leads/:id/status failed', { message: err.message, stack: err.stack, id: req.params.id });
        res.status(500).json({ error: err.message });
    }
}));

/**
 * @swagger
 * /leads/{id}/whatsapp:
 *   post:
 *     tags: [Leads]
 *     summary: Manually send a WhatsApp message to a lead
 */
router.post('/:id/whatsapp', proxyRoute(async (req, res) => {
    try {
        const { phone, message } = req.body;
        const result = await sendWhatsApp(phone, message);
        await updateLead(req.params.id, { last_whatsapp: new Date().toISOString() });
        res.json({ success: true, sent_to: phone, sid: result.sid });
    } catch (err) {
        logger.error('POST /leads/:id/whatsapp failed', { message: err.message, stack: err.stack, id: req.params.id });
        res.status(500).json({ error: err.message });
    }
}));

/**
 * @swagger
 * /leads:
 *   post:
 *     tags: [Leads]
 *     summary: Capture a new lead from the website contact form
 */
router.post('/', proxyRoute(async (req, res) => {
    try {
        const { name, email, phone, message, intent, property_id } = req.body;

        if (!name || (!email && !phone)) {
            return res.status(400).json({ error: 'Name and either Email or Phone are required' });
        }

        const { v4: uuidv4 } = require('uuid');
        const leadId = `lead_${uuidv4().slice(0, 8)}`;

        // Fail-open ownership resolution: lead still saves if lookup misses.
        const agencyId = property_id ? await resolveAgencyForProperty(property_id) : null;

        await saveLead({
            id: leadId, name, email: email || null, phone: phone || null,
            status: 'new', source: 'web_form',
            intent: intent || 'viewing',
            property_interest: property_id ? [property_id] : [],
            property_id: property_id || null,
            agency_id: agencyId,
        });

        res.status(201).json({ success: true, message: 'Thank you! We have received your inquiry.', id: leadId });
    } catch (err) {
        logger.error('POST /leads failed', { message: err.message, stack: err.stack });
        res.status(500).json({ error: err.message });
    }
}));

module.exports = router;
