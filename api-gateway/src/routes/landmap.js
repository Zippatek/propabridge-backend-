/**
 * Propabridge LandMap — plots, reservations, and Paystack payments.
 *
 * Auth model
 * ──────────
 *   • Public reads (the buyer-facing plot map) need no auth:
 *       GET /landmap/listings/:id/plots
 *   • Everything that mutates state is called server-to-server by the dashboard
 *     proxy (/api/landmap/* and /api/admin/*), which authenticates the NextAuth
 *     session and forwards the shared admin token. Those handlers use
 *     requireAdmin and read the acting buyer's identity from the request body.
 *   • The Paystack webhook is the single source of truth for money. It is
 *     verified by HMAC-SHA512 signature, never by the admin token, and is
 *     idempotent on paystack_reference.
 */

const express = require('express');
const crypto = require('crypto');
const https = require('https');
const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/database');

const router = express.Router();
const { verifyTrustedProxy } = require('../middleware/auth');

router.use((req, res, next) => {
    const isPublicGet = (req.method === 'GET' || req.method === 'HEAD') && (
        /^\/listings\/[^/]+\/plots\/?$/.test(req.path) ||
        /^\/plots\/[^/]+\/?$/.test(req.path)
    );
    const isWebhook = req.method === 'POST' && req.path === '/webhooks/paystack';

    if (isPublicGet || isWebhook) {
        return next();
    }
    verifyTrustedProxy(req, res, next);
});

const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';
const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY || '';
const HOLD_MINUTES = parseInt(process.env.PLOT_HOLD_MINUTES || '15', 10);

function requirePaystackForPayments() {
    if (PAYSTACK_SECRET && !PAYSTACK_SECRET.includes('mock')) return null;
    if (process.env.NODE_ENV === 'production') {
        return 'PAYSTACK_SECRET_KEY is not configured — cannot initialize plot payment. Add the live Paystack secret to propabridge-api-gateway.';
    }
    return null;
}

const requireAdmin = (req, res, next) => {
    if (req.headers['x-admin-token'] !== ADMIN_TOKEN) {
        return res.status(401).json({ error: 'Unauthorized — admin token required' });
    }
    next();
};

const { verifyJWT } = require('../middleware/auth');

