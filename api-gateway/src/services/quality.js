/**
 * PROPABRIDGE — Quality & Health Service
 * Handles property health scores and data-quality metrics.
 */

const { pool } = require('../config/database');

/**
 * Calculates the health score for a property based on its open audit issues.
 * Formula: 100 - (High*20 + Medium*10 + Low*5). Min 0.
 * 
 * @param {string} propertyId 
 * @returns {Promise<number>}
 */
async function getPropertyHealthScore(propertyId) {
    const { rows } = await pool.query(
        `SELECT severity FROM property_audits 
         WHERE property_id = $1 
           AND status = 'OPEN' 
           AND last_seen_at >= NOW() - INTERVAL '7 days'`,
        [propertyId]
    );

    let score = 100;
    for (const row of rows) {
        const sev = (row.severity || 'low').toLowerCase();
        if (sev === 'high') score -= 20;
        else if (sev === 'medium') score -= 10;
        else score -= 5;
    }

    return Math.max(0, score);
}

/**
 * Batch calculates health scores for multiple properties.
 * 
 * @param {string[]} propertyIds 
 * @returns {Promise<Record<string, number>>}
 */
async function getBatchHealthScores(propertyIds) {
    if (!propertyIds || propertyIds.length === 0) return {};

    const { rows } = await pool.query(
        `SELECT property_id, severity FROM property_audits 
         WHERE property_id = ANY($1) 
           AND status = 'OPEN' 
           AND last_seen_at >= NOW() - INTERVAL '7 days'`,
        [propertyIds]
    );

    const scores = {};
    propertyIds.forEach(id => scores[id] = 100);

    for (const row of rows) {
        const id = row.property_id;
        const sev = (row.severity || 'low').toLowerCase();
        let penalty = 5;
        if (sev === 'high') penalty = 20;
        else if (sev === 'medium') penalty = 10;
        
        scores[id] = Math.max(0, scores[id] - penalty);
    }

    return scores;
}

module.exports = {
    getPropertyHealthScore,
    getBatchHealthScores
};
