/**
 * PROPABRIDGE — Agent Action Dispatcher
 * Handles all tool/action calls that the Gemini agent can trigger:
 *   - SEARCH_PROPERTIES
 *   - CAPTURE_LEAD
 *   - BOOK_VIEWING
 *
 * Extracted from routes/ai.js for independent testability and maintainability.
 */

const { v4: uuidv4 } = require('uuid');
const {
    getProperties,
    getProperty,
    saveLead,
    updateLead,
    saveAppointment,
    updateSession,
    checkAppointmentConflict,
    resolveAgencyForProperty,
} = require('../db');
const { sendWhatsApp, sendSMS, templates, opsAlertPhones, opsWhatsAppFrom, isRealE164Phone } = require('../twilio');
const { createViewingEvent, getAvailableSlots } = require('../calendar');
const { calculateLeadScore } = require('./scoring');

/**
 * Search properties using filters derived from the conversation.
 */
async function searchProperties(filters) {
    try {
        return await getProperties(filters);
    } catch (err) {
        console.error('[Agent] Property search failed:', err.message);
        return [];
    }
}

/**
 * Get tomorrow's date in YYYY-MM-DD format.
 */
function getTomorrowDate() {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    return d.toISOString().split('T')[0];
}

/**
 * Infer additional actions from the Gemini response and current session state.
 * This ensures actions like SEARCH_PROPERTIES are always triggered when enough
 * context is present, even if Gemini doesn't explicitly include them.
 */
function inferActions(agentActions = [], session = {}, dataExtracted = {}) {
    const actions = [...agentActions];

    // Auto-trigger search if location/budget/bedrooms are mentioned
    if (
        (dataExtracted.location_preference || dataExtracted.bedrooms || dataExtracted.budget) &&
        !actions.includes('SEARCH_PROPERTIES')
    ) {
        actions.push('SEARCH_PROPERTIES');
    }

    // Auto-capture lead if contact info appears and hasn't been captured yet
    if ((dataExtracted.phone || dataExtracted.email) && !session.lead?.phone) {
        if (!actions.includes('CAPTURE_LEAD')) actions.push('CAPTURE_LEAD');
    }

    // Auto-book viewing if requested and we have contact + a property
    if (
        dataExtracted.viewing_requested &&
        dataExtracted.phone &&
        session.properties_shown?.length > 0 &&
        !actions.includes('BOOK_VIEWING')
    ) {
        actions.push('BOOK_VIEWING');
    }

    return actions;
}

/**
 * Main action dispatcher — runs each action in sequence and collects results.
 *
 * @param {object} params
 * @param {string[]} params.actions
 * @param {object} params.dataExtracted
 * @param {object} params.session
 * @param {string} params.sessionId
 * @param {string[]} params.propertiesToShow
 * @returns {{ results: object, propertiesFound: object[] }}
 */
