/**
 * PROPABRIDGE — Main AI Agent Route (Propa)
 * Full multi-agent chat with session, lead capture, and action dispatch
 * Uses PostgreSQL for all data storage
 */

const router = require('express').Router();
const { v4: uuidv4 } = require('uuid');
const gemini = require('../services/gemini');
const { sendWhatsApp, templates } = require('../services/twilio');
const { createViewingEvent, getAvailableSlots } = require('../services/calendar');
const {
    createSession, getSession, updateSession, addMessageToSession,
    saveLead, updateLead, getProperties, getProperty, saveAppointment,
} = require('../services/db');

// ─── Property Search (PostgreSQL) ─────────────────────────────────────────────
async function searchProperties(filters) {
    try {
        return await getProperties(filters);
    } catch (err) {
        console.error('Property search failed:', err.message);
        return [];
    }
}

// ─── Lead Score Calculator ────────────────────────────────────────────────────
function calculateLeadScore(data) {
    let score = 0;
    if (data.phone) score += 30;
    if (data.email) score += 10;
    if (data.name) score += 10;
    if (data.budget) score += 20;
    if (data.location_preference) score += 10;
    if (data.bedrooms) score += 5;
    if (data.intent && data.intent !== 'unknown') score += 5;
    if (data.urgency === 'hot') score += 10;
    if (data.viewing_requested) score += 15;
    return Math.min(score, 100);
}

function getTomorrowDate() {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    return d.toISOString().split('T')[0];
}

// ─── Action Dispatcher ────────────────────────────────────────────────────────
async function dispatchActions({ actions, dataExtracted, session, sessionId, propertiesToShow }) {
    const results = {};
    let propertiesFound = [];

    for (const action of actions) {
        try {
            switch (action) {

                case 'SEARCH_PROPERTIES': {
                    const filters = {
                        transaction_type: dataExtracted.intent === 'buy' ? 'buy' : 'rent',
                        bedrooms: dataExtracted.bedrooms,
                        neighbourhood: dataExtracted.location_preference,
                        limit: 6,
                    };
                    propertiesFound = await searchProperties(filters);
                    results.propertiesFound = propertiesFound;
                    const existingShown = session.properties_shown || [];
                    await updateSession(sessionId, {
                        properties_shown: [...existingShown, ...propertiesFound.map(p => p.property_id)],
                    });
                    break;
                }

                case 'CAPTURE_LEAD': {
                    if (!dataExtracted.phone && !dataExtracted.email) break;

                    const existingLead = session.lead;
                    const leadData = {
                        id: existingLead?.id || `lead_${uuidv4().slice(0, 8)}`,
                        session_id: sessionId,
                        name: dataExtracted.name || existingLead?.name || null,
                        phone: dataExtracted.phone || existingLead?.phone || null,
                        email: dataExtracted.email || existingLead?.email || null,
                        budget: dataExtracted.budget || existingLead?.budget || null,
                        intent: dataExtracted.intent || existingLead?.intent || 'unknown',
                        location_preference: dataExtracted.location_preference || existingLead?.location_preference || null,
                        bedrooms: dataExtracted.bedrooms || existingLead?.bedrooms || null,
                        urgency: dataExtracted.urgency || 'warm',
                        status: existingLead?.status || 'new',
                        score: calculateLeadScore(dataExtracted),
                        property_interest: session.properties_shown || [],
                        whatsapp_sent: false,
                        source: 'chat',
                    };

                    await saveLead(leadData);
                    await updateSession(sessionId, { lead: leadData, stage: 'captured' });
                    results.leadCaptured = true;
                    results.leadId = leadData.id;

                    if (leadData.phone) {
                        try {
                            await sendWhatsApp(
                                leadData.phone,
                                templates.leadWelcome(leadData.name, leadData.location_preference, leadData.budget)
                            );
                            await updateLead(leadData.id, { whatsapp_sent: true });
                            results.whatsappSent = true;

                            if (leadData.score >= 70 && process.env.ADMIN_PHONE) {
                                await sendWhatsApp(process.env.ADMIN_PHONE, templates.hotLeadAlert(leadData));
                            }
                        } catch (e) {
                            console.error('WhatsApp send error (non-critical):', e.message);
                            results.whatsappError = e.message;
                        }
                    }
                    break;
                }

                case 'BOOK_VIEWING': {
                    if (!dataExtracted.phone) break;
                    const lead = session.lead;
                    const propertyId = propertiesToShow?.[0] || session.properties_shown?.[0];
                    if (!propertyId) break;

                    const property = await getProperty(propertyId).catch(() => null);
                    if (!property) break;

                    const date = dataExtracted.viewing_date || getTomorrowDate();
                    const time = dataExtracted.viewing_time || '10:00 AM';

                    // 1. Check Agent Availability
                    const slots = await getAvailableSlots(date).catch(() => []);
                    const isAvailable = slots.length === 0 || slots.find(s => s.time === time && s.available);
                    
                    if (!isAvailable) {
                        const availableTimes = slots.filter(s => s.available).map(s => s.time).slice(0, 3).join(', ');
                        results.error = `The requested time ${time} is already booked. Available slots: ${availableTimes}`;
                        results.suggestedSlots = availableTimes;
                        break;
                    }

                    let calendarEvent = null;
                    try {
                        calendarEvent = await createViewingEvent({
                            lead: { ...lead, ...dataExtracted },
                            property,
                            date,
                            time,
                        });
                    } catch (e) {
                        console.error('Calendar error (non-critical):', e.message);
                    }

                    const appt = await saveAppointment({
                        lead_id: lead?.id,
                        lead_name: dataExtracted.name || lead?.name || 'Unknown',
                        lead_phone: dataExtracted.phone || lead?.phone,
                        property_id: property.property_id,
                        property_title: property.title,
                        property_address: property.location,
                        date,
                        time,
                        agent_name: property.agent,
                        calendar_event_id: calendarEvent?.event_id || null,
                        calendar_link: calendarEvent?.event_link || null,
                    });

                    results.appointmentBooked = true;
                    results.appointmentId = appt.id;

                    const phone = dataExtracted.phone || lead?.phone;
                    if (phone) {
                        try {
                            await sendWhatsApp(
                                phone,
                                templates.viewingConfirmation(
                                    dataExtracted.name || lead?.name || 'there',
                                    property, appt.date, appt.time, property.agent
                                )
                            );
                            results.confirmationSent = true;
                        } catch (e) {
                            // Map "join" error to a helpful message
                            if (e.message.includes('join')) {
                                console.warn('Twilio Sandbox join required');
                                results.whatsappError = 'Sandbox Join Required';
                            } else {
                                console.error('Confirmation WhatsApp error:', e.message);
                                results.whatsappError = e.message;
                            }
                        }
                    }

                    await updateSession(sessionId, { stage: 'viewing_booked', appointment_id: appt.id });
                    break;
                }

            }
        } catch (err) {
            console.error(`Action ${action} failed:`, err.message);
            results[`${action}_error`] = err.message;
        }
    }

    return { results, propertiesFound };
}

