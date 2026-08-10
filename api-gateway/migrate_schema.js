const { pool } = require('./src/config/database');

async function runWithRetry(fn, retries = 5) {
    for (let i = 0; i < retries; i++) {
        try {
            return await fn();
        } catch (err) {
            console.error(`Attempt ${i + 1} failed: ${err.message}`);
            if (i === retries - 1) throw err;
            await new Promise(resolve => setTimeout(resolve, 2000));
        }
    }
}

async function migrateSchema() {
    await runWithRetry(async () => {
        console.log("Checking properties table columns...");
        const { rows: columns } = await pool.query(`
            SELECT column_name 
            FROM information_schema.columns 
            WHERE table_name = 'properties'
        `);
        const colNames = columns.map(c => c.column_name);
        
        console.log("Adding missing columns to properties...");
        const toAdd = [
            { name: 'agency_id', type: 'UUID' },
            { name: 'owner_id', type: 'UUID' },
            { name: 'fraud_score', type: 'NUMERIC DEFAULT 0' },
            { name: 'fraud_flags', type: 'JSONB DEFAULT \'[]\'' }
        ];

        for (const col of toAdd) {
            if (!colNames.includes(col.name)) {
                await pool.query(`ALTER TABLE properties ADD COLUMN ${col.name} ${col.type}`);
                console.log(`Added column ${col.name}`);
            }
        }
        
        console.log("Schema migration complete!");
    });
    process.exit();
}

migrateSchema().catch(err => {
    console.error("FATAL:", err);
    process.exit(1);
});
