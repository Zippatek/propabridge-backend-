const { pool } = require('../config/database');

/**
 * Assigns a lead to a matching Realtor Affiliate (affiliate)
 * based on coverage areas and specialization.
 * Returns the assigned affiliate or null if no match found.
 */
async function autoAssignLead(lead) {
    try {
        const { id: leadId, name, phone, email, location_preference, intent } = lead;
        
        // Find a matching affiliate:
        // 1. Must be an active, verified affiliate
        // 2. location_preference should match one of their coverage_areas
        // 3. intent (e.g. rent/buy -> residential/commercial) should ideally match specialization, 
        //    but for now we'll match by coverage area as primary factor.
        // 4. Order by least number of active assigned leads (load balancing).
        
        const { rows } = await pool.query(
            `SELECT p.id, p.name, p.phone, p.email
             FROM affiliates p
             WHERE p.status = 'active'
               AND p.verified_at IS NOT NULL
               AND $1 = ANY(p.coverage_areas)
             ORDER BY p.lead_count ASC
             LIMIT 1`,
            [location_preference]
        );
        
        const affiliate = rows[0];
        
        if (!affiliate) {
            return null; // No matching affiliate found
        }
        
        const dealId = `deal_${Date.now().toString(36)}`;
        
        // Create an affiliate_deal record
        await pool.query(
            `INSERT INTO affiliate_deals (id, affiliate_id, lead_name, lead_phone, lead_email, status, assigned_at)
             VALUES ($1, $2, $3, $4, $5, 'assigned', NOW())`,
            [dealId, affiliate.id, name, phone, email]
        );
        
        // Increment the affiliate's lead_count
        await pool.query(
            `UPDATE affiliates SET lead_count = COALESCE(lead_count, 0) + 1 WHERE id = $1`,
            [affiliate.id]
        );
        
        // Record the event for attribution/metrics
        // Assuming recordEvent is imported or we just insert directly
        await pool.query(
            `INSERT INTO attribution_events (affiliate_id, phone, event_type, metadata)
             VALUES ($1, $2, 'lead_assigned', $3)
             ON CONFLICT DO NOTHING`,
            [affiliate.id, phone, { lead_id: leadId, deal_id: dealId }]
        );
        
        return {
            assigned: true,
            dealId,
            affiliate
        };
    } catch (err) {
        console.error('[LeadAssignment] Error auto-assigning lead:', err.message);
        return { assigned: false, error: err.message };
    }
}

module.exports = {
    autoAssignLead
};
