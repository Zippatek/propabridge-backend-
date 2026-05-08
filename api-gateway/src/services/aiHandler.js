const { OpenAI } = require('openai');
const { pool } = require('../config/database');
const { emitFraudAlert } = require('../utils/socket'); // Re-using emit structure for Admin alerts

let openaiInstance = null;
const getOpenAI = () => {
    if (!openaiInstance) {
        openaiInstance = new OpenAI({
            apiKey: process.env.OPENAI_API_KEY,
        });
    }
    return openaiInstance;
};

// A system prompt setting the persona for the real estate agent
const SYSTEM_PROMPT = `
You are a helpful, professional Real Estate Agent for PropaBridge.
Your goal is to help clients find properties and schedule viewings.
You must always gather the following before scheduling a meeting: Name, Email, Phone Number.
When a user asks for properties (e.g., "I want an apartment in Gombe"), you should clarify their budget, preferred number of bedrooms, and location if not already specified.

If you have all their contact details and property preferences, and they want to view a property, say exactly this phrase: "[SYSTEM_ACTION: SCHEDULE_MEETING]".
If they want to talk to a human admin right now, say exactly this phrase: "[SYSTEM_ACTION: ADMIN_HANDOFF]".

Keep responses friendly and relatively concise.
`;

const processClientChat = async (sessionId, clientId, userMessage) => {
    try {
        // 1. Fetch previous chat history for context
        const historyResult = await pool.query(
            'SELECT sender, message FROM chat_history WHERE session_id = $1 ORDER BY timestamp ASC LIMIT 20',
            [sessionId]
        );

        const messages = [
            { role: 'system', content: SYSTEM_PROMPT }
        ];

        // Map database history to OpenAI format
        historyResult.rows.forEach(row => {
            messages.push({
                role: row.sender === 'ai' ? 'assistant' : 'user',
                content: row.message
            });
        });

        // Add the current message
        messages.push({ role: 'user', content: userMessage });

        // 2. Call OpenAI API
        let aiMessage = '';
        if (!process.env.OPENAI_API_KEY || process.env.OPENAI_API_KEY?.includes('mock')) {
            aiMessage = "I can certainly help you with finding an apartment around N2,000,000 in Gombe. Are there any specific amenities you are looking for?";
        } else {
            const openai = getOpenAI();
            const completion = await openai.chat.completions.create({
                model: 'gpt-4o-mini', // Use gpt-4o-mini as the fallback standard
                messages: messages,
                temperature: 0.7,
            });
            aiMessage = completion.choices[0].message.content || "I didn't quite catch that. Could you repeat?";
        }

        if (!aiMessage) aiMessage = "Sorry, I am having trouble thinking.";

        let actionTaken = 'chat';
        let suggestedListings = [];

        // 3. Process Special System Actions defined in the prompt
        if (aiMessage.includes('[SYSTEM_ACTION: SCHEDULE_MEETING]')) {
            aiMessage = aiMessage.replace('[SYSTEM_ACTION: SCHEDULE_MEETING]', '').trim();
            if (!aiMessage) aiMessage = "I'm checking with our team to schedule that for you. Please hold on a moment.";
            actionTaken = 'scheduling_requested';

            // Notify Admin via WebSocket
            emitFraudAlert({
                type: 'schedule_request',
                sessionId: sessionId,
                clientId: clientId,
                message: "A client has requested a meeting."
            });

            // Insert pending request record
            await pool.query(
                'INSERT INTO meeting_requests (session_id, requested_slot) VALUES ($1, NOW() + INTERVAL \'1 day\')',
                [sessionId] // Simple mock: scheduling for tomorrow
            );
        } else if (aiMessage.includes('[SYSTEM_ACTION: ADMIN_HANDOFF]')) {
            aiMessage = aiMessage.replace('[SYSTEM_ACTION: ADMIN_HANDOFF]', '').trim();
            if (!aiMessage) aiMessage = "I am transferring you to a human agent right now.";
            actionTaken = 'admin_handoff';

            // Notify Admin via WebSocket
            emitFraudAlert({
                type: 'admin_handoff',
                sessionId: sessionId,
                clientId: clientId,
                message: "A client requested human interaction."
            });
        } else {
            // 4. Basic Data Extraction Heuristics (Extracting Emails/Phones)
            // In a robust app, we'd use OpenAI Function Calling, but simple regex works for illustration
            const safeUM = userMessage ? String(userMessage) : "";
            const emailMatch = safeUM.match(/([a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+\.[a-zA-Z0-9_-]+)/);
            const phoneMatch = safeUM.match(/(\+?\d{10,14})/);

            let updates = [];
            let values = [];
            let paramIndex = 1;

            if (emailMatch) {
                updates.push(`email = $${paramIndex++}`);
                values.push(emailMatch[1]);
            }
            if (phoneMatch) {
                updates.push(`phone = $${paramIndex++}`);
                values.push(phoneMatch[1]);
            }

            if (updates.length > 0) {
                values.push(clientId);
                await pool.query(
                    `UPDATE clients SET ${updates.join(', ')} WHERE id = $${paramIndex}`,
                    values
                );
            }

            // 5. Basic Listing Suggestion Heuristics
            // If AI asks/talks about budget/location, let's grab some random listings from DB to suggest
            // (Again, Function Calling would be cleaner, but this simulates the concept)
            const safeUserMessage = userMessage ? String(userMessage).toLowerCase() : "";
            if (String(aiMessage).toLowerCase().includes('budget') || safeUserMessage.includes('million') || safeUserMessage.includes('2m')) {
                const listingsResult = await pool.query('SELECT title, price, address as location FROM properties LIMIT 2');
                suggestedListings = listingsResult.rows;

                if (suggestedListings.length > 0) {
                    aiMessage += "\n\nBased on what we've discussed, here are a few properties that might interest you:\n";
                    suggestedListings.forEach(l => {
                        aiMessage += `- ${l.title} in ${l.location} for N${l.price}\n`;
                    });
                }
            }
        }

        return {
            message: aiMessage,
            action_taken: actionTaken,
            suggested_listings: suggestedListings
        };

    } catch (error) {
        console.error("OpenAI processing error:", error);
        throw error;
    }
};

module.exports = {
    processClientChat
};
