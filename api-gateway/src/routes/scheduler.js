/**
 * PROPABRIDGE — Scheduler Route
 * Property viewing appointments via Google Calendar + WhatsApp + PostgreSQL
 */

const router = require('express').Router();
const { createViewingEvent, cancelViewingEvent, getAvailableSlots } = require('../services/calendar');
const { saveAppointment, getAppointmentById, getAppointments, updateAppointment, getProperty, checkAppointmentConflict, saveLead, resolveAgencyForProperty, resolveAppointmentLeadPhone } = require('../services/db');
const { sendWhatsApp, templates } = require('../services/twilio');
const { pool } = require('../config/database');
const { sendEmail, hasEmailProvider } = require('../services/mail');

function maskPhone(phone) {
    const s = phone == null ? '' : String(phone).trim();
    if (!s) return '';
    const digits = s.replace(/\D/g, '');
    const last4 = digits.slice(-4) || '????';
    return `***${last4}`;
}

/**
 * @swagger
 * /scheduler/book:
 *   post:
 *     tags: [Scheduler]
 *     summary: Book a property viewing appointment
 */
router.post('/book', async (req, res) => {
    try {
        const { property_id, lead_name, lead_phone, lead_email, date, time, session_id } = req.body || {};

        if (!property_id || !lead_name || !lead_phone || !date) {
            return res.status(400).json({ error: 'property_id, lead_name, lead_phone, and date are required' });
        }

        // Try to resolve property from DB; if not found (e.g. external/mock listing),
        // fall back to the data supplied in the request body so the booking still succeeds.
        let property = null;
        try { property = await getProperty(property_id); } catch { /* non-critical */ }

        // Build a lightweight property object from request body when DB lookup misses
        if (!property) {
            property = {
                property_id: property_id,
                id: property_id,
                title: req.body.property_title || 'Property Viewing',
                location: req.body.property_address || req.body.location || null,
                address: req.body.property_address || req.body.location || null,
                agent: req.body.agent_name || 'Propabridge Agent',
            };
        }

        const apptDate = date;
        const apptTime = time || '10:00 AM';

        // 1. DB-level conflict detection (double-booking prevention)
        const conflict = await checkAppointmentConflict(property.property_id || property_id, apptDate, apptTime).catch(() => null);
        if (conflict) {
            return res.status(409).json({
                error: `This time slot is already booked.`,
                conflict: {
                    date: conflict.date,
                    time: conflict.time,
                    booked_by: conflict.lead_name,
                    status: conflict.status,
                },
            });
        }

        // 2. Check Google Calendar availability
        const slots = await getAvailableSlots(apptDate).catch(() => []);
        const isAvailable = slots.length === 0 || slots.find(s => s.time === apptTime && s.available);
        
        if (!isAvailable) {
            const availableTimes = slots.filter(s => s.available).map(s => s.time).slice(0, 3).join(', ');
            return res.status(400).json({ 
                error: `The requested time ${apptTime} is already booked.`,
                suggested_slots: availableTimes 
            });
        }

        let calendarEvent = null;
        let calendarError = null;
        try {
            calendarEvent = await createViewingEvent({
                lead: { name: lead_name, phone: lead_phone, email: lead_email, session_id },
                property,
                date: apptDate,
                time: apptTime,
            });
            if (calendarEvent?.mock || (calendarEvent?.event_id && String(calendarEvent.event_id).startsWith('mock_'))) {
                calendarError = calendarEvent.warning || 'Calendar returned a mock event id (dev-only)';
                if (process.env.NODE_ENV === 'production' || process.env.K_SERVICE) {
                    throw new Error(calendarError);
                }
            } else if (calendarEvent?.skipped || !calendarEvent?.event_id) {
                calendarError = calendarEvent?.warning || 'Google Calendar event was not created';
                if (process.env.NODE_ENV === 'production' || process.env.K_SERVICE) {
                    console.error('[scheduler/book] Calendar fail-loud:', calendarError);
                    return res.status(503).json({
                        error: calendarError,
                        calendar_configured: false,
                    });
                }
            }
        } catch (e) {
            calendarError = e.message;
            if (process.env.NODE_ENV === 'production' || process.env.K_SERVICE) {
                console.error('[scheduler/book] Calendar unavailable:', e.message);
                return res.status(503).json({
                    error: `Google Calendar booking failed: ${e.message}`,
                    calendar_configured: false,
                });
            }
            console.warn('Calendar unavailable (non-critical in non-prod):', e.message);
        }


        const propId = property.property_id || property.id;
        const appt = await saveAppointment({
            property_id: propId,
            lead_name, lead_phone, lead_email: lead_email || null,
            property_title: property.title || 'Property Viewing',
            property_address: property.location || property.address || 'Address on file',
            date, time: time || '10:00 AM',
            agent_name: property.agent || 'Propabridge Agent',
            session_id: session_id || null,
            calendar_event_id: calendarEvent?.event_id || null,
            calendar_link: calendarEvent?.event_link || null,
        });

        // Also create a lead record so it shows on the agency's leads page
        try {
            const { v4: uuidv4 } = require('uuid');
            const agencyId = await resolveAgencyForProperty(propId);
            await saveLead({
                id: `lead_${uuidv4().slice(0, 8)}`,
                name: lead_name,
                phone: lead_phone,
                email: lead_email || null,
                status: 'new',
                source: 'scheduler',
                intent: 'viewing',
                property_id: propId,
                property_interest: propId ? [propId] : [],
                agency_id: agencyId,
                session_id: session_id || null,
            });
        } catch (leadErr) {
            // Non-critical — appointment is already saved
            console.warn('[scheduler/book] lead capture failed (non-fatal):', leadErr.message);
        }

        let whatsappSent = false;
        let whatsappError = null;
        try {
            await sendWhatsApp(lead_phone, templates.viewingConfirmation(lead_name, property, apptDate, apptTime, property.agent || 'Propabridge Agent'));
            whatsappSent = true;
        } catch (e) {
            if (e.message.includes('join')) {
                console.warn('Twilio Sandbox join required');
                whatsappError = 'WhatsApp Sandbox Join Required';
            } else {
                console.warn('WhatsApp confirmation failed:', e.message);
                whatsappError = e.message;
            }
        }

        res.json({
            success: true,
            appointment: appt,
            calendar_event_id: calendarEvent?.event_id || null,
            calendar_link: calendarEvent?.event_link || null,
            calendar_warning: calendarError || calendarEvent?.warning || null,
            whatsapp_sent: whatsappSent,
            whatsapp_error: whatsappError,
        });

    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

function lagosDateString(d = new Date()) {
    return d.toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
}

function parsePortalTime(raw) {
    const s = String(raw || '10:00').trim() || '10:00';
    const ampm = s.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
    if (ampm) {
        let hh = parseInt(ampm[1], 10);
        const mi = parseInt(ampm[2], 10);
        const ap = ampm[3].toUpperCase();
        if (ap === 'PM' && hh < 12) hh += 12;
        if (ap === 'AM' && hh === 12) hh = 0;
        return `${String(hh).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
    }
    const hm = s.match(/^(\d{1,2}):(\d{2})$/);
    if (!hm) return '10:00';
    const hh = Math.min(23, parseInt(hm[1], 10));
    const mi = Math.min(59, parseInt(hm[2], 10));
    return `${String(hh).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
}

async function notifyPortalInspection({ appt, property, buyer, notes }) {
    if (!hasEmailProvider()) return { emailed: false };
    const concierge = String(
        process.env.CONCIERGE_EMAIL || process.env.TEAM_NOTIFY_EMAIL || 'hello@propabridge.com',
    ).trim();
    const when = `${appt.date || ''} ${appt.time || ''}`.trim();
    const title = property.title || appt.property_title || 'Listing';
    const addr = property.location || property.address || appt.property_address || '';
    const buyerLine = [buyer.name, buyer.email, buyer.phone].filter(Boolean).join(' · ');
    const opsBody = [
        `New inspection request`,
        ``,
        `Listing: ${title}`,
        addr ? `Address: ${addr}` : null,
        `When: ${when}`,
        `Buyer: ${buyerLine || 'Signed-in buyer'}`,
        notes ? `Note: ${notes}` : null,
        ``,
        `Open Inspections in the dashboard to confirm with the verified listing agent.`,
    ].filter((line) => line != null).join('\n');
    const buyerBody = [
        `We received your tour request.`,
        ``,
        `Listing: ${title}`,
        `When: ${when}`,
        ``,
        `Inspections are with the verified listing agent. You can follow it under Deals.`,
    ].join('\n');

    const opsRecipients = new Set();
    if (concierge.includes('@')) opsRecipients.add(concierge.toLowerCase());
    if (appt.agency_id) {
        try {
            const { rows } = await pool.query(
                `SELECT email FROM agencies WHERE id::text = $1 AND email IS NOT NULL AND TRIM(email) <> '' LIMIT 1`,
                [String(appt.agency_id)],
            );
            const agencyEmail = rows[0]?.email && String(rows[0].email).trim();
            if (agencyEmail && agencyEmail.includes('@')) opsRecipients.add(agencyEmail.toLowerCase());
        } catch (e) {
            console.warn('[scheduler/portal-book] agency email lookup failed:', e.message);
        }
    }

    const results = [];
    const sendOne = async (to, subject, text) => {
        try {
            await sendEmail({ to, subject, text });
            results.push({ to, ok: true });
        } catch (e) {
            console.warn('[scheduler/portal-book] email failed:', to, e.message);
            results.push({ to, ok: false, error: e.message });
        }
    };

    for (const to of opsRecipients) {
        await sendOne(to, `Inspection request — ${title}`, opsBody);
    }
    const buyerEmail = buyer.email && String(buyer.email).trim().toLowerCase();
    if (buyerEmail && buyerEmail.includes('@') && !opsRecipients.has(buyerEmail)) {
        await sendOne(buyerEmail, `Tour request received — ${title}`, buyerBody);
    }
    return { emailed: results.some((r) => r.ok), results };
}

/**
 * @swagger
 * /scheduler/slots:
 *   get:
 *     tags: [Scheduler]
 *     summary: Get available viewing slots for a date
 */
router.get('/slots', async (req, res) => {
    try {
        const { date } = req.query;
        if (!date) return res.status(400).json({ error: 'date is required (YYYY-MM-DD)' });
        const slots = await getAvailableSlots(date);
        res.json({ success: true, date, slots });
    } catch {
        res.json({
            success: true, date: req.query.date,
            slots: ['9:00 AM', '10:00 AM', '11:00 AM', '1:00 PM', '2:00 PM', '3:00 PM', '4:00 PM']
                .map(time => ({ time, available: true })),
        });
    }
});

const { adminRoute } = require('../middleware/route-contracts');
const { verifyTrustedProxy, verifyJWT } = require('../middleware/auth');

const verifySchedulerAccess = (req, res, next) => {
    // Allow admin token requests
    const adminToken = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';
    if (req.headers['x-admin-token'] === adminToken) {
        req.isAdmin = true;
        return next();
    }
    // Otherwise require standard trusted proxy and JWT verification
    verifyTrustedProxy(req, res, (err) => {
        if (err) return next(err);
        verifyJWT(req, res, (err2) => {
            if (err2) return next(err2);
            if (!req.user) {
                return res.status(401).json({ error: 'Unauthorized: Valid token or admin credentials required.' });
            }
            next();
        });
    });
};

/**
 * Authenticated portal booking — writes the same appointments row that
 * /agency/inspections and /admin/appointments already list. Phone is optional.
 * WhatsApp is not the primary path (email + in-dashboard notifications).
 */
router.post('/portal-book', verifySchedulerAccess, async (req, res) => {
    try {
        if (req.isAdmin && !req.user) {
            return res.status(401).json({ error: 'Sign in to arrange a tour.' });
        }
        const userId = req.user && req.user.id;
        if (!userId) {
            return res.status(401).json({ error: 'Sign in to arrange a tour.' });
        }

        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const propertyId = String(body.property_id || body.listing_id || '').trim();
        const date = String(body.date || '').trim();
        const time = parsePortalTime(body.time);
        const notes = String(body.notes || '').trim().slice(0, 400);

        if (!propertyId) {
            return res.status(400).json({ error: 'property_id is required' });
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            return res.status(400).json({ error: 'date is required (YYYY-MM-DD)' });
        }
        const today = lagosDateString();
        if (date < today) {
            return res.status(400).json({ error: 'Choose a date from today onward.' });
        }
        const max = new Date(`${today}T00:00:00`);
        max.setDate(max.getDate() + 90);
        if (date > max.toISOString().slice(0, 10)) {
            return res.status(400).json({ error: 'Choose a date within 90 days.' });
        }

        let property = null;
        try { property = await getProperty(propertyId); } catch { /* non-critical */ }
        if (!property) {
            property = {
                property_id: propertyId,
                id: propertyId,
                title: body.property_title || 'Property viewing',
                location: body.property_address || body.location || null,
                address: body.property_address || body.location || null,
                agent: 'Propabridge Agent',
            };
        }

        const conflict = await checkAppointmentConflict(property.property_id || propertyId, date, time).catch(() => null);
        if (conflict) {
            return res.status(409).json({
                error: 'That time is already booked. Pick another slot.',
                conflict: { date: conflict.date, time: conflict.time, status: conflict.status },
            });
        }

        let profile = { first_name: null, last_name: null, email: req.user.email || null, phone: null };
        try {
            const { rows } = await pool.query(
                `SELECT first_name, last_name, email, phone FROM users WHERE id::text = $1 LIMIT 1`,
                [String(userId)],
            );
            if (rows[0]) {
                profile = {
                    first_name: rows[0].first_name,
                    last_name: rows[0].last_name,
                    email: rows[0].email || req.user.email || null,
                    phone: rows[0].phone || null,
                };
            }
        } catch (e) {
            console.warn('[scheduler/portal-book] profile lookup failed:', e.message);
        }

        const leadName = [profile.first_name, profile.last_name].filter(Boolean).join(' ').trim()
            || (profile.email ? String(profile.email).split('@')[0] : '')
            || 'Buyer';
        const leadPhone = profile.phone ? String(profile.phone).trim() : '';
        const leadEmail = profile.email ? String(profile.email).trim() : '';
        const propId = property.property_id || propertyId;

        const appt = await saveAppointment({
            property_id: propId,
            listing_id: propId,
            lead_id: userId,
            lead_name: leadName,
            lead_phone: leadPhone,
            lead_email: leadEmail || null,
            property_title: property.title || body.property_title || 'Property viewing',
            property_address: property.location || property.address || body.property_address || null,
            date,
            time,
            notes: notes || null,
            agent_name: property.agent || 'Propabridge Agent',
            status: 'pending',
        });

        try {
            const { v4: uuidv4 } = require('uuid');
            const agencyId = appt.agency_id || await resolveAgencyForProperty(propId);
            await saveLead({
                id: `lead_${uuidv4().slice(0, 8)}`,
                name: leadName,
                phone: leadPhone || null,
                email: leadEmail || null,
                status: 'viewing_scheduled',
                source: 'portal',
                intent: 'viewing',
                property_id: propId,
                property_interest: propId ? [propId] : [],
                agency_id: agencyId,
            });
        } catch (leadErr) {
            console.warn('[scheduler/portal-book] lead capture failed (non-fatal):', leadErr.message);
        }

        let notify = { emailed: false };
        try {
            notify = await notifyPortalInspection({
                appt,
                property,
                buyer: { name: leadName, email: leadEmail, phone: leadPhone },
                notes,
            });
        } catch (e) {
            console.warn('[scheduler/portal-book] notify failed (non-fatal):', e.message);
        }

        res.status(201).json({
            success: true,
            appointment: appt,
            emailed: Boolean(notify.emailed),
        });
    } catch (err) {
        console.error('[scheduler/portal-book]', err);
        res.status(500).json({ error: err.message || 'Could not arrange this tour.' });
    }
});

/**
 * @swagger
 * /scheduler/appointments:
 *   get:
 *     tags: [Scheduler]
 *     summary: Get all scheduled appointments
 */
router.get('/appointments', verifySchedulerAccess, async (req, res) => {
    try {
        const leadId = req.isAdmin 
            ? (req.query.lead_id || req.query.user_id || null) 
            : req.user.id;

        // Admins may list all appointments (optionally scoped by lead_id/user_id);
        // a missing filter means "return everything". Non-admin callers are always
        // scoped to their own lead id, which is present once verifyJWT passes.
        if (!req.isAdmin && !leadId) {
            return res.status(400).json({ error: 'lead_id is required' });
        }
        const data = await getAppointments({
            leadId,
            status: req.query.status,
        });
        res.json({ success: true, count: data.length, data });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * @swagger
 * /scheduler/remind/{appointment_id}:
 *   post:
 *     tags: [Scheduler]
 *     summary: Send viewing reminder (24h or 1h)
 */
router.post('/remind/:appointment_id', adminRoute(async (req, res) => {
    try {
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
        const rawType = body.type;
        const type = rawType === '1h' ? '1h' : 'reminder';

        const appt = await getAppointmentById(req.params.appointment_id);
        if (!appt) {
            return res.status(404).json({ error: 'Appointment not found' });
        }

        const resolved = await resolveAppointmentLeadPhone(appt);
        const phone = resolved?.phone || null;
        if (!phone) {
            return res.status(400).json({ error: 'Appointment has no lead_phone; cannot send reminder' });
        }

        // Backfill denormalized phone when we resolved it from lead/session/contact.
        if (resolved.source !== 'appointment') {
            try {
                const patch = { lead_phone: phone };
                if ((!appt.lead_name || !String(appt.lead_name).trim()) && resolved.lead_name) {
                    patch.lead_name = resolved.lead_name;
                }
                if ((!appt.lead_email || !String(appt.lead_email).trim()) && resolved.lead_email) {
                    patch.lead_email = resolved.lead_email;
                }
                await updateAppointment(appt.id, patch);
                console.log(
                    `[scheduler/remind] backfilled lead_phone from ${resolved.source} for appt=${appt.id} phone=${maskPhone(phone)}`
                );
            } catch (e) {
                console.warn('[scheduler/remind] lead_phone backfill failed:', e.message);
            }
        }

        const safeName = appt.lead_name || resolved.lead_name || 'there';
        const propTitle = appt.property_title || 'Property';
        const addr = appt.property_address || '';
        const tm = appt.time || '';

        const message = type === '1h'
            ? templates.viewingReminder1h(safeName, propTitle, tm, addr)
            : templates.viewingReminder24h(safeName, { title: propTitle }, tm, addr);

        try {
            await sendWhatsApp(phone, message);
        } catch (err) {
            return res.status(502).json({ error: err.message || 'Failed to send WhatsApp reminder' });
        }

        try {
            await updateAppointment(appt.id, type === '1h'
                ? { reminder_1h_sent: true }
                : { reminder_sent: true });
        } catch (e) {
            console.warn('[scheduler/remind] reminder flag update failed:', e.message);
        }

        return res.json({
            success: true,
            reminder_type: type,
            sent_to: maskPhone(phone),
            phone_source: resolved.source,
        });
    } catch (err) {
        return res.status(500).json({ error: err.message || 'Unexpected error' });
    }
}));

/**
 * @swagger
 * /scheduler/appointments/{id}:
 *   patch:
 *     tags: [Scheduler]
 *     summary: Update appointment status
 */
router.patch('/appointments/:id', adminRoute(async (req, res) => {
    try {
        await updateAppointment(req.params.id, req.body);
        res.json({ success: true, id: req.params.id });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
}));

module.exports = router;
