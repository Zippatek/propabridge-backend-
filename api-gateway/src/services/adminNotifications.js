/**
 * Admin in-dashboard notification feed.
 * Syncs durable rows from existing tables (idempotent upsert by source_type+source_id).
 */

const { pool } = require('../config/database');

const PRIORITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 };

async function tableExists(client, name) {
    const { rows } = await client.query(
        `SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = $1 LIMIT 1`,
        [name],
    );
    return rows.length > 0;
}

async function upsertNotification(client, row) {
    const {
        kind,
        priority = 'medium',
        title,
        body = '',
        href = '/admin',
        source_type,
        source_id,
        metadata = {},
        created_at = null,
    } = row;
    if (!kind || !title || !source_type || source_id == null) return null;

    const { rows } = await client.query(
        `INSERT INTO admin_notifications
            (kind, priority, title, body, href, source_type, source_id, metadata, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, COALESCE($9::timestamptz, NOW()), NOW())
         ON CONFLICT (source_type, source_id) DO UPDATE SET
            kind = EXCLUDED.kind,
            priority = EXCLUDED.priority,
            title = EXCLUDED.title,
            body = EXCLUDED.body,
            href = EXCLUDED.href,
            metadata = EXCLUDED.metadata,
            updated_at = NOW()
         RETURNING id`,
        [
            String(kind),
            PRIORITY_RANK[priority] != null ? priority : 'medium',
            String(title).slice(0, 240),
            String(body || '').slice(0, 500),
            String(href || '/admin').slice(0, 500),
            String(source_type),
            String(source_id),
            JSON.stringify(metadata || {}),
            created_at,
        ],
    );
    return rows[0]?.id || null;
}

async function ingestCandidates(candidates = []) {
    if (!Array.isArray(candidates) || candidates.length === 0) {
        return { upserted: 0 };
    }
    const client = await pool.connect();
    let upserted = 0;
    try {
        for (const c of candidates.slice(0, 100)) {
            try {
                const id = await upsertNotification(client, c);
                if (id) upserted += 1;
            } catch (e) {
                console.warn('[adminNotifications] ingest skip:', e.message);
            }
        }
    } finally {
        client.release();
    }
    return { upserted };
}

/**
 * Diff existing operational tables into admin_notifications.
 * Safe to call on every poll; each source row upserts once.
 */
