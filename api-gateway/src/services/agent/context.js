/**
 * PROPABRIDGE — Agent Context Builder
 * Assembles the conversation context passed to Gemini on each chat turn.
 *
 * Key responsibility: if a session has a stored summary (from a previous
 * auto-summarization), inject it as a compact prefix instead of sending
 * the full raw history. This keeps token usage predictable and prevents
 * context-window overflow on long sessions.
 */

const HISTORY_WINDOW = 20; // Max raw turns to send to Gemini when no summary exists

/**
 * Builds the Gemini-compatible history array from a session.
 *
 * Strategy:
 * 1. If session has a `session_summary` → inject it as a single synthetic
 *    "model" turn at the start, followed only by the most recent raw turns.
 * 2. If no summary exists → send the last HISTORY_WINDOW raw turns verbatim.
 *
 * @param {object} session - Full session object from the DB
 * @returns {{ chatHistory: object[], hasSummary: boolean }}
 */
function buildChatHistory(session) {
    const rawHistory = session.history || [];
    const hasSummary = !!session.session_summary;

    if (hasSummary) {
        // Prefix with a compact summary turn, then only send last 10 raw turns
        // so Gemini has both historical context and recent conversation flow.
        const recentTurns = rawHistory.slice(-10).map(h => ({
            role: h.role === 'model' ? 'model' : 'user',
            parts: [{ text: h.text || h.content || '' }],
        }));

        const summaryTurn = {
            role: 'model',
            parts: [{
                text: `[Previous conversation summary]: ${session.session_summary}\n\n[Continuing conversation below]`,
            }],
        };

        return {
            chatHistory: [summaryTurn, ...recentTurns],
            hasSummary: true,
        };
    }

    // No summary — send the last HISTORY_WINDOW turns raw
    const chatHistory = rawHistory.slice(-HISTORY_WINDOW).map(h => ({
        role: h.role === 'model' ? 'model' : 'user',
        parts: [{ text: h.text || h.content || '' }],
    }));

    return { chatHistory, hasSummary: false };
}

/**
 * Determines if this session turn should trigger an auto-summarization.
 * Triggers at every SUMMARY_INTERVAL turns (default: every 20 messages).
 *
 * @param {number} messageCount - Current session message count (after this turn)
 * @param {number} interval - How often to summarize (default 20)
 * @returns {boolean}
 */
function shouldSummarize(messageCount, interval = 20) {
    return messageCount > 0 && messageCount % interval === 0;
}

module.exports = { buildChatHistory, shouldSummarize, HISTORY_WINDOW };
