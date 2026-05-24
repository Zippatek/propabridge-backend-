const { pool } = require('../src/config/database');
require('dotenv').config();

async function runFlush() {
    console.log('--- STARTING COMPLETE AUDIT FLUSH OPERATION ---');
    const client = await pool.connect();

    try {
        await client.query('BEGIN');
        console.log('✅ Started database transaction');

        // ─── 1. GLOBAL CLEANUP: REMOVE C OF O FROM AMENITIES ──────────────────────
        console.log('Running global Certificate of Occupancy amenities filter...');
        const selectRes = await client.query(`
            SELECT id, title, amenities 
            FROM properties 
            WHERE amenities::text ILIKE '%occupancy%' 
               OR amenities::text ILIKE '%c of o%'
        `);
        
        console.log(`Found ${selectRes.rowCount} properties with Certificate of Occupancy listed in amenities.`);
        
        const filterTerms = [
            'Certificate of Occupancy', 
            'C of O', 
            'c of o', 
            'C of o', 
            'C of O title',
            'c of o title'
        ];

        for (const row of selectRes.rows) {
            if (Array.isArray(row.amenities)) {
                const cleaned = row.amenities.filter(item => {
                    const str = String(item || '').trim();
                    return !filterTerms.some(term => str.toLowerCase() === term.toLowerCase());
                });
                
                await client.query(
                    'UPDATE properties SET amenities = $1::jsonb WHERE id = $2',
                    [JSON.stringify(cleaned), row.id]
                );
                console.log(`  - Cleaned amenities for property ID ${row.id}: "${row.title}"`);
            }
        }

        // ─── 2. PROPERTY-SPECIFIC GROUND TRUTH MUTATIONS ────────────────────────
        
        // Property ID 19067: Ruby's Jahi size update
        console.log('Applying Property ID 19067 size correction...');
        await client.query(
            "UPDATE properties SET size_sqm = '220' WHERE id = 19067"
        );

        // Property ID 7384: Fountain View Residences construction stage & title alignment
        console.log('Applying Property ID 7384 construction stage and title alignment...');
        const desc7384 = `A 3-bedroom apartment (to be delivered fully finished, currently under active construction) in Fountain View Residences — 200 sqm, ground floor, fitted kitchen, fitted wardrobes. Move in, furnish, and you're done. The estate handles everything outside your front door: roads, drainage, power generation, and water supply are all covered by the developer.
Fountain View is under active construction right now. The external rendering is complete, windows are going in, and the estate infrastructure is in place. Buying now means locking in today's price while the development reaches handover. Verified by Propabridge — title and physical inspection confirmed.
`;
        await client.query(
            "UPDATE properties SET construction_status = 'under_construction', title = $1, description = $2 WHERE id = 7384",
            ["3-Bedroom Apartment — Fountain View Residences, Abuja", desc7384]
        );

        // Property ID 16952: Kasuwan Barci Market location neighborhood & description sync
        console.log('Applying Property ID 16952 location neighborhood and description sync...');
        const row16952 = await client.query("SELECT description FROM properties WHERE id = 16952");
        if (row16952.rowCount > 0) {
            const descCleaned = row16952.rows[0].description.replace(/Tudunwada/g, 'Kakuri');
            await client.query(
                "UPDATE properties SET neighborhood = 'Kakuri', description = $1 WHERE id = 16952",
                [descCleaned]
            );
        }

        // Property ID 133: Promenade Estate VI listing type change
        console.log('Applying Property ID 133 listing type change...');
        await client.query(
            "UPDATE properties SET listing_type = 'sale' WHERE id = 133"
        );

        // Property ID 17683: Radiant Homes bedroom count & description sync
        console.log('Applying Property ID 17683 bedroom count and description sync...');
        const row17683 = await client.query("SELECT description FROM properties WHERE id = 17683");
        if (row17683.rowCount > 0) {
            const descCleaned = row17683.rows[0].description.replace(/5-bedroom/g, '4-bedroom').replace(/Bedrooms \| 5/g, 'Bedrooms | 4');
            await client.query(
                "UPDATE properties SET bedrooms = 4, description = $1 WHERE id = 17683",
                [descCleaned]
            );
        }

        // Property ID 136: Efab Metropolis listing type change
        console.log('Applying Property ID 136 listing type change...');
        await client.query(
            "UPDATE properties SET listing_type = 'sale' WHERE id = 136"
        );

        // Property ID 16953: Heritage Heights property type change
        console.log('Applying Property ID 16953 property type change...');
        await client.query(
            "UPDATE properties SET property_type = 'land' WHERE id = 16953"
        );

        // Property ID 16920: The Promenade Estate city & property type change
        console.log('Applying Property ID 16920 city and property type change...');
        await client.query(
            "UPDATE properties SET city = 'Abuja', property_type = 'duplex' WHERE id = 16920"
        );

        // Property ID 15097: Premium 5-Bed Duplex construction status change
        console.log('Applying Property ID 15097 construction status change...');
        await client.query(
            "UPDATE properties SET construction_status = 'under_construction' WHERE id = 15097"
        );

        // Property ID 16740: Brick City Valley description update
        console.log('Applying Property ID 16740 description addition...');
        const desc16740 = "Brick City Valley is a mixed residential estate located strategically along the Kubwa–Zuba Expressway in Abuja. Offering modern apartments and terraces, this estate is designed to provide comfortable and affordable housing options with reliable infrastructure, secure perimeter fencing, and access to good road networks. Ideal for families and property investors alike.";
        await client.query(
            "UPDATE properties SET description = $1 WHERE id = 16740",
            [desc16740]
        );

        // Property ID 16745: Guzape Mall Shop title & description update
        console.log('Applying Property ID 16745 title & description alignment...');
        const desc16745 = "A premium retail commercial shop unit spanning 96 sqm inside the modern Guzape Mall, located in the prestigious Guzape District of Abuja. Ideal for high-end retail, offices, or commercial ventures seeking high foot traffic and exceptional visibility in a prime commercial hub.";
        await client.query(
            "UPDATE properties SET title = 'Retail Shop Unit — Guzape Mall, Guzape District, Abuja', description = $1 WHERE id = 16745",
            [desc16745]
        );

        // Property ID 7380: The Identity Estate property type change
        console.log('Applying Property ID 7380 property type change...');
        await client.query(
            "UPDATE properties SET property_type = 'duplex' WHERE id = 7380"
        );

        // Property ID 22922: Minna House price update
        console.log('Applying Property ID 22922 price round up to 4M...');
        await client.query(
            "UPDATE properties SET price = '4000000' WHERE id = 22922"
        );

        // ─── 3. DATABASE AUDIT LEDGER RESET ───────────────────────────────────────
        console.log('Performing database audit ledger reset...');
        const resetRes = await client.query(`
            UPDATE property_audits 
            SET status = 'RESOLVED', resolved_at = NOW() 
            WHERE status = 'OPEN'
        `);
        console.log(`✅ Reset ${resetRes.rowCount} open findings in the property_audits ledger.`);

        await client.query('COMMIT');
        console.log('✅ COMMITTED database transaction successfully!');
    } catch (e) {
        await client.query('ROLLBACK');
        console.error('❌ FAILED transaction — rolled back changes. Error:', e.message);
    } finally {
        client.release();
        await pool.end();
        console.log('--- COMPLETED FLUSH OPERATION ---');
    }
}

runFlush();
