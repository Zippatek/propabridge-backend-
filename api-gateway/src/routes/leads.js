/**
 * PROPABRIDGE — Leads Route
 * PostgreSQL-backed lead management
 */

const router = require('express').Router();
const { saveLead, getLeads, getLead, updateLead, resolveAgencyForProperty } = require('../services/db');
const { sendWhatsApp } = require('../services/twilio');
const logger = require('../utils/logger');
const { proxyRoute } = require('../middleware/route-contracts');
const { pool } = require('../config/database');

async function insertPublicPendingListing(body, { name, phone, email, intent }) {
    const location = body.location || body.address_line || body.address || null;
    const priceNum = body.price ? parseInt(String(body.price).replace(/\D/g, ''), 10) : null;
    const listingIntent = intent === 'rent' ? 'rent_out' : 'sell';
    const photos = body.media_link || body.mediaLink
        ? [body.media_link || body.mediaLink]
        : [];
    const descriptionParts = [
        body.title && `Title: ${body.title}`,
        body.message,
        body.interior && `Interior: ${body.interior}`,
        body.exterior && `Exterior: ${body.exterior}`,
        body.building && `Building: ${body.building}`,
        body.lotSize && `Lot size: ${body.lotSize}`,
        body.interiorArea && `Interior area: ${body.interiorArea}`,
        body.yearBuilt && `Year built: ${body.yearBuilt}`,
        body.ownerType && `Submitter: ${body.ownerType}`,
        email && `Email: ${email}`,
    ].filter(Boolean);

    try {
        const { rows } = await pool.query(
            `INSERT INTO pending_listings
               (submitter_phone, submitter_name, property_type, intent, location,
                bedrooms, bathrooms, price, description, photos, raw_session)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb)
             RETURNING id`,
            [
                phone,
                name || null,
                body.property_type || body.propertyType || null,
                listingIntent,
                location,
                body.bedrooms ? parseInt(body.bedrooms, 10) : null,
                body.bathrooms ? parseInt(body.bathrooms, 10) : null,
                Number.isFinite(priceNum) ? priceNum : null,
                descriptionParts.join('\n') || null,
                JSON.stringify(photos),
                JSON.stringify({
                    source: 'submit_property_form',
                    listing_type: body.listingType || body.listing_type || intent,
                    floors: body.floors || null,
                    parking: body.parking || null,
                    media_link: body.mediaLink || body.media_link || null,
                    best_time: body.bestTime || body.best_time || null,
                    owner_email: email || null,
                }),
            ]
        );
        return rows[0]?.id || null;
    } catch (err) {
        logger.error('insertPublicPendingListing failed', { message: err.message });
        return null;
    }
}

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

        const location = req.body.location || req.body.address_line || req.body.address || null;
        const bedrooms = req.body.bedrooms != null ? req.body.bedrooms : null;
        const priceRaw = req.body.price || req.body.asking_price_ngn || null;
        const budget = priceRaw != null ? String(priceRaw) : null;

        await saveLead({
            id: leadId, name, email: email || null, phone: phone || null,
            status: 'new', source: req.body.source || 'web_form',
            intent: intent || 'viewing',
            location_preference: location,
            bedrooms,
            budget,
            property_interest: property_id ? [property_id] : [],
            property_id: property_id || null,
            agency_id: agencyId,
        });

        let pendingListingId = null;
        if (phone && (location || req.body.title || req.body.property_type || req.body.propertyType)) {
            pendingListingId = await insertPublicPendingListing(req.body, { name, phone, email, intent });
        }

        res.status(201).json({
            success: true,
            message: 'Thank you! We have received your inquiry.',
            id: leadId,
            pending_listing_id: pendingListingId,
        });
    } catch (err) {
        logger.error('POST /leads failed', { message: err.message, stack: err.stack });
        res.status(500).json({ error: err.message });
    }
}));

module.exports = router;
