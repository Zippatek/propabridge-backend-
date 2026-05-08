/**
 * PROPABRIDGE — Framer Integration API
 * Handles public form submissions for Contact, Subscriptions, and Property Submissions
 */

const router = require('express').Router();
const { saveLead, saveSubscription, getSession, addMessageToSession } = require('../services/db');
const { pool } = require('../config/database');
const { v4: uuidv4 } = require('uuid');
const { generatePropertyId, getCityCode } = require('../utils/propertyId');

/**
 * @swagger
 * /api/contact:
 *   post:
 *     tags: [Framer Integration]
 *     summary: Capture contact form submissions
 */
router.post('/contact', async (req, res) => {
    try {
        const { name, email, phone, message } = req.body;
        
        // Framer forms sometimes wrap data, but we'll assume direct fields for now
        if (!name || !email) {
            return res.status(400).json({ error: 'Name and Email are required' });
        }

        const leadId = `lead_${uuidv4().slice(0, 8)}`;
        await saveLead({
            id: leadId,
            name,
            email,
            phone: phone || null,
            notes: message || 'Web contact form submission',
            status: 'new',
            source: 'web_contact'
        });

        res.status(201).json({ 
            success: true, 
            message: 'Thank you! We have received your message and will get back to you shortly.',
            id: leadId 
        });
    } catch (err) {
        console.error('[API Contact Error]', err);
        res.status(500).json({ error: 'Failed to process contact request' });
    }
});

/**
 * @swagger
 * /api/subscribe:
 *   post:
 *     tags: [Framer Integration]
 *     summary: Capture newsletter subscriptions
 */
router.post('/subscribe', async (req, res) => {
    try {
        const { email } = req.body;
        if (!email) {
            return res.status(400).json({ error: 'Email is required' });
        }

        // Email validation regex
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(email)) {
            return res.status(400).json({ error: 'Please provide a valid email address' });
        }

        await saveSubscription(email);

        res.status(201).json({ 
            success: true, 
            message: 'Successfully subscribed to the newsletter!' 
        });
    } catch (err) {
        // Handle unique constraint if user already subscribed (Postgres code 23505)
        if (err.code === '23505') {
            return res.status(200).json({ 
                success: true, 
                message: 'You are already subscribed to our newsletter! Thank you for your continued interest.' 
            });
        }
        console.error('[API Subscribe Error]', err);
        res.status(500).json({ error: 'Failed to process subscription' });
    }
});


/**
 * @swagger
 * /api/property-submit:
 *   post:
 *     tags: [Framer Integration]
 *     summary: Public property submission form
 */
router.post('/property-submit', async (req, res) => {
    try {
        const data = req.body;
        
        if (!data.title || !data.email) {
            return res.status(400).json({ error: 'Property title and contact email are required' });
        }

        // Generate structured property ID: PB-[CityCode]-[Num]
        // Falls back to UUID-based ID if city is unknown/missing
        let propertyId;
        const cityCode = getCityCode(data.city || data.location || '');
        if (cityCode) {
            propertyId = await generatePropertyId(cityCode);
        } else {
            propertyId = `PB-UNK-${uuidv4().slice(0, 8).toUpperCase()}`;
        }
        const leadId = `lead_${uuidv4().slice(0, 8)}`;

        // 1. Capture as a lead first
        await saveLead({
            id: leadId,
            name: data.name || 'Web Submitter',
            email: data.email,
            phone: data.phone || null,
            status: 'new',
            source: 'property_submission',
            notes: `Submitted property: ${data.title}. Location: ${data.location || 'N/A'}`
        });

        // 2. Insert into properties (canonical) with 'pending_review' status
        const query = `
            INSERT INTO properties 
            (property_id, title, description, price, location, bedrooms, bathrooms, status, transaction_type, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
        `;
        
        await pool.query(query, [
            propertyId,
            data.title,
            data.description || '',
            data.price || 'Contact for price',
            data.location || '',
            data.bedrooms || '0',
            data.bathrooms || '0',
            'pending_review',
            data.intent || 'sale'
        ]);

        res.status(201).json({ 
            success: true, 
            message: 'Your property has been submitted for review! Our team will contact you soon.',
            property_id: propertyId
        });
    } catch (err) {
        console.error('[API Property-Submit Error]', err);
        res.status(500).json({ error: 'Failed to submit property' });
    }
});

