/**
 * PROPABRIDGE — Contact Messages (Feedback Inbox) Route
 * Lightweight, isolated ingestion and management
 */

const router = require('express').Router();
const { saveContactMessage, getContactMessages, getContactMessage, updateContactMessageStatus } = require('../services/db');
const { v4: uuidv4 } = require('uuid');
const logger = require('../utils/logger');

// POST /contact-messages - Public ingestion
router.post('/', async (req, res) => {
    try {
        const { name, email, phone, message } = req.body || {};

        if (!name || !email || !message) {
            return res.status(400).json({ error: 'Name, Email and Message are required' });
        }

        // Basic email regex validation
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ error: 'A valid email address is required' });
        }

        const id = `contact_${uuidv4().replace(/-/g, '').slice(0, 10)}`;
        await saveContactMessage({
            id,
            name,
            email,
            phone: phone || null,
            message,
            status: 'unread',
            source: 'contact_form'
        });

        res.status(201).json({ success: true, message: 'Message sent successfully', message_id: id });
    } catch (err) {
        logger.error('POST /contact-messages failed', { message: err.message, stack: err.stack });
        res.status(500).json({ error: err.message });
    }
});

// GET /contact-messages - Admin list
router.get('/', async (req, res) => {
    try {
        const { status, q, limit } = req.query;
        const messages = await getContactMessages({
            status,
            search: q,
            limit: parseInt(limit) || 100
        });
        res.json({ success: true, count: messages.length, data: messages });
    } catch (err) {
        logger.error('GET /contact-messages failed', { message: err.message, stack: err.stack });
        res.status(500).json({ error: err.message });
    }
});

// GET /contact-messages/:id - Admin single view
router.get('/:id', async (req, res) => {
    try {
        const message = await getContactMessage(req.params.id);
        if (!message) {
            return res.status(404).json({ error: 'Message not found' });
        }
        res.json({ success: true, data: message });
    } catch (err) {
        logger.error('GET /contact-messages/:id failed', { message: err.message, stack: err.stack, id: req.params.id });
        res.status(500).json({ error: err.message });
    }
});

// PATCH /contact-messages/:id/status - Admin status update
router.patch('/:id/status', async (req, res) => {
    try {
        const { status } = req.body;
        if (!status || !['unread', 'read', 'archived'].includes(status)) {
            return res.status(400).json({ error: 'Valid status (unread, read, archived) is required' });
        }

        const message = await getContactMessage(req.params.id);
        if (!message) {
            return res.status(404).json({ error: 'Message not found' });
        }

        const updated = await updateContactMessageStatus(req.params.id, status);
        res.json({ success: true, id: req.params.id, status: updated.status });
    } catch (err) {
        logger.error('PATCH /contact-messages/:id/status failed', { message: err.message, stack: err.stack, id: req.params.id });
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