async function syncFromSources({ lookbackHours = 168, limitPerSource = 40 } = {}) {
    const client = await pool.connect();
    let createdOrUpdated = 0;
    const errors = [];

    try {
        const sinceExpr = `NOW() - ($1::text || ' hours')::interval`;
        const hours = Math.min(Math.max(Number(lookbackHours) || 168, 1), 720);
        const limit = Math.min(Math.max(Number(limitPerSource) || 40, 1), 100);

        // 1) Listing intake pending
        if (await tableExists(client, 'pending_listings')) {
            try {
                const { rows } = await client.query(
                    `SELECT id, submitter_name, submitter_phone, property_type, location, status, created_at
                     FROM pending_listings
                     WHERE status = 'pending'
                       AND created_at >= ${sinceExpr}
                     ORDER BY created_at DESC
                     LIMIT $2`,
                    [String(hours), limit],
                );
                for (const r of rows) {
                    const who = r.submitter_name || r.submitter_phone || 'Seller';
                    const where = r.location ? ` · ${r.location}` : '';
                    await upsertNotification(client, {
                        kind: 'listing_intake_pending',
                        priority: 'high',
                        title: 'New listing intake pending',
                        body: `${who}${where}${r.property_type ? ` · ${r.property_type}` : ''}`,
                        href: '/admin/listing-intake',
                        source_type: 'pending_listings',
                        source_id: String(r.id),
                        metadata: { status: r.status },
                        created_at: r.created_at,
                    });
                    createdOrUpdated += 1;
                }
            } catch (e) {
                errors.push(`pending_listings: ${e.message}`);
            }
        }

        // 2) Hot / high-score leads (gateway leads table)
        if (await tableExists(client, 'leads')) {
            try {
                const { rows } = await client.query(
                    `SELECT id, name, phone, score, intent, urgency, status, created_at
                     FROM leads
                     WHERE (COALESCE(score, 0) >= 70 OR LOWER(COALESCE(urgency, '')) IN ('hot', 'high'))
                       AND COALESCE(status, 'new') NOT IN ('converted', 'dead')
                       AND created_at >= ${sinceExpr}
                     ORDER BY COALESCE(score, 0) DESC, created_at DESC
                     LIMIT $2`,
                    [String(hours), limit],
                );
                for (const r of rows) {
                    await upsertNotification(client, {
                        kind: 'hot_lead',
                        priority: 'high',
                        title: 'New hot lead',
                        body: `${r.name || r.phone || 'Lead'} · score ${r.score ?? 0}${r.intent ? ` · ${r.intent}` : ''}`,
                        href: '/admin/leads',
                        source_type: 'leads',
                        source_id: String(r.id),
                        metadata: { score: r.score, urgency: r.urgency },
                        created_at: r.created_at,
                    });
                    createdOrUpdated += 1;
                }
            } catch (e) {
                errors.push(`leads: ${e.message}`);
            }
        }

        // 3) Demand Desk agency responses
        if (await tableExists(client, 'demand_broadcast_responses')) {
            try {
                const { rows } = await client.query(
                    `SELECT r.id, r.response, r.property_note, r.responded_at, r.created_at,
                            b.waitlist_id, a.name AS agency_name
                     FROM demand_broadcast_responses r
                     JOIN demand_broadcasts b ON b.id = r.broadcast_id
                     LEFT JOIN agencies a ON a.id = r.agency_id
                     WHERE r.response IN ('have_match', 'need_info', 'no')
                       AND COALESCE(r.responded_at, r.updated_at, r.created_at) >= ${sinceExpr}
                     ORDER BY COALESCE(r.responded_at, r.updated_at, r.created_at) DESC
                     LIMIT $2`,
                    [String(hours), limit],
                );
                for (const r of rows) {
                    await upsertNotification(client, {
                        kind: 'demand_desk_response',
                        priority: r.response === 'have_match' ? 'high' : 'medium',
                        title: 'Demand Desk response',
                        body: `${r.agency_name || 'Agency'}: ${r.response}${r.property_note ? ` — ${String(r.property_note).slice(0, 80)}` : ''}`,
                        href: `/admin/leads?tab=waitlist`,
                        source_type: 'demand_broadcast_responses',
                        source_id: String(r.id),
                        metadata: { waitlist_id: r.waitlist_id, response: r.response },
                        created_at: r.responded_at || r.created_at,
                    });
                    createdOrUpdated += 1;
                }
            } catch (e) {
                errors.push(`demand_desk: ${e.message}`);
            }
        }

        // 4) Affiliate apply pending approval (growth funnel)
        if (await tableExists(client, 'affiliates') || await tableExists(client, 'partners')) {
            try {
                const table = (await tableExists(client, 'affiliates')) ? 'affiliates' : 'partners';
                const { rows } = await client.query(
                    `SELECT id, name, phone, email, code, status, created_at
                     FROM ${table}
                     WHERE status = 'pending'
                       AND created_at >= ${sinceExpr}
                     ORDER BY created_at DESC
                     LIMIT $2`,
                    [String(hours), limit],
                );
                for (const r of rows) {
                    await upsertNotification(client, {
                        kind: 'affiliate_apply_pending',
                        priority: 'high',
                        title: 'Affiliate application pending',
                        body: `${r.name || r.code || 'Affiliate'}${r.phone ? ` · ${r.phone}` : ''}`,
                        href: '/admin/affiliates',
                        source_type: 'affiliates',
                        source_id: String(r.id),
                        metadata: { code: r.code },
                        created_at: r.created_at,
                    });
                    createdOrUpdated += 1;
                }
            } catch (e) {
                errors.push(`affiliates: ${e.message}`);
            }
        }

        // 4b) Agency workspace upgrade requests from Account UI
        if (await tableExists(client, 'account_upgrade_requests')) {
            try {
                const { rows } = await client.query(
                    `SELECT id, company_name, email, phone, status, created_at
                     FROM account_upgrade_requests
                     WHERE stage = 'agency'
                       AND status = 'pending'
                       AND created_at >= ${sinceExpr}
                     ORDER BY created_at DESC
                     LIMIT $2`,
                    [String(hours), limit],
                );
                for (const r of rows) {
                    await upsertNotification(client, {
                        kind: 'agency_upgrade_pending',
                        priority: 'high',
                        title: 'Agency workspace request',
                        body: `${r.company_name || 'Agency'}${r.email ? ` · ${r.email}` : ''}`,
                        href: '/admin/agencies',
                        source_type: 'account_upgrade_requests',
                        source_id: String(r.id),
                        metadata: { email: r.email },
                        created_at: r.created_at,
                    });
                    createdOrUpdated += 1;
                }
            } catch (e) {
                errors.push(`agency_upgrade: ${e.message}`);
            }
        }

        // 5) New inspections booked
        if (await tableExists(client, 'appointments')) {
            try {
                const { rows } = await client.query(
                    `SELECT id, lead_name, property_title, property_address, date, time,
                            status, created_at
                     FROM appointments
                     WHERE COALESCE(status, 'confirmed') NOT IN ('cancelled', 'completed')
                       AND created_at >= ${sinceExpr}
                     ORDER BY created_at DESC
                     LIMIT $2`,
                    [String(hours), limit],
                );
                for (const r of rows) {
                    const when = r.date ? `${r.date}${r.time ? ` ${r.time}` : ''}` : 'upcoming';
                    await upsertNotification(client, {
                        kind: 'inspection_booked',
                        priority: 'high',
                        title: 'New inspection booked',
                        body: `${r.lead_name || 'Lead'} · ${r.property_title || r.property_address || 'Property'} · ${when}`,
                        href: '/admin/inspections',
                        source_type: 'appointments',
                        source_id: String(r.id),
                        metadata: { status: r.status },
                        created_at: r.created_at,
                    });
                    createdOrUpdated += 1;
                }
            } catch (e) {
                errors.push(`appointments: ${e.message}`);
            }
        }

        // 6) VOS open findings (flag/block only)
        if (await tableExists(client, 'verification_findings')) {
            try {
                const { rows } = await client.query(
                    `SELECT vf.id, vf.code, vf.severity, vf.message, vf.state, vf.created_at,
                            lv.listing_id
                     FROM verification_findings vf
                     LEFT JOIN listing_verifications lv ON lv.id = vf.verification_id
                     WHERE vf.state = 'open'
                       AND vf.severity IN ('flag', 'block')
                       AND vf.created_at >= ${sinceExpr}
                     ORDER BY
                        CASE WHEN vf.severity = 'block' THEN 0 ELSE 1 END,
                        vf.created_at DESC
                     LIMIT $2`,
                    [String(hours), limit],
                );
                for (const r of rows) {
                    await upsertNotification(client, {
                        kind: 'vos_open_finding',
                        priority: r.severity === 'block' ? 'high' : 'medium',
                        title: 'Verification finding open',
                        body: `${r.code}${r.listing_id ? ` · ${r.listing_id}` : ''} — ${String(r.message || '').slice(0, 120)}`,
                        href: '/admin/verifications',
                        source_type: 'verification_findings',
                        source_id: String(r.id),
                        metadata: { severity: r.severity, listing_id: r.listing_id },
                        created_at: r.created_at,
                    });
                    createdOrUpdated += 1;
                }
            } catch (e) {
                errors.push(`verification_findings: ${e.message}`);
            }
        }

        // 7) Capture completed
        if (await tableExists(client, 'authenticated_captures')) {
            try {
                const { rows } = await client.query(
                    `SELECT id, listing_id, status, completed_at, created_at
                     FROM authenticated_captures
                     WHERE status = 'complete'
                       AND COALESCE(completed_at, updated_at, created_at) >= ${sinceExpr}
                     ORDER BY COALESCE(completed_at, updated_at, created_at) DESC
                     LIMIT $2`,
                    [String(hours), limit],
                );
                for (const r of rows) {
                    await upsertNotification(client, {
                        kind: 'vos_capture_completed',
                        priority: 'medium',
                        title: 'Capture completed',
                        body: `Listing ${r.listing_id || r.id} authenticated capture finished`,
                        href: '/admin/verifications?tab=field-jobs',
                        source_type: 'authenticated_captures',
                        source_id: String(r.id),
                        metadata: { listing_id: r.listing_id },
                        created_at: r.completed_at || r.created_at,
                    });
                    createdOrUpdated += 1;
                }
            } catch (e) {
                errors.push(`authenticated_captures: ${e.message}`);
            }
        }

        // 8) SoftPhone / voice recordings (optional)
        if (await tableExists(client, 'call_recordings')) {
            try {
                const { rows } = await client.query(
                    `SELECT id, call_sid, duration_seconds, created_at
                     FROM call_recordings
                     WHERE created_at >= ${sinceExpr}
                     ORDER BY created_at DESC
                     LIMIT $2`,
                    [String(hours), Math.min(limit, 20)],
                );
                for (const r of rows) {
                    await upsertNotification(client, {
                        kind: 'voice_recording',
                        priority: 'low',
                        title: 'New call recording',
                        body: `Recording ready${r.duration_seconds ? ` · ${r.duration_seconds}s` : ''}`,
                        href: '/admin/voice?tab=monitor',
                        source_type: 'call_recordings',
                        source_id: String(r.id),
                        metadata: { call_sid: r.call_sid },
                        created_at: r.created_at,
                    });
                    createdOrUpdated += 1;
                }
            } catch (e) {
                errors.push(`call_recordings: ${e.message}`);
            }
        }

        // 9) Critical fraud / ops alerts
        if (await tableExists(client, 'admin_fraud_alerts')) {
            try {
                const { rows } = await client.query(
                    `SELECT id, listing_title, fraud_score, status, detected_at
                     FROM admin_fraud_alerts
                     WHERE COALESCE(status, 'pending_review') = 'pending_review'
                       AND detected_at >= ${sinceExpr}
                     ORDER BY detected_at DESC
                     LIMIT $2`,
                    [String(hours), Math.min(limit, 20)],
                );
                for (const r of rows) {
                    await upsertNotification(client, {
                        kind: 'ops_critical',
                        priority: 'critical',
                        title: 'Fraud alert needs review',
                        body: `${r.listing_title || 'Listing'}${r.fraud_score != null ? ` · score ${r.fraud_score}` : ''}`,
                        href: '/admin/verifications',
                        source_type: 'admin_fraud_alerts',
                        source_id: String(r.id),
                        metadata: { fraud_score: r.fraud_score },
                        created_at: r.detected_at,
                    });
                    createdOrUpdated += 1;
                }
            } catch (e) {
                errors.push(`admin_fraud_alerts: ${e.message}`);
            }
        }
    } finally {
        client.release();
    }

    return { createdOrUpdated, errors };
}

