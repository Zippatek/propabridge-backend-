/**
 * PROPABRIDGE — Scheduler Route
 * Property viewing appointments via Google Calendar + WhatsApp + PostgreSQL
 */

const router = require('express').Router();
const { createViewingEvent, cancelViewingEvent, getAvailableSlots } = require('../services/calendar');
const { saveAppointment, getAppointmentById, getAppointments, updateAppointment, getProperty, checkAppointmentConflict, saveLead, resolveAgencyForProperty, resolveAppointmentLeadPhone } = require('../services/db');
const { sendWhatsApp, templates } = require('../services/twilio');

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
