/**
 * PROPABRIDGE — Agent Orchestrator
 * The single public entry point for all AI chat interactions.
 *
 * This module owns the full turn lifecycle:
 *   1. Fetch or create session
 *   2. Save user message
 *   3. Build context (with summary injection if available)
 *   4. Call Gemini
 *   5. Extract lead data
 *   6. Infer + dispatch actions (search, capture, book)
 *   7. Save assistant reply
 *   8. Auto-summarize if message_count hits interval
 *   9. Return structured response to the HTTP route
 *
 * routes/ai.js is reduced to a thin HTTP adapter that calls processChat().
 */

const { v4: uuidv4 } = require('uuid');
const gemini = require('../gemini');
const {
    createSession,
    getSession,
    updateSession,
    addMessageToSession,
    updateSessionSummary,
} = require('../db');
const { buildChatHistory, shouldSummarize } = require('./context');
const { dispatchActions, inferActions } = require('./actions');

// Auto-summarize every N messages. Override via env for flexibility.
const SUMMARY_INTERVAL = parseInt(process.env.SESSION_SUMMARY_INTERVAL, 10) || 20;
// TTL used to reset expires_at on every active message — matches pruneExpiredSessions()
const SESSION_TTL_HOURS = parseInt(process.env.SESSION_TTL_HOURS, 10) || 72;

/**
 * Main orchestration function — processes one chat turn end-to-end.
 *
 * @param {string} message - The user's incoming message text
 * @param {string|null} sessionId - Existing session ID (null = start new session)
 * @returns {object} - Structured response payload for the HTTP route to return
 */
async function processChat(message, sessionId = null) {
    // ── 1. Get or create session ──────────────────────────────────────────────
    const sid = sessionId || `sess_${uuidv4().slice(0, 12)}`;
    let session = await getSession(sid).catch(() => null);

    if (!session) {
        session = await createSession(sid).catch(() => ({
            session_id: sid,
            history: [],
            lead: null,
            stage: 'greeting',
            message_count: 0,
            properties_shown: [],
            session_summary: null,
        }));
    }

    // ── 2. Save user message (resets expires_at to NOW() + TTL) ─────────────────
    await addMessageToSession(sid, 'user', message, SESSION_TTL_HOURS).catch(() => {
        // Fallback: track in-memory if DB write fails (non-critical)
        session.history = [...(session.history || []), { role: 'user', text: message }];
    });

    // ── 3. Build Gemini context (summary-aware) ───────────────────────────────
    const { chatHistory } = buildChatHistory(session);

    // ── 4. Call Gemini agent ──────────────────────────────────────────────────
    const agentResponse = await gemini.chat({
        message,
        history: chatHistory.map(h => ({
            role: h.role,
            text: h.parts?.[0]?.text || '',
        })),
        sessionId: sid,
        sessionData: session,
    });

    // ── 5. Extract lead data from conversation ────────────────────────────────
    const fullHistory = [
        ...(session.history || []),
        { role: 'user', text: message },
        { role: 'model', text: agentResponse.reply },
    ];
    const dataExtracted = await gemini.extractLeadData(fullHistory).catch(
        (err) => {
            console.error('[Agent] extractLeadData failed:', err.message);
            return agentResponse.dataExtracted || {};
        }
    );

    // ── 6. Infer + dispatch actions ───────────────────────────────────────────
    const actions = inferActions(agentResponse.actions, session, dataExtracted);
    const { results: actionResults, propertiesFound } = await dispatchActions({
        actions,
        dataExtracted,
        session,
        sessionId: sid,
        propertiesToShow: agentResponse.propertiesToShow,
    });

    // ── 7. Save assistant reply ───────────────────────────────────────────────
    await addMessageToSession(sid, 'model', agentResponse.reply).catch((err) => {
        console.error(`[Agent] Failed to save assistant reply for session ${sid}:`, err.message);
    });

    // ── 8. Update session stage ───────────────────────────────────────────────
    await updateSession(sid, {
        stage: agentResponse.sessionStage || session.stage,
    }).catch((err) => {
        console.error(`[Agent] Failed to update session stage for session ${sid}:`, err.message);
    });

    // ── 9. Auto-summarize if the message count hits the interval ──────────────
    const updatedSession = await getSession(sid).catch(() => session);
    const currentCount = updatedSession?.message_count || 0;

    if (shouldSummarize(currentCount, SUMMARY_INTERVAL)) {
        // Fire-and-forget — don't block the response for summarization
        (async () => {
            try {
                console.log(`[Agent] Summarizing session ${sid} at turn ${currentCount}`);
                const rawHistory = updatedSession?.history || fullHistory;
                const summary = await gemini.summarizeConversation(rawHistory);
                await updateSessionSummary(sid, summary);
                console.log(`[Agent] Session ${sid} summarized successfully.`);
            } catch (e) {
                console.error(`[Agent] Summarization failed for session ${sid}:`, e.message);
            }
        })();
    }

    // ── 10. Return structured payload ─────────────────────────────────────────
    return {
        session_id: sid,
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
            // Measured pin facts only — Propa must cite these, never invent minutes.
            location_intel: p.location_intel || null,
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
            session_id: sid,
            message_count: updatedSession?.message_count || 0,
            stage: updatedSession?.stage || agentResponse.sessionStage,
            lead: updatedSession?.lead || null,
            has_summary: !!updatedSession?.session_summary,
            created_at: updatedSession?.created_at,
            last_active: updatedSession?.last_active,
        },
    };
}

module.exports = { processChat };
