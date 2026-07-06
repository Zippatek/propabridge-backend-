'use strict';

/**
 * Shared neighborhood catalog helpers.
 * Verified rows are the public catalog; agency proposals land as pending.
 */

function normalizeName(name) {
    return (name || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function slugify(name, city) {
    return `${name}-${city}`
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
}

async function findVerified(client, name, city) {
    const norm = normalizeName(name);
    const c = (city || '').trim().toLowerCase();
    if (!norm || !c) return null;

    const { rows } = await client.query(
        `SELECT * FROM neighborhoods
         WHERE status = 'verified'
           AND (
             (normalized_name IS NOT NULL AND normalized_name = $1)
             OR LOWER(TRIM(name)) = $1
           )
           AND LOWER(TRIM(city)) = $2
         LIMIT 1`,
        [norm, c]
    );
    return rows[0] || null;
}

async function upsertPending(client, { name, city, agencyId }) {
    const trimmedName = (name || '').trim();
    const trimmedCity = (city || 'Abuja').trim();
    if (!trimmedName || !trimmedCity) return null;

    const verified = await findVerified(client, trimmedName, trimmedCity);
    if (verified) return verified;

    const norm = normalizeName(trimmedName);
    const cityKey = trimmedCity.toLowerCase();

    const { rows: existing } = await client.query(
        `SELECT * FROM neighborhoods
         WHERE (
           (normalized_name IS NOT NULL AND normalized_name = $1)
           OR LOWER(TRIM(name)) = $1
         )
           AND LOWER(TRIM(city)) = $2
         ORDER BY CASE status WHEN 'verified' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
                  submitted_at DESC NULLS LAST
         LIMIT 1`,
        [norm, cityKey]
    );

    if (existing.length) {
        const row = existing[0];
        if (row.status === 'verified') return row;
        if (row.status === 'pending') return row;
        const { rows: revived } = await client.query(
            `UPDATE neighborhoods
             SET status = 'pending',
                 source = 'agency',
                 submitted_by_agency_id = COALESCE(submitted_by_agency_id, $1),
                 submitted_at = COALESCE(submitted_at, NOW()),
                 rejection_reason = NULL,
                 updated_at = NOW()
             WHERE id = $2
             RETURNING *`,
            [agencyId || null, row.id]
        );
        return revived[0] || row;
    }

    const slug = slugify(trimmedName, trimmedCity);
    const { rows } = await client.query(
        `INSERT INTO neighborhoods (
            slug, name, city, normalized_name, status, source,
            submitted_by_agency_id, submitted_at, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, 'pending', 'agency', $5, NOW(), NOW(), NOW())
         ON CONFLICT (slug) DO UPDATE SET
            name = EXCLUDED.name,
            city = EXCLUDED.city,
            normalized_name = EXCLUDED.normalized_name,
            status = CASE
                WHEN neighborhoods.status = 'verified' THEN neighborhoods.status
                ELSE 'pending'
            END,
            source = CASE
                WHEN neighborhoods.status = 'verified' THEN neighborhoods.source
                ELSE 'agency'
            END,
            submitted_by_agency_id = COALESCE(neighborhoods.submitted_by_agency_id, EXCLUDED.submitted_by_agency_id),
            submitted_at = COALESCE(neighborhoods.submitted_at, NOW()),
            rejection_reason = NULL,
            updated_at = NOW()
         RETURNING *`,
        [slug, trimmedName, trimmedCity, norm, agencyId || null]
    );
    return rows[0] || null;
}

module.exports = {
    normalizeName,
    slugify,
    findVerified,
    upsertPending,
};
