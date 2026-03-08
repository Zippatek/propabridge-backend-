const { Pool } = require('pg');
require('dotenv').config();

const pool = new Pool({
    host: process.env.DB_HOST,
    port: process.env.DB_PORT,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    ssl: { rejectUnauthorized: false } // Typical for Cloud SQL connections
});

const testConnection = async () => {
    try {
        const client = await pool.connect();
        console.log('Successfully connected to the live PostgreSQL database.');
        client.release();
    } catch (err) {
        console.error('Error connecting to the live database:', err.stack);
    }
};

module.exports = { pool, testConnection };
