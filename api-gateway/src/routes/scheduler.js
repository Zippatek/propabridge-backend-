/**
 * PROPABRIDGE — Scheduler Route
 * Property viewing appointments via Google Calendar + WhatsApp + PostgreSQL
 */

const router = require('express').Router();
const { createViewingEvent, cancelViewingEvent, getAvailableSlots } = require('../services/calendar');
const { saveAppointment, getAppointments, updateAppointment, getProperty, checkAppointmentConflict } = require('../services/db');
const { sendWhatsApp, templates } = require('../services/twilio');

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

        const property = await getProperty(property_id);
        if (!property) return res.status(404).json({ error: 'Property not found' });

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
        try {
            calendarEvent = await createViewingEvent({
                lead: { name: lead_name, phone: lead_phone, email: lead_email, session_id },
                property,
                date: apptDate,
                time: apptTime,
            });
        } catch (e) {
            console.warn('Calendar unavailable (non-critical):', e.message);
        }


        const appt = await saveAppointment({
            property_id: property.property_id || property.id,
            lead_name, lead_phone, lead_email: lead_email || null,
            property_title: property.title || 'Property Viewing',
            property_address: property.location || property.address || 'Address on file',
            date, time: time || '10:00 AM',
            agent_name: property.agent || 'Propabridge Agent',
            session_id: session_id || null,
            calendar_event_id: calendarEvent?.event_id || null,
            calendar_link: calendarEvent?.event_link || null,
        });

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
            calendar_link: calendarEvent?.event_link || null,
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

/**
 * @swagger
 * /scheduler/appointments:
 *   get:
 *     tags: [Scheduler]
 *     summary: Get all scheduled appointments
 */
router.get('/appointments', async (req, res) => {
    try {
        const data = await getAppointments({
            leadId: req.query.lead_id,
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
router.post('/remind/:appointment_id', async (req, res) => {
    try {
        const { type } = req.body || {};
        const appts = await getAppointments();
        const appt = appts.find(a => String(a.id) === req.params.appointment_id);
        if (!appt) return res.status(404).json({ error: 'Appointment not found' });

        const message = type === '1h'
            ? templates.viewingReminder1h(appt.lead_name, appt.property_title, appt.time, appt.property_address)
            : templates.viewingReminder24h(appt.lead_name, { title: appt.property_title }, appt.time, appt.property_address);

        await sendWhatsApp(appt.lead_phone, message);
        res.json({ success: true, reminder_type: type, sent_to: appt.lead_phone });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * @swagger
 * /scheduler/appointments/{id}:
 *   patch:
 *     tags: [Scheduler]
 *     summary: Update appointment status
 */
router.patch('/appointments/:id', async (req, res) => {
    try {
        await updateAppointment(req.params.id, req.body);
        res.json({ success: true, id: req.params.id });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
