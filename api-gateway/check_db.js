require('dotenv').config({ path: '/Users/mmtsmacbook/Documents/propabridge-backend/api-gateway/.env' });
const { Pool } = require('pg');

const pool = new Pool({
    host: process.env.DB_HOST,
    port: process.env.DB_PORT,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
});

async function run() {
    const { rows } = await pool.query(`
        SELECT public_id, status, contact_phone, whatsapp_from, delivery_error, created_at
        FROM verification_orders 
        WHERE contact_phone LIKE '%7065348346%' OR whatsapp_from LIKE '%7065348346%'
        ORDER BY created_at DESC 
        LIMIT 5
    `);
    console.log(JSON.stringify(rows, null, 2));
    await pool.end();
}
run().catch(console.error);
