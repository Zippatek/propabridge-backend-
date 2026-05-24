const { pool } = require('../src/config/database');
require('dotenv').config();

async function runFlushV2() {
    console.log('--- STARTING V2 COMPLETE AUDIT FLUSH OPERATION ---');
    const client = await pool.connect();

    try {
        await client.query('BEGIN');
        console.log('✅ Started database transaction');

        // ─── 1. PROPERTY-SPECIFIC GROUND TRUTH MUTATIONS ────────────────────────
        
        // Property ID 7384: Fountain View Residences construction stage copy sync in both overview and description
        console.log('Applying Property ID 7384 construction status & copy alignment...');
        const cleanCopy7384 = `A 3-bedroom apartment (to be delivered fully finished, currently under active construction) in Fountain View Residences — 200 sqm, ground floor, fitted kitchen, fitted wardrobes. Move in, furnish, and you're done. The estate handles everything outside your front door: roads, drainage, power generation, and water supply are all covered by the developer.
Fountain View is under active construction right now. The external rendering is complete, windows are going in, and the estate infrastructure is in place. Buying now means locking in today's price while the development reaches handover. Verified by Propabridge — title and physical inspection confirmed.
`;
        await client.query(
            "UPDATE properties SET construction_status = 'under_construction', title = $1, description = $2, overview = $2 WHERE id = 7384",
            ["3-Bedroom Apartment — Fountain View Residences, Abuja", cleanCopy7384]
        );

        // Property ID 19256: LillyCrest Garden Plot condition and construction status sync
        console.log('Applying Property ID 19256 plot condition & specs alignment...');
        await client.query(
            "UPDATE properties SET condition = 'good', construction_status = NULL WHERE id = 19256"
        );

        // Property ID 16953: Heritage Heights property type villa update
        console.log('Applying Property ID 16953 property type to villa...');
        await client.query(
            "UPDATE properties SET property_type = 'villa' WHERE id = 16953"
        );

        // Property ID 16952: Kasuwan Barci Market overview column location sync
        console.log('Applying Property ID 16952 overview location update (Tudunwada -> Kakuri)...');
        const row16952 = await client.query("SELECT overview, description FROM properties WHERE id = 16952");
        if (row16952.rowCount > 0) {
            const overviewCleaned = row16952.rows[0].overview.replace(/Tudunwada/g, 'Kakuri');
            const descCleaned = row16952.rows[0].description.replace(/Tudunwada/g, 'Kakuri');
            await client.query(
                "UPDATE properties SET neighborhood = 'Kakuri', overview = $1, description = $2 WHERE id = 16952",
                [overviewCleaned, descCleaned]
            );
        }

        // ─── 2. DATABASE AUDIT LEDGER RESET WITH CORE BLANKS EXCEPTION ────────────
        console.log('Applying customized database audit ledger reset...');
        
        // Step 2a: Mark findings for properties with price=0, bedrooms=0, or bathrooms=0 back to OPEN (unresolved)
        const openRes = await client.query(`
            UPDATE property_audits pa
            SET status = 'OPEN', resolved_at = NULL
            WHERE pa.property_id::text IN (
              SELECT id::text FROM properties 
              WHERE price = '0' 
                 OR price IS NULL 
                 OR bedrooms = 0 
                 OR bedrooms IS NULL 
                 OR bathrooms = 0 
                 OR bathrooms IS NULL
            )
        `);
        console.log(`  - Restored/Kept ${openRes.rowCount} findings as OPEN (unresolved) for properties with 0-values.`);

        // Step 2b: Mark all OTHER properties' findings as RESOLVED
        const resolvedRes = await client.query(`
            UPDATE property_audits pa
            SET status = 'RESOLVED', resolved_at = NOW()
            WHERE pa.status = 'OPEN'
              AND NOT EXISTS (
                SELECT 1 FROM properties p
                WHERE p.id::text = pa.property_id::text
                  AND (
                    p.price = '0' 
                    OR p.price IS NULL 
                    OR p.bedrooms = 0 
                    OR p.bedrooms IS NULL 
                    OR p.bathrooms = 0 
                    OR p.bathrooms IS NULL
                  )
              )
        `);
        console.log(`  - Successfully resolved ${resolvedRes.rowCount} other findings.`);

        await client.query('COMMIT');
        console.log('✅ COMMITTED V2 database transaction successfully!');
    } catch (e) {
        await client.query('ROLLBACK');
        console.error('❌ FAILED V2 transaction — rolled back changes. Error:', e.message);
    } finally {
        client.release();
        await pool.end();
        console.log('--- COMPLETED V2 FLUSH OPERATION ---');
    }
}

runFlushV2();
