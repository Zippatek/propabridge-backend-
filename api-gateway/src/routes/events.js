/**
 * /events — In-house web analytics (replaces Mixpanel)
 *
 * POST /events        — track an event (public, no auth, fire-and-forget from web)
 * GET  /events/stats  — aggregated stats for analytics dashboard (admin)
 */

const express = require('express');
const router  = express.Router();
const { pool } = require('../config/database');

const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';

function requireAdmin(req, res, next) {
    if (req.headers['x-admin-token'] === ADMIN_TOKEN) return next();
    res.status(401).json({ error: 'Unauthorized' });
}

// ── POST /events — ingest a tracking event ───────────────────────────────────
router.post('/', async (req, res) => {
    let { event, properties, session_id } = req.body || {};
    if (!event || typeof event !== 'string') {
        return res.status(400).json({ error: 'event is required' });
    }

    properties = properties || {};
    // Try to extract country from common headers (Cloudflare, Vercel, generic)
    const country = req.headers['cf-ipcountry'] || req.headers['x-vercel-ip-country'] || 'Unknown';
    if (!properties.country && country !== 'Unknown') {
        properties.country = country;
    }

    // Respond immediately — fire and forget
    res.status(202).json({ ok: true });

    try {
        await pool.query(
            `INSERT INTO page_events (event, session_id, properties)
             VALUES ($1, $2, $3::jsonb)`,
            [event.slice(0, 100), session_id || null, JSON.stringify(properties)]
        );
    } catch (err) {
        // Silent — never break the web app over analytics
        console.error('[events] insert error:', err.message);
    }
});

// ── GET /events/stats — aggregated analytics for dashboard ───────────────────
router.get('/stats', requireAdmin, async (req, res) => {
    const days = Math.min(parseInt(req.query.days || '30'), 90);

    try {
        const since = `NOW() - INTERVAL '${days} days'`;

        const [
            totalsResult,
            topPropertiesResult,
            topAreasResult,
            dailyResult,
            uniqueSessionsResult,
            topCountriesResult,
            topButtonsResult,
            rageClicksResult,
            topRoutesResult,
        ] = await Promise.all([
            // Total event counts per type (all time + last N days)
            pool.query(`
                SELECT
                    event,
                    COUNT(*) AS total,
                    COUNT(*) FILTER (WHERE created_at >= ${since}) AS period
                FROM page_events
                GROUP BY event
                ORDER BY total DESC
            `),

            // Top properties by views (last N days)
            pool.query(`
                SELECT
                    properties->>'slug'     AS slug,
                    properties->>'title'    AS title,
                    properties->>'location' AS location,
                    COUNT(*)                AS views,
                    COUNT(DISTINCT session_id) AS unique_visitors
                FROM page_events
                WHERE event = 'property_viewed'
                  AND created_at >= ${since}
                  AND properties->>'slug' IS NOT NULL
                GROUP BY slug, title, location
                ORDER BY views DESC
                LIMIT 15
            `),

            // Top searched / viewed areas (last N days)
            pool.query(`
                SELECT
                    COALESCE(properties->>'location', 'Unknown') AS area,
                    COUNT(*) AS views
                FROM page_events
                WHERE event = 'property_viewed'
                  AND created_at >= ${since}
                GROUP BY area
                ORDER BY views DESC
                LIMIT 10
            `),

            // Daily event counts (last N days) for sparkline charts
            pool.query(`
                SELECT
                    DATE(created_at AT TIME ZONE 'Africa/Lagos') AS day,
                    event,
                    COUNT(*) AS count
                FROM page_events
                WHERE created_at >= ${since}
                  AND event IN ('page_viewed', 'property_viewed', 'search_performed')
                GROUP BY day, event
                ORDER BY day ASC
            `),

            // Unique sessions per day (DAU proxy)
            pool.query(`
                SELECT
                    DATE(created_at AT TIME ZONE 'Africa/Lagos') AS day,
                    COUNT(DISTINCT session_id) AS unique_sessions
                FROM page_events
                WHERE created_at >= ${since}
                  AND session_id IS NOT NULL
                GROUP BY day
                ORDER BY day ASC
            `),

            // Top countries
            pool.query(`
                SELECT
                    COALESCE(properties->>'country', 'Unknown') AS country,
                    COUNT(DISTINCT session_id) AS visitors
                FROM page_events
                WHERE created_at >= ${since}
                  AND session_id IS NOT NULL
                GROUP BY country
                ORDER BY visitors DESC
                LIMIT 10
            `),

            // Top clicked buttons
            pool.query(`
                SELECT
                    COALESCE(properties->>'text', properties->>'tag', 'Unknown Element') AS button_text,
                    COALESCE(properties->>'path', 'Unknown') AS path,
                    COUNT(*) AS clicks
                FROM page_events
                WHERE created_at >= ${since}
                  AND event = 'button_clicked'
                GROUP BY button_text, path
                ORDER BY clicks DESC
                LIMIT 15
            `),

            // Rage clicks (frustration metrics)
            pool.query(`
                SELECT
                    COALESCE(properties->>'text', properties->>'tag', 'Unknown') AS element_text,
                    COALESCE(properties->>'path', 'Unknown') AS path,
                    COUNT(*) AS count
                FROM page_events
                WHERE created_at >= ${since}
                  AND event = 'rage_click'
                GROUP BY element_text, path
                ORDER BY count DESC
                LIMIT 10
            `),

            // Top routes (Flow/Skeleton)
            pool.query(`
                SELECT
                    COALESCE(properties->>'path', 'Unknown') AS path,
                    COUNT(*) AS views,
                    COUNT(DISTINCT session_id) AS unique_visitors
                FROM page_events
                WHERE created_at >= ${since}
                  AND event = 'page_viewed'
                GROUP BY path
                ORDER BY views DESC
                LIMIT 20
            `),
        ]);

        // Build totals map
        const totals = {};
        for (const row of totalsResult.rows) {
            totals[row.event] = { total: parseInt(row.total), period: parseInt(row.period) };
        }

        // Build daily series as { date: { page_viewed, property_viewed, search_performed, unique_sessions } }
        const dailyMap = {};
        for (const row of dailyResult.rows) {
            const d = row.day.toISOString().slice(0, 10);
            if (!dailyMap[d]) dailyMap[d] = {};
            dailyMap[d][row.event] = parseInt(row.count);
        }
        for (const row of uniqueSessionsResult.rows) {
            const d = row.day.toISOString().slice(0, 10);
            if (!dailyMap[d]) dailyMap[d] = {};
            dailyMap[d].unique_sessions = parseInt(row.unique_sessions);
        }
        const daily = Object.entries(dailyMap)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([date, counts]) => ({ date, ...counts }));

        res.json({
            period_days: days,
            totals,
            top_properties: topPropertiesResult.rows.map(r => ({
                ...r,
                views: parseInt(r.views),
                unique_visitors: parseInt(r.unique_visitors),
            })),
            top_areas: topAreasResult.rows.map(r => ({ ...r, views: parseInt(r.views) })),
            top_countries: topCountriesResult.rows.map(r => ({ ...r, visitors: parseInt(r.visitors) })),
            top_buttons: topButtonsResult.rows.map(r => ({ text: r.button_text, path: r.path, clicks: parseInt(r.clicks) })),
            rage_clicks: rageClicksResult.rows.map(r => ({ text: r.element_text, path: r.path, count: parseInt(r.count) })),
            top_routes: topRoutesResult.rows.map(r => ({ path: r.path, views: parseInt(r.views), unique_visitors: parseInt(r.unique_visitors) })),
            daily,
        });
    } catch (err) {
        console.error('[events/stats] error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