// ─── Infer additional actions from response ───────────────────────────────────
async function inferActions(agentResponse, session, dataExtracted) {
    const actions = [...(agentResponse.actions || [])];

    if ((dataExtracted.location_preference || dataExtracted.bedrooms || dataExtracted.budget) &&
        !actions.includes('SEARCH_PROPERTIES')) {
        actions.push('SEARCH_PROPERTIES');
    }

    if ((dataExtracted.phone || dataExtracted.email) && !session.lead?.phone) {
        if (!actions.includes('CAPTURE_LEAD')) actions.push('CAPTURE_LEAD');
    }

    if (dataExtracted.viewing_requested && dataExtracted.phone && session.properties_shown?.length > 0) {
        if (!actions.includes('BOOK_VIEWING')) actions.push('BOOK_VIEWING');
    }

    return actions;
}

// ─────────────────────────────────────────────────────────────────────────────
// ROUTES
// ─────────────────────────────────────────────────────────────────────────────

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

        // 1. Get or create session
        const sessionId = session_id || `sess_${uuidv4().slice(0, 12)}`;
        let session = await getSession(sessionId).catch(() => null);
        if (!session) {
            session = await createSession(sessionId).catch(() => ({
                session_id: sessionId, history: [], lead: null, stage: 'greeting',
                message_count: 0, properties_shown: [],
            }));
        }

        // 2. Save user message
        await addMessageToSession(sessionId, 'user', message).catch(() => {
            session.history = [...(session.history || []), { role: 'user', text: message }];
        });

        // 3. Call Gemini agent
        const agentResponse = await gemini.chat({
            message,
            history: session.history || [],
            sessionId,
            sessionData: session,
        });

        // 4. Extract lead data from conversation
        const fullHistory = [
            ...(session.history || []),
            { role: 'user', text: message },
            { role: 'model', text: agentResponse.reply },
        ];
        const dataExtracted = await gemini.extractLeadData(fullHistory).catch(() => agentResponse.dataExtracted || {});

        // 5. Determine and dispatch actions
        const actions = await inferActions(agentResponse, session, dataExtracted);
        const { results: actionResults, propertiesFound } = await dispatchActions({
            actions, dataExtracted, session, sessionId,
            propertiesToShow: agentResponse.propertiesToShow,
        });

        // 6. Save assistant reply
        await addMessageToSession(sessionId, 'model', agentResponse.reply).catch(() => { });

        // 7. Update session stage
        await updateSession(sessionId, { stage: agentResponse.sessionStage || session.stage }).catch(() => { });

        // 8. Get updated session
        const updatedSession = await getSession(sessionId).catch(() => session);

        // 9. Respond
        res.json({
            session_id: sessionId,
            reply: agentResponse.reply,
            properties_found: propertiesFound.slice(0, 4).map(p => ({
                id: p.property_id,
                title: p.title,
                price: p.price,
                bedrooms: p.bedrooms,
                neighbourhood: p.neighbourhood,
                verified: p.verified,
                category: p.category,
                description: p.description,
            })),
            lead_captured: !!actionResults.leadCaptured,
            whatsapp_sent: !!actionResults.whatsappSent,
            viewing_booked: !!actionResults.appointmentBooked,
            appointment_id: actionResults.appointmentId || null,
            action_taken: actionResults.appointmentBooked ? 'viewing_booked'
                : actionResults.leadCaptured ? 'lead_captured'
                    : propertiesFound.length > 0 ? 'properties_shown'
                        : 'none',
            session: {
                session_id: sessionId,
                message_count: updatedSession?.message_count || 0,
                stage: updatedSession?.stage || agentResponse.sessionStage,
                lead: updatedSession?.lead || null,
                created_at: updatedSession?.created_at,
                last_active: updatedSession?.last_active,
            },
        });

    } catch (err) {
        console.error('[Agent Chat Error]', err);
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
 *     summary: Generate AI summary of a session for CRM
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

module.exports = router;
