/**
 * PROPABRIDGE — One-Time Property ID Migration
 *
 * Migrates property_id values in the `listings` table from the old format:
 *   PB-NNNN-XX  (e.g. PB-0089-KN)
 * to the new format:
 *   PB-[CityCode]-[4-digit number starting at 1001]  (e.g. PB-ABJ-1001)
 *
 * Also patches the old ID reference embedded at the end of each description string.
 *
 * Run with:
 *   node src/db/migrate_property_ids.js
 */

require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({
    host: process.env.DB_HOST,
    port: process.env.DB_PORT || 5432,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    ssl: { rejectUnauthorized: false }
});

// Explicit mapping: old property_id → new property_id
// Order matters — the 4-digit suffixes reflect insertion order, not the old numbers.
const ID_MAP = [
    { old: 'PB-0089-KN',              new: 'PB-ABJ-1001' },
    { old: 'PB-0092-LK',              new: 'PB-ABJ-1002' },
    { old: 'PB-0092B-LK',             new: 'PB-ABJ-1003' },
    { old: 'PB-0093-LK-MALL',         new: 'PB-ABJ-1004' },
    { old: 'PB-0094-KW-MALL',         new: 'PB-ABJ-1005' },
    { old: 'PB-0095-KN-EFAB',         new: 'PB-ABJ-1006' },
    { old: 'PB-0096-DP-CITRINE',      new: 'PB-ABJ-1007' },
    { old: 'PB-0097-DP-AQUAMARINE',   new: 'PB-ABJ-1008' },
    { old: 'PB-0098-LC-TERRACE',      new: 'PB-ABJ-1009' },
    { old: 'PB-0099-LK-C7',           new: 'PB-ABJ-1010' },
    { old: 'PB-0100-FV-3BED-GF',      new: 'PB-ABJ-1011' },
    { old: 'PB-0101-FV-3BED-FF',      new: 'PB-ABJ-1012' },
    { old: 'PB-0102-FV-3BED-SF',      new: 'PB-ABJ-1013' },
    { old: 'PB-0103-FV-3BED-4F',      new: 'PB-ABJ-1014' },
    { old: 'PB-0104-FV-4BED-TERRACE', new: 'PB-ABJ-1015' },
];

async function migratePropertyIds() {
    console.log('🔄 Starting migration script...');
    let client;
    try {
        client = await pool.connect();
        console.log('🔌 Connected to database.');
        console.log(`🔄 Starting property ID migration — ${ID_MAP.length} listings to update...\n`);

        await client.query('BEGIN');

        let successCount = 0;
        let skipCount = 0;

        for (const mapping of ID_MAP) {
            // Check the old ID still exists
            const check = await client.query(
                'SELECT property_id, description FROM listings WHERE property_id = $1',
                [mapping.old]
            );

            if (check.rows.length === 0) {
                console.log(`  ⏭️  SKIP — "${mapping.old}" not found in DB (already migrated).`);
                skipCount++;
                continue;
            }

            const { description } = check.rows[0];

            // Replace old ID in description text if present
            const updatedDescription = description
                ? description.replace(mapping.old, mapping.new)
                : description;

            await client.query(
                `UPDATE listings
                 SET property_id  = $1,
                     description  = $2,
                     updated_at   = NOW()
                 WHERE property_id = $3`,
                [mapping.new, updatedDescription, mapping.old]
            );

            console.log(`  ✅  ${mapping.old}  →  ${mapping.new}`);
            successCount++;
        }

        // Also patch the appointments table
        console.log('\n🔄 Patching appointments table...');
        for (const mapping of ID_MAP) {
            const result = await client.query(
                `UPDATE appointments SET property_id = $1 WHERE property_id = $2`,
                [mapping.new, mapping.old]
            );
            if (result.rowCount > 0) {
                console.log(`  ✅  appointments: ${mapping.old}  →  ${mapping.new}  (${result.rowCount} row(s))`);
            }
        }

        await client.query('COMMIT');
        console.log(`\n🎉 Migration complete.`);
        console.log(`   Updated : ${successCount} listing(s)`);
        console.log(`   Skipped : ${skipCount} listing(s)`);

    } catch (err) {
        if (client) await client.query('ROLLBACK');
        console.error('\n❌ Migration failed — transaction rolled back.');
        console.error(err);
        process.exit(1);
    } finally {
        if (client) client.release();
        await pool.end();
    }
}

migratePropertyIds();
