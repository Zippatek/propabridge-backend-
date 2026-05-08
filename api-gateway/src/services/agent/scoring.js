/**
 * PROPABRIDGE — Agent Lead Scoring
 * Calculates a lead quality score (0–100) based on collected data.
 * Extracted from routes/ai.js so it can be tested and modified independently.
 */

/**
 * Calculates a numeric lead score based on how much qualifying data has been captured.
 * @param {object} data - Lead data object (name, phone, email, budget, etc.)
 * @returns {number} - Score from 0 to 100
 */
function calculateLeadScore(data = {}) {
    let score = 0;

    if (data.phone)                                     score += 30; // Phone is the most critical
    if (data.email)                                     score += 10;
    if (data.name)                                      score += 10;
    if (data.budget)                                    score += 20;
    if (data.location_preference)                       score += 10;
    if (data.bedrooms)                                  score += 5;
    if (data.intent && data.intent !== 'unknown')       score += 5;
    if (data.urgency === 'hot')                         score += 10;
    if (data.viewing_requested)                         score += 15;

    return Math.min(score, 100);
}

module.exports = { calculateLeadScore };
