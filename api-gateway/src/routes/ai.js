const express = require('express');
const router = express.Router();
const { pool } = require('../config/database');
const { v4: uuidv4 } = require('uuid');
const { processClientChat } = require('../services/aiHandler');

// Route: POST /ai/session
// Description: Initializes a new conversational session and tracks it under a client profile.
router.post('/session', async (req, res) => {
    let { phone, email } = req.body;

    // In a real-world scenario with WhatsApp, 'phone' is guaranteed from the webhook.
    // For web visitors, we might start entirely anonymously.
    if (!phone && !email) {
        phone = null;
        email = null;
    }

    try {
        let clientId = null;
        let clientName = null;

        // 1. Find or Create Client
        if (phone) {
            const clientResult = await pool.query('SELECT id, name FROM clients WHERE phone = $1', [phone]);
            if (clientResult.rows.length > 0) {
                clientId = clientResult.rows[0].id;
                clientName = clientResult.rows[0].name;
            }
        } else if (email) {
            const clientResult = await pool.query('SELECT id, name FROM clients WHERE email = $1', [email]);
            if (clientResult.rows.length > 0) {
                clientId = clientResult.rows[0].id;
                clientName = clientResult.rows[0].name;
            }
        }

        if (!clientId) {
            const newClient = await pool.query(
                'INSERT INTO clients (phone, email) VALUES ($1, $2) RETURNING id',
                [phone, email]
            );
            clientId = newClient.rows[0].id;
        }

        // 2. Create Chat Session
        const newSession = await pool.query(
            'INSERT INTO chat_sessions (client_id, platform) VALUES ($1, $2) RETURNING id',
            [clientId, req.body.platform || 'web']
        );

        res.json({
            success: true,
            session_id: newSession.rows[0].id,
            client_id: clientId,
            client_name: clientName,
            message: "Session initiated successfully. The AI agent is ready to help."
        });

    } catch (error) {
        console.error('Session Init Error:', error);
        res.status(500).json({ success: false, error: 'Failed to initialize session' });
    }
});

// Route: POST /ai/chat
// Description: Main interaction endpoint for the AI Real Estate Agent
router.post('/chat', async (req, res) => {
    const { session_id, message } = req.body;

    if (!session_id || !message) {
        return res.status(400).json({ success: false, message: 'session_id and message are required' });
    }

    try {
        // Validate session exists
        const sessionCheck = await pool.query('SELECT client_id FROM chat_sessions WHERE id = $1 AND status = $2', [session_id, 'active']);
        if (sessionCheck.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Invalid or expired session' });
        }

        const clientId = sessionCheck.rows[0].client_id;

        // Save incoming user message
        await pool.query(
            'INSERT INTO chat_history (session_id, sender, message) VALUES ($1, $2, $3)',
            [session_id, 'user', message]
        );

        // Update session last interaction
        await pool.query('UPDATE chat_sessions SET last_interaction = NOW() WHERE id = $1', [session_id]);

        // Process with AI Handler
        const aiResponse = await processClientChat(session_id, clientId, message);

        // Save AI response
        await pool.query(
            'INSERT INTO chat_history (session_id, sender, message) VALUES ($1, $2, $3)',
            [session_id, 'ai', aiResponse.message || ""]
        );

        res.json({
            success: true,
            reply: aiResponse.message || "",
            action_taken: aiResponse.action_taken || 'none',
            suggested_listings: aiResponse.suggested_listings || []
        });

    } catch (error) {
        console.error('AI Chat Error:', error);
        res.status(500).json({ success: false, error: 'AI encountered an error processing your request.' });
    }
});

module.exports = router;