async function dispatchActions({ actions, dataExtracted, session, sessionId, propertiesToShow }) {
    const results = {};
    let propertiesFound = [];

    for (const action of actions) {
        try {
            switch (action) {

                // ─── SEARCH_PROPERTIES ────────────────────────────────────────
                case 'SEARCH_PROPERTIES': {
                    const filters = {
                        transaction_type: dataExtracted.intent === 'buy' ? 'buy' : 'rent',
                        bedrooms: dataExtracted.bedrooms,
                        neighbourhood: dataExtracted.location_preference,
                        limit: 6,
                        verifiedOnly: true,
                    };
                    propertiesFound = await searchProperties(filters);
                    results.propertiesFound = propertiesFound;

                    const existingShown = session.properties_shown || [];
                    await updateSession(sessionId, {
                        properties_shown: [...existingShown, ...propertiesFound.map(p => p.property_id)],
                    });
                    break;
                }

                // ─── CAPTURE_LEAD ─────────────────────────────────────────────
                case 'CAPTURE_LEAD': {
                    if (!dataExtracted.phone && !dataExtracted.email) {
                        console.warn('[Agent] CAPTURE_LEAD skipped: missing phone and email', dataExtracted);
                        break;
                    }

                    const existingLead = session.lead;
                    const propertiesShown = session.properties_shown || [];
                    // The most recently shown property is the strongest ownership signal.
                    const primaryPropertyId = propertiesShown[propertiesShown.length - 1] || null;
                    // Fail-open: keep any agency already on the lead, else resolve from property.
                    const agencyId = existingLead?.agency_id
                        || (primaryPropertyId ? await resolveAgencyForProperty(primaryPropertyId) : null);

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
                        property_interest: propertiesShown,
                        property_id: existingLead?.property_id || primaryPropertyId,
                        agency_id: agencyId,
                        whatsapp_sent: false,
                        source: 'chat',
                    };

                    await saveLead(leadData);
                    await updateSession(sessionId, { lead: leadData, stage: 'captured' });
                    results.leadCaptured = true;
                    results.leadId = leadData.id;

                    // Send WhatsApp welcome + hot lead alert if score is high
                    if (leadData.phone) {
                        try {
                            // Pick the right welcome template based on intent/property_type
                            const intent = (leadData.intent || leadData.property_type || '').toLowerCase();
                            let welcomeMsg;
                            if (['commercial', 'office', 'shop', 'warehouse', 'retail'].some(k => intent.includes(k))) {
                                welcomeMsg = templates.leadWelcomeCommercial(leadData.name, leadData.location_preference, leadData.budget);
                            } else if (['land', 'plot'].some(k => intent.includes(k))) {
                                welcomeMsg = templates.leadWelcomeLand(leadData.name, leadData.location_preference, leadData.budget);
                            } else if (['shortlet', 'short_let', 'rental', 'rent', 'for_rent'].some(k => intent.includes(k))) {
                                welcomeMsg = templates.leadWelcomeRental(leadData.name, leadData.location_preference, leadData.budget);
                            } else if (['off_plan', 'offplan', 'off-plan'].some(k => intent.includes(k))) {
                                welcomeMsg = templates.leadWelcomeOffPlan(leadData.name, leadData.location_preference, leadData.budget);
                            } else {
                                welcomeMsg = templates.leadWelcome(leadData.name, leadData.location_preference, leadData.budget);
                            }
                            await sendWhatsApp(leadData.phone, welcomeMsg);
                            await updateLead(leadData.id, { whatsapp_sent: true });
                            results.whatsappSent = true;

                            const alertPhones = opsAlertPhones();
                            const hotWorthy =
                                leadData.score >= 70 &&
                                isRealE164Phone(leadData.phone) &&
                                Boolean(leadData.location_preference || leadData.location) &&
                                Boolean(leadData.budget);
                            if (hotWorthy && alertPhones.length) {
                                // Prefer ops WhatsApp (separate From) — SMS only as fallback.
                                const opsFrom = opsWhatsAppFrom();
                                for (const adminPhone of alertPhones) {
                                    try {
                                        if (opsFrom) {
                                            await sendWhatsApp(adminPhone, templates.hotLeadAlert(leadData), {
                                                opsChannel: true,
                                            });
                                        } else {
                                            await sendSMS(adminPhone, templates.hotLeadAlert(leadData));
                                        }
                                    } catch (alertErr) {
                                        console.warn(
                                            '[Agent] Ops hot-lead WA failed, SMS fallback:',
                                            alertErr.message
                                        );
                                        try {
                                            await sendSMS(adminPhone, templates.hotLeadAlert(leadData));
                                        } catch (smsErr) {
                                            console.error('[Agent] Ops hot-lead SMS failed:', smsErr.message);
                                        }
                                    }
                                }
                            }
                        } catch (e) {
                            console.error('[Agent] WhatsApp send error (non-critical):', e.message);
                            results.whatsappError = e.message;
                        }
                    }
                    break;
                }

                // ─── BOOK_VIEWING ─────────────────────────────────────────────
                case 'BOOK_VIEWING': {
                    if (!dataExtracted.phone) {
                        console.warn('[Agent] BOOK_VIEWING skipped: missing phone', dataExtracted);
                        break;
                    }

                    const lead = session.lead;
                    const propertyId = propertiesToShow?.[0] || session.properties_shown?.[0];
                    if (!propertyId) {
                        console.warn('[Agent] BOOK_VIEWING skipped: no propertyId available');
                        break;
                    }

                    const property = await getProperty(propertyId).catch((err) => {
                        console.error('[Agent] BOOK_VIEWING getProperty failed:', err.message);
                        return null;
                    });
                    if (!property) {
                        console.warn('[Agent] BOOK_VIEWING skipped: property not found for id', propertyId);
                        break;
                    }

                    const date = dataExtracted.viewing_date || getTomorrowDate();
                    const time = dataExtracted.viewing_time || '10:00 AM';

                    // 1. Check DB-level conflict (double-booking prevention)
                    const conflict = await checkAppointmentConflict(property.property_id, date, time).catch(() => null);
                    if (conflict) {
                        results.error = `The slot ${time} on ${date} for this property is already booked.`;
                        results.conflictDetected = true;
                        break;
                    }

                    // 2. Check Google Calendar availability
                    const slots = await getAvailableSlots(date).catch(() => []);
                    const isAvailable = slots.length === 0 || slots.find(s => s.time === time && s.available);
                    if (!isAvailable) {
                        const availableTimes = slots.filter(s => s.available).map(s => s.time).slice(0, 3).join(', ');
                        results.error = `The requested time ${time} is not available. Try: ${availableTimes}`;
                        results.suggestedSlots = availableTimes;
                        break;
                    }

                    // 3. Create Calendar event (non-blocking)
                    let calendarEvent = null;
                    try {
                        calendarEvent = await createViewingEvent({
                            lead: { ...lead, ...dataExtracted },
                            property, date, time,
                        });
                    } catch (e) {
                        console.error('[Agent] Calendar error (non-critical):', e.message);
                    }

                    // 4. Save appointment to DB
                    const appt = await saveAppointment({
                        lead_id: lead?.id,
                        lead_name: dataExtracted.name || lead?.name || 'Unknown',
                        lead_phone: dataExtracted.phone || lead?.phone,
                        property_id: property.property_id,
                        property_title: property.title,
                        property_address: property.location,
                        date, time,
                        agent_name: property.agent,
                        calendar_event_id: calendarEvent?.event_id || null,
                        calendar_link: calendarEvent?.event_link || null,
                    });

                    results.appointmentBooked = true;
                    results.appointmentId = appt.id;

                    // 5. Send WhatsApp confirmation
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
                            if (e.message.includes('join')) {
                                console.warn('[Agent] Twilio Sandbox join required');
                                results.whatsappError = 'Sandbox Join Required';
                            } else {
                                console.error('[Agent] Confirmation WhatsApp error:', e.message);
                                results.whatsappError = e.message;
                            }
                        }
                    }

                    await updateSession(sessionId, {
                        stage: 'viewing_booked',
                        appointment_id: appt.id,
                    });
                    break;
                }

                default:
                    console.warn(`[Agent] Unknown action requested: ${action}`);
            }
        } catch (err) {
            console.error(`[Agent] Action ${action} failed:`, err.message);
            results[`${action}_error`] = err.message;
        }
    }

    return { results, propertiesFound };
}

module.exports = { dispatchActions, inferActions };
