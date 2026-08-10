const { pool } = require('../config/database');

/**
 * Assigns a lead to a matching Realtor Affiliate (partner row)
 * based on coverage areas. Returns the assigned partner or null.
 */
async function autoAssignLead(lead) {
    try {
        const { id: leadId, name, phone, email, location_preference } = lead;

        const { rows } = await pool.query(
            `SELECT p.id, p.name, p.phone, p.email
             FROM partners p
             WHERE p.status = 'active'
               AND p.verified_at IS NOT NULL
               AND $1 = ANY(p.coverage_areas)
             ORDER BY COALESCE(p.lead_count, 0) ASC
             LIMIT 1`,
            [location_preference]
        );

        const partner = rows[0];
        if (!partner) {
            return null;
        }

        const dealId = `deal_${Date.now().toString(36)}`;

        await pool.query(
            `INSERT INTO partner_deals (id, partner_id, lead_name, lead_phone, lead_email, status, assigned_at)
             VALUES ($1, $2, $3, $4, $5, 'assigned', NOW())`,
            [dealId, partner.id, name, phone, email]
        );

        await pool.query(
            `UPDATE partners SET lead_count = COALESCE(lead_count, 0) + 1 WHERE id = $1`,
            [partner.id]
        );

        await pool.query(
            `INSERT INTO attribution_events (partner_id, phone, event_type, metadata)
             VALUES ($1, $2, 'lead_assigned', $3)
             ON CONFLICT DO NOTHING`,
            [partner.id, phone, { lead_id: leadId, deal_id: dealId }]
        );

        return {
            assigned: true,
            dealId,
            affiliate: partner,
            partner,
        };
    } catch (err) {
        console.error('[LeadAssignment] Error auto-assigning lead:', err.message);
        return { assigned: false, error: err.message };
    }
}

module.exports = {
    autoAssignLead,
};