const checkReservationOwnership = async (req, res, next) => {
    const reservationId = req.params.id || req.body.reservation_id;
    if (!reservationId) return res.status(400).json({ error: 'Reservation ID required' });
    
    try {
        const result = await pool.query('SELECT user_id FROM plot_reservations WHERE id = $1', [reservationId]);
        if (result.rows.length === 0) return res.status(404).json({ error: 'Reservation not found' });
        
        if (!req.user || result.rows[0].user_id !== req.user.id) {
            return res.status(403).json({ error: 'Forbidden: You do not own this reservation' });
        }
        next();
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

const verifyReservationAccess = (req, res, next) => {
    if (req.headers.authorization) {
        verifyJWT(req, res, (err) => {
            if (err) return next(err);
            checkReservationOwnership(req, res, next);
        });
    } else {
        requireAdmin(req, res, next);
    }
};

// ── helpers ───────────────────────────────────────────────────────────────────

/** Shape a plot row for the API. Never leaks holder identity to public reads. */
function publicPlot(r) {
    return {
        id: r.id,
        listing_id: r.listing_id,
        plot_number: r.plot_number,
        label: r.label,
        geojson: r.geojson ? safeJson(r.geojson) : null,
        centroid: r.centroid_lat != null ? { lat: Number(r.centroid_lat), lng: Number(r.centroid_lng) } : null,
        area_sqm: r.area_sqm != null ? Number(r.area_sqm) : null,
        price: r.price != null ? Number(r.price) : null,
        dimensions_text: r.dimensions_text,
        is_corner: r.is_corner,
        premium: r.premium,
        status: r.status,
        sort_order: r.sort_order,
    };
}

function safeJson(s) {
    try { return JSON.parse(s); } catch { return null; }
}

/** Centroid + area straight from PostGIS for a GeoJSON polygon. */
async function geomMetrics(client, geojson) {
    const { rows } = await client.query(
        `SELECT
            ST_Y(ST_Centroid(g.geom::geometry)) AS lat,
            ST_X(ST_Centroid(g.geom::geometry)) AS lng,
            ST_Area(g.geom)                      AS area
         FROM (SELECT ST_GeomFromGeoJSON($1)::geography AS geom) g`,
        [JSON.stringify(geojson)]
    );
    return rows[0] || {};
}

/** Paystack REST call over https without extra deps. */
function paystack(path, method, payload) {
    return new Promise((resolve, reject) => {
        const data = payload ? JSON.stringify(payload) : null;
        const req = https.request(
            {
                hostname: 'api.paystack.co',
                path,
                method,
                headers: {
                    Authorization: `Bearer ${PAYSTACK_SECRET}`,
                    'Content-Type': 'application/json',
                    ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
                },
            },
            (resp) => {
                let body = '';
                resp.on('data', (c) => (body += c));
                resp.on('end', () => {
                    try { resolve(JSON.parse(body)); } catch { reject(new Error('Bad Paystack response')); }
                });
            }
        );
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

// ─────────────────────────────────────────────────────────────────────────────
// PUBLIC — buyer plot map
// ─────────────────────────────────────────────────────────────────────────────

// GET /landmap/listings/:id/plots — all plots for a land listing (read-only).
router.get('/listings/:id/plots', async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT * FROM plots WHERE listing_id = $1 AND status <> 'inactive'
             ORDER BY sort_order ASC, plot_number ASC`,
            [req.params.id]
        );
        const plots = rows.map(publicPlot);
        const summary = plots.reduce(
            (acc, p) => { acc[p.status] = (acc[p.status] || 0) + 1; acc.total += 1; return acc; },
            { total: 0, available: 0, held: 0, reserved: 0, sold: 0 }
        );
        res.json({ plots, summary });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// GET /landmap/plots/:id — single plot (read-only) + parent listing context.
router.get('/plots/:id', async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT pl.*, pr.title AS listing_title, pr.slug AS listing_slug
               FROM plots pl
               LEFT JOIN properties pr ON pr.id::text = pl.listing_id
              WHERE pl.id = $1 LIMIT 1`,
            [req.params.id]
        );
        if (rows.length === 0) return res.status(404).json({ error: 'Plot not found' });
        const r = rows[0];
        res.json({
            plot: publicPlot(r),
            listing: { id: r.listing_id, title: r.listing_title, slug: r.listing_slug },
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// ADMIN — Plot Studio CRUD
// ─────────────────────────────────────────────────────────────────────────────

// POST /landmap/listings/:id/plots/bulk — replace/insert a batch of plots drawn
// in the Plot Studio. body: { plots: [{ plot_number, label, geojson, price,
// dimensions_text, is_corner, premium, sort_order }], replace?: boolean }
router.post('/listings/:id/plots/bulk', requireAdmin, async (req, res) => {
    const listingId = req.params.id;
    const incoming = Array.isArray(req.body?.plots) ? req.body.plots : [];
    const replace = req.body?.replace === true;
    if (incoming.length === 0 && !replace) {
        return res.status(400).json({ error: 'No plots provided' });
    }
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        if (replace) {
            // Only remove plots that are still free — never destroy a plot that
            // has money or a hold attached.
            await client.query(
                `DELETE FROM plots WHERE listing_id = $1 AND status = 'available'`,
                [listingId]
            );
        }
        const saved = [];
        for (const p of incoming) {
            if (!p.plot_number || !p.geojson) continue;
            const m = await geomMetrics(client, p.geojson);
            const { rows } = await client.query(
                `INSERT INTO plots
                    (listing_id, plot_number, label, geom, geojson,
                     centroid_lat, centroid_lng, area_sqm, price, dimensions_text,
                     is_corner, premium, sort_order)
                 VALUES ($1,$2,$3, ST_GeomFromGeoJSON($4)::geography, $5, $6,$7,$8,$9,$10,$11,$12,$13)
                 ON CONFLICT (listing_id, plot_number)
                 DO UPDATE SET
                    label = EXCLUDED.label,
                    geom = EXCLUDED.geom,
                    geojson = EXCLUDED.geojson,
                    centroid_lat = EXCLUDED.centroid_lat,
                    centroid_lng = EXCLUDED.centroid_lng,
                    area_sqm = EXCLUDED.area_sqm,
                    price = EXCLUDED.price,
                    dimensions_text = EXCLUDED.dimensions_text,
                    is_corner = EXCLUDED.is_corner,
                    premium = EXCLUDED.premium,
                    sort_order = EXCLUDED.sort_order,
                    updated_at = NOW()
                 RETURNING *`,
                [
                    listingId, String(p.plot_number), p.label || null,
                    JSON.stringify(p.geojson), JSON.stringify(p.geojson),
                    m.lat ?? null, m.lng ?? null,
                    p.area_sqm ?? (m.area != null ? Math.round(Number(m.area)) : null),
                    p.price ?? null, p.dimensions_text || null,
                    !!p.is_corner, !!p.premium, p.sort_order ?? 0,
                ]
            );
            saved.push(publicPlot(rows[0]));
        }
        // Mark the listing as land with a site plan.
        await client.query(
            `UPDATE properties SET is_land = TRUE, has_site_plan = TRUE WHERE id::text = $1`,
            [listingId]
        ).catch(() => {});
        await client.query('COMMIT');
        res.json({ ok: true, plots: saved });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

// PATCH /landmap/plots/:id — edit a single plot (price/label/status overrides).
router.patch('/plots/:id', requireAdmin, async (req, res) => {
    const allowed = ['label', 'price', 'dimensions_text', 'is_corner', 'premium', 'status', 'sort_order', 'plot_number'];
    const sets = [];
    const vals = [];
    let i = 1;
    for (const k of allowed) {
        if (k in (req.body || {})) { sets.push(`${k} = $${i++}`); vals.push(req.body[k]); }
    }
    if (sets.length === 0) return res.status(400).json({ error: 'No fields to update' });
    vals.push(req.params.id);
    try {
        const { rows } = await pool.query(
            `UPDATE plots SET ${sets.join(', ')}, updated_at = NOW()
             WHERE id = $${i} RETURNING *`,
            vals
        );
        if (rows.length === 0) return res.status(404).json({ error: 'Plot not found' });
        res.json({ ok: true, plot: publicPlot(rows[0]) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// DELETE /landmap/plots/:id — only if free.
router.delete('/plots/:id', requireAdmin, async (req, res) => {
    try {
        const { rowCount } = await pool.query(
            `DELETE FROM plots WHERE id = $1 AND status IN ('available','inactive')`,
            [req.params.id]
        );
        if (rowCount === 0) return res.status(409).json({ error: 'Plot is held/reserved/sold — cannot delete' });
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// BUYER — soft-lock hold (called via dashboard proxy)
// ─────────────────────────────────────────────────────────────────────────────

// POST /landmap/plots/:id/hold  body: { user_id }
// Atomically flips an available plot to `held` for HOLD_MINUTES. Also re-claims
// plots whose hold has expired. Returns 409 if someone else holds it.
router.post('/plots/:id/hold', requireAdmin, async (req, res) => {
    const userId = req.body?.user_id;
    if (!userId) return res.status(400).json({ error: 'user_id required' });
    try {
        const { rows } = await pool.query(
            `UPDATE plots
                SET status = 'held', held_by = $2, held_until = NOW() + ($3 || ' minutes')::interval, updated_at = NOW()
              WHERE id = $1
                AND (
                    status = 'available'
                    OR (status = 'held' AND (held_until < NOW() OR held_by = $2))
                )
              RETURNING *`,
            [req.params.id, String(userId), String(HOLD_MINUTES)]
        );
        if (rows.length === 0) {
            return res.status(409).json({ error: 'Plot is no longer available' });
        }
        res.json({ ok: true, plot: publicPlot(rows[0]), held_until: rows[0].held_until });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// POST /landmap/plots/:id/release  body: { user_id } — give up a hold.
router.post('/plots/:id/release', requireAdmin, async (req, res) => {
    try {
        await pool.query(
            `UPDATE plots SET status = 'available', held_by = NULL, held_until = NULL, updated_at = NOW()
              WHERE id = $1 AND status = 'held' AND held_by = $2`,
            [req.params.id, String(req.body?.user_id || '')]
        );
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// RESERVATIONS + PAYMENTS
// ─────────────────────────────────────────────────────────────────────────────

// POST /landmap/reservations
// body: { plot_id, user_id, user_email, user_name, user_phone,
//         payment_plan: 'full'|'installments', installments?: number,
//         deposit_percent?: number }
// Creates a pending reservation + initializes a Paystack deposit transaction.
router.post('/reservations', requireAdmin, async (req, res) => {
    const b = req.body || {};
    if (!b.plot_id || !b.user_id) return res.status(400).json({ error: 'plot_id and user_id required' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        // Lock the plot row; must be held by this user (or available to grab).
        const { rows: pr } = await client.query(`SELECT * FROM plots WHERE id = $1 FOR UPDATE`, [b.plot_id]);
        if (pr.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Plot not found' }); }
        const plot = pr[0];
        const heldByThem = plot.status === 'held' && plot.held_by === String(b.user_id);
        if (!(plot.status === 'available' || heldByThem)) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'Plot is no longer available' });
        }
        if (plot.price == null) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Plot has no price set' }); }

        const total = Number(plot.price);
        const plan = b.payment_plan === 'installments' ? 'installments' : 'full';
        const installments = plan === 'installments' ? Math.max(2, parseInt(b.installments || '4', 10)) : 1;
        const depositPct = plan === 'installments' ? (b.deposit_percent || 20) : 100;
        const deposit = Math.round((total * depositPct) / 100);

        const { rows: rr } = await client.query(
            `INSERT INTO plot_reservations
                (plot_id, listing_id, user_id, user_email, user_name, user_phone,
                 status, payment_plan, total_price, deposit_amount, balance, installments, expires_at)
             VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,$8,$9,$10,$11, NOW() + interval '30 minutes')
             RETURNING *`,
            [b.plot_id, plot.listing_id, String(b.user_id), b.user_email || null, b.user_name || null,
             b.user_phone || null, plan, total, deposit, total, installments]
        );
        const reservation = rr[0];

        // Keep the plot held for this user while the deposit is paid.
        await client.query(
            `UPDATE plots SET status='held', held_by=$2, held_until = NOW() + interval '30 minutes', updated_at=NOW()
              WHERE id = $1`,
            [b.plot_id, String(b.user_id)]
        );

        // Build an installment schedule: deposit (due now) then equal monthly
        // payments for the remaining balance.
        if (plan === 'installments') {
            const remaining = total - deposit;
            const months = installments - 1;
            const per = months > 0 ? Math.round(remaining / months) : 0;
            await client.query(
                `INSERT INTO payment_schedule (reservation_id, seq, due_date, amount, status)
                 VALUES ($1, 1, CURRENT_DATE, $2, 'due')`,
                [reservation.id, deposit]
            );
            let allocated = 0;
            for (let m = 1; m <= months; m++) {
                // Last installment absorbs rounding remainder.
                const amt = m === months ? (remaining - allocated) : per;
                allocated += per;
                await client.query(
                    `INSERT INTO payment_schedule (reservation_id, seq, due_date, amount, status)
                     VALUES ($1, $2, CURRENT_DATE + ($3 || ' months')::interval, $4, 'due')`,
                    [reservation.id, m + 1, String(m), amt]
                );
            }
        }

        // Initialize Paystack for the deposit.
        const reference = `pb_${reservation.id.slice(0, 8)}_${Date.now()}`;
        await client.query(
            `INSERT INTO payments (reservation_id, plot_id, user_id, amount, type, paystack_reference, status)
             VALUES ($1,$2,$3,$4,$5,$6,'initialized')`,
            [reservation.id, b.plot_id, String(b.user_id), deposit, plan === 'full' ? 'full' : 'deposit', reference]
        );
        await client.query('COMMIT');

        const paystackMissing = requirePaystackForPayments();
        if (paystackMissing) {
            return res.status(503).json({
                error: paystackMissing,
                reservation: { ...reservation, total_price: total, deposit_amount: deposit },
                payment: { reference, amount: deposit, authorization_url: null },
            });
        }
        if (!b.user_email) {
            return res.status(400).json({
                error: 'user_email is required to initialize Paystack checkout',
                reservation: { ...reservation, total_price: total, deposit_amount: deposit },
                payment: { reference, amount: deposit, authorization_url: null },
            });
        }

        const init = await paystack('/transaction/initialize', 'POST', {
            email: b.user_email,
            amount: deposit * 100, // kobo
            reference,
            currency: 'NGN',
            callback_url: b.callback_url || undefined,
            metadata: { reservation_id: reservation.id, plot_id: b.plot_id, type: 'deposit' },
        });
        const authorization_url = init?.data?.authorization_url || null;
        if (!authorization_url) {
            return res.status(502).json({
                error: init?.message || 'Paystack did not return an authorization_url',
                reservation: { ...reservation, total_price: total, deposit_amount: deposit },
                payment: { reference, amount: deposit, authorization_url: null },
            });
        }

        res.json({
            ok: true,
            reservation: { ...reservation, total_price: total, deposit_amount: deposit },
            payment: { reference, amount: deposit, authorization_url },
        });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

// POST /landmap/payments/installment  body: { reservation_id, amount }
// Initializes a Paystack transaction for an installment / balance payment.
router.post('/payments/installment', verifyReservationAccess, async (req, res) => {
    const b = req.body || {};
    if (!b.reservation_id || !b.amount) return res.status(400).json({ error: 'reservation_id and amount required' });
    try {
        const { rows } = await pool.query(`SELECT * FROM plot_reservations WHERE id = $1`, [b.reservation_id]);
        if (rows.length === 0) return res.status(404).json({ error: 'Reservation not found' });
        const r = rows[0];
        const amount = Math.min(Number(b.amount), Number(r.balance));
        if (amount <= 0) return res.status(400).json({ error: 'Nothing left to pay' });
        const type = amount >= Number(r.balance) ? 'balance' : 'installment';
        const reference = `pb_${r.id.slice(0, 8)}_${Date.now()}`;
        await pool.query(
            `INSERT INTO payments (reservation_id, plot_id, user_id, amount, type, paystack_reference, status)
             VALUES ($1,$2,$3,$4,$5,$6,'initialized')`,
            [r.id, r.plot_id, r.user_id, amount, type, reference]
        );
        const paystackMissing = requirePaystackForPayments();
        if (paystackMissing) {
            return res.status(503).json({ error: paystackMissing, payment: { reference, amount, authorization_url: null } });
        }
        const email = b.user_email || r.user_email;
        if (!email) {
            return res.status(400).json({
                error: 'user_email is required to initialize Paystack checkout',
                payment: { reference, amount, authorization_url: null },
            });
        }
        const init = await paystack('/transaction/initialize', 'POST', {
            email,
            amount: amount * 100,
            reference,
            currency: 'NGN',
            callback_url: b.callback_url || undefined,
            metadata: { reservation_id: r.id, plot_id: r.plot_id, type },
        });
        const authorization_url = init?.data?.authorization_url || null;
        if (!authorization_url) {
            return res.status(502).json({
                error: init?.message || 'Paystack did not return an authorization_url',
                payment: { reference, amount, authorization_url: null },
            });
        }
        res.json({ ok: true, payment: { reference, amount, authorization_url } });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// POST /landmap/webhooks/paystack — SOURCE OF TRUTH for money state.
// Verified by HMAC-SHA512. Idempotent on paystack_reference.
router.post('/webhooks/paystack', async (req, res) => {
    try {
        const signature = req.headers['x-paystack-signature'];
        const raw = Buffer.isBuffer(req.rawBody) ? req.rawBody : Buffer.from(JSON.stringify(req.body || {}));
        const expected = crypto.createHmac('sha512', PAYSTACK_SECRET).update(raw).digest('hex');
        if (!PAYSTACK_SECRET || signature !== expected) {
            return res.status(401).send('invalid signature');
        }
        const event = JSON.parse(raw.toString('utf8'));
        // Respond fast; Paystack retries on non-200.
        res.sendStatus(200);
        if (event.event !== 'charge.success') return;
        await applySuccessfulCharge(event.data).catch((e) =>
            console.error('[Paystack webhook] apply failed:', e.message)
        );
    } catch (err) {
        console.error('[Paystack webhook] error:', err.message);
        if (!res.headersSent) res.sendStatus(200);
    }
});

/** Apply a successful Paystack charge to the reservation + plot. Idempotent. */
async function applySuccessfulCharge(data) {
    const reference = data?.reference;
    if (!reference) return;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const { rows: pay } = await client.query(
            `SELECT * FROM payments WHERE paystack_reference = $1 FOR UPDATE`,
            [reference]
        );
        if (pay.length === 0) {
            await client.query('ROLLBACK');
            try {
                const vo = require('../services/verification-orders');
                const applied = await vo.applyPaidByReference(reference, data);
                if (applied) return;
            } catch (e) {
                console.error('[Paystack webhook] verification order apply failed:', e.message);
            }
            return;
        }
        const payment = pay[0];
        if (payment.status === 'success') { await client.query('ROLLBACK'); return; } // idempotent

        await client.query(
            `UPDATE payments SET status='success', paid_at=NOW(), raw_webhook=$2 WHERE id=$1`,
            [payment.id, data]
        );

        if (!payment.reservation_id) { await client.query('COMMIT'); return; }
        const { rows: rr } = await client.query(
            `SELECT * FROM plot_reservations WHERE id = $1 FOR UPDATE`,
            [payment.reservation_id]
        );
        if (rr.length === 0) { await client.query('COMMIT'); return; }
        const r = rr[0];

        const newPaid = Number(r.amount_paid) + Number(payment.amount);
        const newBalance = Math.max(0, Number(r.total_price) - newPaid);
        const fullyPaid = newBalance <= 0;
        const resvStatus = fullyPaid ? 'completed' : 'active';

        await client.query(
            `UPDATE plot_reservations
                SET amount_paid=$2, balance=$3, status=$4, expires_at=NULL, updated_at=NOW()
              WHERE id=$1`,
            [r.id, newPaid, newBalance, resvStatus]
        );

        // Plot transitions: first money → reserved; full payment → sold.
        const plotStatus = fullyPaid ? 'sold' : 'reserved';
        await client.query(
            `UPDATE plots
                SET status=$2,
                    reserved_by = $3,
                    sold_to = CASE WHEN $2 = 'sold' THEN $3 ELSE sold_to END,
                    held_until = NULL,
                    updated_at = NOW()
              WHERE id=$1`,
            [r.plot_id, plotStatus, r.user_id]
        );

        // Mark a matching schedule row paid, if any.
        await client.query(
            `UPDATE payment_schedule SET status='paid', payment_id=$2
              WHERE id = (
                SELECT id FROM payment_schedule
                 WHERE reservation_id=$1 AND status IN ('due','overdue')
                 ORDER BY seq ASC LIMIT 1
              )`,
            [r.id, payment.id]
        ).catch(() => {});

        await client.query('COMMIT');
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
    } finally {
        client.release();
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// QUERIES — buyer Deal Room + admin
// ─────────────────────────────────────────────────────────────────────────────

// GET /landmap/reservations?user_id=  — a buyer's reservations (via proxy).
router.get('/reservations', requireAdmin, async (req, res) => {
    try {
        const { user_id, listing_id } = req.query;
        const where = [];
        const vals = [];
        let i = 1;
        if (user_id) { where.push(`r.user_id = $${i++}`); vals.push(String(user_id)); }
        if (listing_id) { where.push(`r.listing_id = $${i++}`); vals.push(String(listing_id)); }
        const { rows } = await pool.query(
            `SELECT r.*, p.plot_number, p.label AS plot_label, p.area_sqm, p.centroid_lat, p.centroid_lng
               FROM plot_reservations r
               JOIN plots p ON p.id = r.plot_id
              ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
              ORDER BY r.created_at DESC`,
            vals
        );
        res.json({ reservations: rows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// GET /landmap/reservations/:id/schedule
router.get('/reservations/:id/schedule', verifyReservationAccess, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT * FROM payment_schedule WHERE reservation_id = $1 ORDER BY seq ASC`,
            [req.params.id]
        );
        res.json({ schedule: rows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// POST /landmap/admin/sweep-holds — expire stale holds (also run by cron).
router.post('/admin/sweep-holds', requireAdmin, async (req, res) => {
    try {
        const n = await sweepExpiredHolds();
        res.json({ ok: true, released: n });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/** Release plots whose soft-lock has lapsed without a paid reservation. */
async function sweepExpiredHolds() {
    const { rowCount } = await pool.query(
        `UPDATE plots
            SET status='available', held_by=NULL, held_until=NULL, updated_at=NOW()
          WHERE status='held' AND held_until IS NOT NULL AND held_until < NOW()`
    );
    // Expire the abandoned pending reservations too.
    await pool.query(
        `UPDATE plot_reservations
            SET status='expired', updated_at=NOW()
          WHERE status='pending' AND expires_at IS NOT NULL AND expires_at < NOW()`
    ).catch(() => {});
    return rowCount;
}

module.exports = router;
module.exports.sweepExpiredHolds = sweepExpiredHolds;