/**
 * @swagger
 * /api/chat/history:
 *   get:
 *     tags: [Framer Integration]
 *     summary: Retrieve chat history for a session
 */
router.get('/chat/history', async (req, res) => {
    try {
        const { session_id } = req.query;
        if (!session_id) return res.status(400).json({ error: 'session_id is required' });

        const session = await getSession(session_id).catch(() => null);
        if (!session) return res.json({ success: true, history: [] });

        res.json({ success: true, history: session.history || [] });
    } catch (err) {
        console.error('[API Chat History Error]', err);
        res.status(500).json({ error: 'Failed to fetch history' });
    }
});

/**
 * @swagger
 * /api/chat/save:
 *   post:
 *     tags: [Framer Integration]
 *     summary: Persist a single chat message
 */
router.post('/chat/save', async (req, res) => {
    try {
        const { session_id, role, content } = req.body;
        if (!session_id || !role || !content) {
            return res.status(400).json({ error: 'session_id, role, and content are required' });
        }

        await addMessageToSession(session_id, role, content);
        res.json({ success: true, message: 'Message saved' });
    } catch (err) {
        console.error('[API Chat Save Error]', err);
        res.status(500).json({ error: 'Failed to save message' });
    }
});

/**
 * @swagger
 * /api/tour:
 *   post:
 *     tags: [Public API]
 *     summary: Request a property tour/viewing
 */
router.post('/tour', async (req, res) => {
    try {
        const { property_id, name, phone, email, date, time } = req.body;

        if (!property_id || !name || !phone) {
            return res.status(400).json({ error: 'property_id, name, and phone are required' });
        }

        const { getProperty, saveAppointment, checkAppointmentConflict } = require('../services/db');
        const { createViewingEvent, getAvailableSlots } = require('../services/calendar');
        const { sendWhatsApp, templates } = require('../services/twilio');

        const property = await getProperty(property_id);
        if (!property) return res.status(404).json({ error: 'Property not found' });

        const apptDate = date || new Date(Date.now() + 86400000).toISOString().split('T')[0];
        const apptTime = time || '10:00 AM';

        // Check DB-level conflict first
        const conflict = await checkAppointmentConflict(property.property_id, apptDate, apptTime).catch(() => null);
        if (conflict) {
            return res.status(409).json({
                error: `This time slot is already booked.`,
                conflict: {
                    date: conflict.date,
                    time: conflict.time,
                    status: conflict.status,
                },
            });
        }

        // Check Google Calendar availability
        const slots = await getAvailableSlots(apptDate).catch(() => []);
        const isAvailable = slots.length === 0 || slots.find(s => s.time === apptTime && s.available);

        if (!isAvailable) {
            const availableTimes = slots.filter(s => s.available).map(s => s.time).slice(0, 3).join(', ');
            return res.status(400).json({ 
                error: `Requested time ${apptTime} is booked.`,
                suggested_slots: availableTimes 
            });
        }

        const calendarEvent = await createViewingEvent({
            lead: { name, phone, email },
            property, date: apptDate, time: apptTime
        }).catch(() => null);

        const appt = await saveAppointment({
            property_id: property.property_id,
            lead_name: name, lead_phone: phone, lead_email: email,
            property_title: property.title, property_address: property.location,
            date: apptDate, time: apptTime, agent_name: property.agent,
            calendar_event_id: calendarEvent?.event_id,
            calendar_link: calendarEvent?.event_link
        });

        let whatsappSent = false;
        try {
            await sendWhatsApp(phone, templates.viewingConfirmation(name, property, apptDate, apptTime, property.agent));
            whatsappSent = true;
        } catch (e) {
            console.warn('WhatsApp during tour request failed:', e.message);
        }

        res.status(201).json({
            success: true,
            message: 'Tour request received!',
            appointment_id: appt.id,
            whatsapp_sent: whatsappSent
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;

