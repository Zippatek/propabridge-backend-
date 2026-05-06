const { pool } = require('./src/config/database');

async function fixCategories() {
    try {
        console.log("Fixing categories based on user list...");

        const fixes = [
            { title: '%Capri Island%', type: 'terrace' }, // Townhouses
            { title: '%Villa%', type: 'villa' },
            { title: '%Mansion%', type: 'villa' },
            { title: '%Market%', type: 'shop' },
            { title: '%Mall%', type: 'shop' },
            { title: '%Mixed-Use%', type: 'shop' },
            { title: '%Commercial%', type: 'shop' },
            { title: '%Apartment%', type: 'flat' },
            { title: '%Flats%', type: 'flat' },
            { title: '%Terrace%', type: 'terrace' },
            { title: '%Duplex%', type: 'duplex' },
            { title: '%Detached%', type: 'detached' },
        ];

        for (const fix of fixes) {
            await pool.query(
                "UPDATE properties SET property_type = $1 WHERE title LIKE $2 AND (property_type IS NULL OR property_type = 'land' OR property_type = '') AND title NOT LIKE '%Babban Saura%'",
                [fix.type, fix.title]
            );
        }
        
        // Special case for Millenium City
        await pool.query("UPDATE properties SET property_type = 'land' WHERE title LIKE '%Babban Saura%'");

        console.log("Categories fixed!");
    } catch (err) {
        console.error("Fix failed:", err);
    } finally {
        process.exit();
    }
}

fixCategories();