async function listNotifications({ since = null, limit = 40, unreadOnly = false } = {}) {
    const lim = Math.min(Math.max(Number(limit) || 40, 1), 100);
    const params = [];
    const where = ['dismissed_at IS NULL'];

    if (since) {
        params.push(since);
        where.push(`created_at > $${params.length}::timestamptz`);
    }
    if (unreadOnly) {
        where.push('read_at IS NULL');
    }
    params.push(lim);

    const { rows } = await pool.query(
        `SELECT id, kind, priority, title, body, href, source_type, source_id,
                metadata, read_at, created_at
         FROM admin_notifications
         WHERE ${where.join(' AND ')}
         ORDER BY
            CASE priority
                WHEN 'critical' THEN 0
                WHEN 'high' THEN 1
                WHEN 'medium' THEN 2
                ELSE 3
            END,
            created_at DESC
         LIMIT $${params.length}`,
        params,
    );

    const { rows: countRows } = await pool.query(
        `SELECT COUNT(*)::int AS unread_count
         FROM admin_notifications
         WHERE read_at IS NULL AND dismissed_at IS NULL`,
    );

    const unreadCount = countRows[0]?.unread_count || 0;
    const banner =
        rows.find((r) => !r.read_at && (r.priority === 'critical' || r.priority === 'high')) ||
        null;

    return {
        items: rows,
        unread_count: unreadCount,
        banner,
        server_time: new Date().toISOString(),
    };
}

