const { Pool } = require('pg');
require('dotenv').config({ path: '/Users/mmtsmacbook/Documents/propabridge-backend/api-gateway/.env' });

const pool = new Pool({
    host: process.env.DB_HOST,
    port: process.env.DB_PORT,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
});

async function run() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS proposals (
            id SERIAL PRIMARY KEY,
            lead_id VARCHAR(50),
            property_id VARCHAR(50),
            status VARCHAR(50) DEFAULT 'draft',
            created_at TIMESTAMP DEFAULT NOW()
        );
    `);
    console.log("proposals table created.");
    await pool.end();
}

run().catch(console.error);
