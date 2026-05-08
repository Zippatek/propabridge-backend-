require('dotenv').config({ path: __dirname + '/.env' });
const { pool } = require('./src/config/database.js');

async function check() {
    try {
        console.log('Connecting to database...');
        const client = await pool.connect();
        const res = await client.query('SELECT property_id, title FROM properties;');
        console.log(`\n=== Verification Results ===`);
        console.log(`Total properties currently in the database: ${res.rowCount}`);
        console.log(`\nProperty List:`);
        res.rows.forEach(r => console.log(`[${r.property_id}] ${r.title}`));
        client.release();
    } catch (e) {
        console.error('Error connecting to DB:', e.message);
    } finally {
        pool.end();
    }
}
check();