async function markRead({ ids = [], all = false } = {}) {
    if (all) {
        const { rowCount } = await pool.query(
            `UPDATE admin_notifications
             SET read_at = COALESCE(read_at, NOW()), updated_at = NOW()
             WHERE read_at IS NULL AND dismissed_at IS NULL`,
        );
        return { marked: rowCount || 0 };
    }

    const list = (Array.isArray(ids) ? ids : [])
        .map((id) => String(id || '').trim())
        .filter(Boolean)
        .slice(0, 100);
    if (list.length === 0) return { marked: 0 };

    const { rowCount } = await pool.query(
        `UPDATE admin_notifications
         SET read_at = COALESCE(read_at, NOW()), updated_at = NOW()
         WHERE id = ANY($1::uuid[])
           AND read_at IS NULL`,
        [list],
    );
    return { marked: rowCount || 0 };
}

async function dismiss({ id }) {
    if (!id) return { dismissed: 0 };
    const { rowCount } = await pool.query(
        `UPDATE admin_notifications
         SET dismissed_at = COALESCE(dismissed_at, NOW()),
             read_at = COALESCE(read_at, NOW()),
             updated_at = NOW()
         WHERE id = $1::uuid`,
        [String(id)],
    );
    return { dismissed: rowCount || 0 };
}

module.exports = {
    syncFromSources,
    listNotifications,
    markRead,
    dismiss,
    ingestCandidates,
};
