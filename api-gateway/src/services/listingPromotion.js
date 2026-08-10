/**
 * Selective staging → production listing promotion.
 * Copies catalog metadata and media; preserves production views/favorites.
 */

const PROMOTION_SCALAR_FIELDS = [
    'title', 'slug', 'description', 'overview', 'summary', 'property_id',
    'price', 'previous_price', 'currency',
    'listing_type', 'property_type', 'intent',
    'bedrooms', 'bathrooms', 'size_sqm', 'year_built', 'units_available',
    'city', 'neighborhood', 'address',
    'featured', 'verification_status', 'status',
    'cover_image_url',
    'payment_plan', 'service_charge_ngn_per_year',
    'propabridge_commission_pct', 'attribution_window_months',
    'selling_entity_type', 'selling_entity_legal_name', 'cac_rc_number',
    'power_supply', 'water_supply', 'sewage', 'road_access',
    'is_estate_unit', 'estate_name', 'construction_status', 'condition',
    'title_type', 'title_file_no', 'title_holder_name',
    'title_issued_date', 'title_issuing_authority',
    'cadastral_zone', 'plot_number', 'polygon_geojson',
    'latitude', 'longitude',
    'built_up_area_sqm', 'declared_plot_size_sqm',
    'agency_id',
    'plan_url', 'plan_file_name',
    'video_url', 'virtual_tour_url',
    'is_land', 'has_site_plan', 'sort_order',
];

const PROMOTION_JSON_FIELDS = new Set(['amenities', 'images', 'details']);
const PROMOTION_ARRAY_FIELDS = new Set(['search_keywords', 'title_documents', 'categories']);

const PRESERVE_ON_UPDATE = new Set(['id', 'created_at', 'views', 'favorites', 'deleted_at']);

const ALL_PROMOTION_FIELDS = [
    ...PROMOTION_SCALAR_FIELDS,
    ...PROMOTION_JSON_FIELDS,
    ...PROMOTION_ARRAY_FIELDS,
];

function pickPromotionRow(stagingRow) {
    const out = {};
    for (const key of ALL_PROMOTION_FIELDS) {
        if (stagingRow[key] !== undefined) {
            out[key] = stagingRow[key];
        }
    }
    return out;
}

async function syncPropertyMediaRows(destClient, propertyId, stagingClient) {
    const idKey = String(propertyId);

    const { rows: mediaRows } = await stagingClient.query(
        `SELECT url, type, position
         FROM property_media
         WHERE property_id::text = $1
         ORDER BY position ASC`,
        [idKey]
    );

    await destClient.query(`DELETE FROM property_media WHERE property_id::text = $1`, [idKey]);

    for (const row of mediaRows) {
        await destClient.query(
            `INSERT INTO property_media (property_id, url, type, position)
             VALUES ($1, $2, $3, $4)`,
            [propertyId, row.url, row.type || 'image', row.position ?? 0]
        );
    }

    return mediaRows.length;
}

async function syncListingVerification(destClient, propertyId, stagingClient) {
    const idKey = String(propertyId);

    const { rows } = await stagingClient.query(
        `SELECT * FROM listing_verifications
         WHERE listing_id::text = $1
         LIMIT 1`,
        [idKey]
    );

    if (rows.length === 0) return false;

    const verif = rows[0];

    const { rows: existing } = await destClient.query(
        `SELECT id FROM listing_verifications WHERE listing_id::text = $1 LIMIT 1`,
        [idKey]
    );

    if (existing.length > 0) {
        const cols = Object.keys(verif).filter((c) => c !== 'id' && c !== 'created_at');
        const sets = [];
        const values = [];
        let i = 1;
        for (const col of cols) {
            sets.push(`"${col}" = $${i++}`);
            values.push(verif[col]);
        }
        sets.push('updated_at = NOW()');
        values.push(existing[0].id);
        await destClient.query(
            `UPDATE listing_verifications SET ${sets.join(', ')} WHERE id = $${i}`,
            values
        );
    } else {
        const cols = Object.keys(verif);
        const placeholders = cols.map((_, idx) => `$${idx + 1}`);
        await destClient.query(
            `INSERT INTO listing_verifications (${cols.map((c) => `"${c}"`).join(', ')})
             VALUES (${placeholders.join(', ')})`,
            cols.map((c) => verif[c])
        );
    }

    return true;
}

async function syncPropertiesSequence(destClient) {
    await destClient.query(`
        SELECT setval(
            'properties_id_seq',
            COALESCE((SELECT MAX(id) + 1 FROM properties), 1),
            false
        )
    `);
}

async function writePublishLog(auditClient, { propertyId, publishedBy, fieldsSnapshot }) {
    try {
        await auditClient.query(
            `INSERT INTO listing_publish_log (property_id, published_by, fields_snapshot)
             VALUES ($1, $2, $3::jsonb)`,
            [propertyId, publishedBy || null, JSON.stringify(fieldsSnapshot || {})]
        );
    } catch (err) {
        console.warn('[listingPromotion] audit log skipped:', err.message);
    }
}

