const { pool } = require('./src/config/database');
require('dotenv').config();

async function check() {
    const client = await pool.connect();
    try {
        const { rows } = await client.query('SELECT DISTINCT property_type FROM properties LIMIT 20');
        console.log('Unique property types:', rows.map(r => r.property_type));
    } finally {
        client.release();
        pool.end();
    }
}
check();
