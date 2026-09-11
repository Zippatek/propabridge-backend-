/**
 * PROPABRIDGE — Amazon Nova (Bedrock) text helpers.
 * Listing descriptions, search parse, CRM summaries. No Gemini.
 */

const { converse, parseJsonFromModel, bedrockConfigured, NOVA_LITE } = require('./bedrock');
const {
    MAIN_SYSTEM_PROMPT,
    LEAD_EXTRACTION_PROMPT,
    SEARCH_PARSE_PROMPT,
    SUMMARY_PROMPT,
    FOLLOWUP_PROMPT,
    PROPERTY_DESCRIPTION_PROMPT,
} = require('../prompts/propabridge');

if (!bedrockConfigured()) {
    console.warn('⚠️  AWS Bedrock is not configured — listing AI text features will be unavailable.');
}

function parseJSON(text) {
    return parseJsonFromModel(text);
}

async function chat({ message, history = [], sessionId, sessionData = {} }) {
    const systemPrompt = MAIN_SYSTEM_PROMPT
        .replace('{{CURRENT_DATE}}', new Date().toLocaleDateString('en-NG', {
            weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
        }))
        .replace('{{SESSION_ID}}', sessionId);

    const hist = (history || [])
        .slice(-12)
        .map((h) => `${h.role === 'model' ? 'Propa' : 'User'}: ${h.text || h.content || ''}`)
        .join('\n');
    const prompt = `${hist ? `Recent conversation:\n${hist}\n\n` : ''}User: ${message}`;
    const rawReply = await converse({
        prompt,
        system: systemPrompt,
        tier: 'text',
        temperature: 0.75,
        maxTokens: 2048,
    });
    const parsed = parseJSON(rawReply);
    if (parsed && parsed.reply) {
        return {
            reply: parsed.reply,
            actions: parsed.actions || [],
            dataExtracted: parsed.data_extracted || {},
            propertiesToShow: parsed.properties_to_show || [],
            sessionStage: parsed.session_stage || 'discovery',
            raw: rawReply,
        };
    }
    return {
        reply: rawReply,
        actions: [],
        dataExtracted: {},
        propertiesToShow: [],
        sessionStage: 'discovery',
        raw: rawReply,
    };
}

async function extractLeadData(conversation) {
    const conversationText = conversation
        .map(m => `${m.role === 'user' ? 'User' : 'Propa'}: ${m.text || m.content || ''}`)
        .join('\n');
    const prompt = LEAD_EXTRACTION_PROMPT.replace('{{CONVERSATION}}', conversationText);
    const rawText = await converse({ prompt, tier: 'text', temperature: 0.1, maxTokens: 1024 });
    return parseJSON(rawText) || {};
}

async function parseSearchQuery(query, context = '') {
    const prompt = SEARCH_PARSE_PROMPT
        .replace('{{QUERY}}', query)
        .replace('{{CONTEXT}}', context);
    const raw = await converse({ prompt, tier: 'text', temperature: 0.1, maxTokens: 512 });
    return parseJSON(raw) || {};
}

async function summarizeConversation(conversation) {
    const conversationText = conversation
        .map(m => `${m.role === 'user' ? 'User' : 'Propa'}: ${m.text || m.content || ''}`)
        .join('\n');
    const prompt = SUMMARY_PROMPT.replace('{{CONVERSATION}}', conversationText);
    return (await converse({ prompt, tier: 'text', temperature: 0.3, maxTokens: 1024 })).trim();
}

async function generateFollowUp({ name, intent, location, budget, propertiesShown, daysAgo, followupType }) {
    const prompt = FOLLOWUP_PROMPT
        .replace('{{NAME}}', name || 'there')
        .replace('{{INTENT}}', intent || 'rent')
        .replace('{{LOCATION}}', location || 'Abuja')
        .replace('{{BUDGET}}', budget || 'not specified')
        .replace('{{PROPERTIES_SHOWN}}', propertiesShown || 'none yet')
        .replace('{{DAYS_AGO}}', daysAgo || '1')
        .replace('{{FOLLOWUP_TYPE}}', followupType || '24h_after_inquiry');
    return (await converse({ prompt, tier: 'text', temperature: 0.8, maxTokens: 512 })).trim();
}

async function generateListingDescription({ propertyData, locationIntelligence }) {
    let poiText = 'No location data provided.';
    if (locationIntelligence) {
        poiText = '';
        const { schools, hospitals, malls } = locationIntelligence;
        if (schools && schools.length > 0) {
            poiText += `Schools:\n${schools.map(s => `- ${s.name} (${s.distanceKm}km away)`).join('\n')}\n\n`;
        }
        if (hospitals && hospitals.length > 0) {
            poiText += `Hospitals:\n${hospitals.map(h => `- ${h.name} (${h.distanceKm}km away)`).join('\n')}\n\n`;
        }
        if (malls && malls.length > 0) {
            poiText += `Malls & Shopping:\n${malls.map(m => `- ${m.name} (${m.distanceKm}km away)`).join('\n')}\n\n`;
        }
    }
    const prompt = PROPERTY_DESCRIPTION_PROMPT
        .replace('{{PROPERTY_DATA}}', JSON.stringify(propertyData, null, 2))
        .replace('{{LOCATION_INTELLIGENCE}}', poiText);
    return (await converse({ prompt, tier: 'text', temperature: 0.8, maxTokens: 1024 })).trim();
}

function isModelUnavailableError(err) {
    const msg = String(err?.message || '');
    return err?.status === 404 ||
        /not found|not supported|AccessDenied|UnrecognizedClient/i.test(msg);
}

module.exports = {
    chat, extractLeadData, parseSearchQuery, summarizeConversation,
    generateFollowUp, generateListingDescription,
    isModelUnavailableError,
    ACTIVE_MODEL: NOVA_LITE,
};
