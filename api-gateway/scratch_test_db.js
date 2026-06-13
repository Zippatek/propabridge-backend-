const { pool } = require('./src/config/database');

async function test() {
    try {
        const queryText = `
            SELECT l.id::text AS id, l.title, l.slug, l.city, l.neighborhood, l.listing_type, l.property_type, l.bedrooms, l.bathrooms, l.size_sqm, l.price, l.previous_price, l.cover_image_url, l.featured, l.verification_status, l.year_built, l.units_available, l.developer_id::text AS developer_id, d.name AS developer_name, l.created_at, l.updated_at, a.name AS agency_name, a.id AS agency_id, (dup.slug IS NOT NULL) AS duplicate_slug
            FROM properties l
            LEFT JOIN agencies a ON a.id = l.agency_id
            LEFT JOIN developers d ON d.id = l.developer_id
            LEFT JOIN (
                SELECT slug FROM (
                    SELECT slug, COUNT(*) as cnt FROM properties
                    WHERE deleted_at IS NULL AND slug IS NOT NULL
                    GROUP BY slug
                ) t WHERE cnt > 1
            ) dup ON dup.slug = l.slug
            WHERE l.deleted_at IS NULL
            ORDER BY l.created_at DESC
            LIMIT '200' OFFSET '0';
        `;
        const { rows } = await pool.query(queryText);
        console.log(`SUCCESS! Retrieved ${rows.length} rows.`);
        process.exit(0);
    } catch (err) {
        console.error('FAILED:', err.message);
        process.exit(1);
    }
}

test();