/**
 * @param {import('pg').PoolClient} sourceClient — staging (current env)
 * @param {import('pg').PoolClient} destClient — production
 * @param {number|string} propertyId
 * @param {{ syncVerification?: boolean, publishedBy?: string, auditClient?: import('pg').PoolClient }} options
 */
async function promoteListingToProduction(sourceClient, destClient, propertyId, options = {}) {
    const id = parseInt(String(propertyId), 10);
    if (!Number.isFinite(id)) {
        throw new Error('Invalid property id');
    }

    const { rows: stagingRows } = await sourceClient.query(`SELECT * FROM properties WHERE id = $1`, [id]);
    if (stagingRows.length === 0) {
        throw new Error(`Property ${id} not found in staging`);
    }

    const stagingRow = stagingRows[0];
    const promotion = pickPromotionRow(stagingRow);

    const { rows: prodRows } = await destClient.query(`SELECT id, views, favorites FROM properties WHERE id = $1`, [id]);
    const existsInProd = prodRows.length > 0;

    if (existsInProd) {
        const sets = [];
        const values = [];
        let i = 1;

        for (const [key, val] of Object.entries(promotion)) {
            if (PRESERVE_ON_UPDATE.has(key)) continue;
            if (PROMOTION_JSON_FIELDS.has(key)) {
                sets.push(`"${key}" = $${i++}::jsonb`);
                values.push(JSON.stringify(val ?? null));
            } else if (PROMOTION_ARRAY_FIELDS.has(key)) {
                sets.push(`"${key}" = $${i++}::text[]`);
                values.push(Array.isArray(val) ? val : []);
            } else {
                sets.push(`"${key}" = $${i++}`);
                values.push(val);
            }
        }

        sets.push('updated_at = NOW()');
        values.push(id);

        await destClient.query(
            `UPDATE properties SET ${sets.join(', ')} WHERE id = $${i}`,
            values
        );
    } else {
        const cols = ['id', ...Object.keys(promotion), 'created_at'];
        const placeholders = cols.map((_, idx) => {
            const col = cols[idx];
            if (PROMOTION_JSON_FIELDS.has(col)) return `$${idx + 1}::jsonb`;
            if (PROMOTION_ARRAY_FIELDS.has(col)) return `$${idx + 1}::text[]`;
            return `$${idx + 1}`;
        });

        const values = [
            id,
            ...Object.keys(promotion).map((key) => {
                const val = promotion[key];
                if (PROMOTION_JSON_FIELDS.has(key)) return JSON.stringify(val ?? null);
                if (PROMOTION_ARRAY_FIELDS.has(key)) return Array.isArray(val) ? val : [];
                return val;
            }),
            stagingRow.created_at || new Date(),
        ];

        await destClient.query(
            `INSERT INTO properties (${cols.map((c) => `"${c}"`).join(', ')})
             VALUES (${placeholders.join(', ')})`,
            values
        );
    }

    const mediaRowsCopied = await syncPropertyMediaRows(destClient, id, sourceClient);

    let verificationSynced = false;
    if (options.syncVerification !== false) {
        verificationSynced = await syncListingVerification(destClient, id, sourceClient);
    }

    await syncPropertiesSequence(destClient);

    const result = {
        propertyId: id,
        title: stagingRow.title,
        slug: stagingRow.slug,
        action: existsInProd ? 'updated' : 'inserted',
        fieldsCopied: Object.keys(promotion).length,
        mediaRowsCopied,
        verificationSynced,
    };

    if (options.auditClient) {
        await writePublishLog(options.auditClient, {
            propertyId: id,
            publishedBy: options.publishedBy,
            fieldsSnapshot: { ...result, fields: Object.keys(promotion) },
        });
    }

    return result;
}

/**
 * Run promotion inside transactions on both sides as needed.
 */
async function promoteListing(sourcePool, destPool, propertyId, options = {}) {
    const sourceClient = await sourcePool.connect();
    const destClient = await destPool.connect();

    try {
        await destClient.query('BEGIN');
        const result = await promoteListingToProduction(sourceClient, destClient, propertyId, {
            ...options,
            auditClient: sourceClient,
        });
        await destClient.query('COMMIT');
        return result;
    } catch (err) {
        await destClient.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        sourceClient.release();
        destClient.release();
    }
}

async function promoteListings(sourcePool, destPool, propertyIds, options = {}) {
    const results = [];
    const errors = [];

    for (const rawId of propertyIds) {
        try {
            const result = await promoteListing(sourcePool, destPool, rawId, options);
            results.push(result);
        } catch (err) {
            errors.push({ propertyId: rawId, error: err.message });
        }
    }

    return { results, errors, promoted: results.length, failed: errors.length };
}

module.exports = {
    PROMOTION_SCALAR_FIELDS,
    PROMOTION_JSON_FIELDS,
    PROMOTION_ARRAY_FIELDS,
    ALL_PROMOTION_FIELDS,
    promoteListing,
    promoteListings,
    promoteListingToProduction,
};
