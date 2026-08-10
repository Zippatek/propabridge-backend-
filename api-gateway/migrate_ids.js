const { pool } = require('./src/config/database');

async function migrateIdsPerCity() {
    try {
        console.log("Starting per-city ID migration...");
        
        // 1. Get all properties ordered by creation
        const { rows } = await pool.query('SELECT id, city, details FROM properties ORDER BY created_at ASC, id ASC');
        console.log(`Found ${rows.length} properties.`);

        const counters = {};

        for (const row of rows) {
            let cityCode = "ABJ"; // Default
            const city = (row.city || "").toLowerCase();
            if (city.includes("kaduna")) cityCode = "KAD";
            else if (city.includes("minna")) cityCode = "MNA";

            // Initialize or increment counter for this city
            if (!counters[cityCode]) counters[cityCode] = 1001;
            const currentCount = counters[cityCode]++;

            const newId = `PB-${cityCode}-${currentCount}`;
            
            // Merge with existing details
            const updatedDetails = {
                ...(row.details || {}),
                external_property_id: newId
            };

            await pool.query(
                'UPDATE properties SET details = $1 WHERE id = $2',
                [JSON.stringify(updatedDetails), row.id]
            );
            
            console.log(`Updated property ${row.id} (${cityCode}): ${newId}`);
        }

        console.log("Per-city ID Migration complete!");
    } catch (err) {
        console.error("Migration failed:", err);
    } finally {
        process.exit();
    }
}

migrateIdsPerCity();
