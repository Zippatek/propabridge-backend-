require('dotenv').config({ path: './.env' });
const { Pool } = require('pg');
const pool = new Pool({
    host: process.env.DB_HOST,
    port: process.env.DB_PORT,
    user: process.env.DB_USER,
    password: process.env.DB_PASS,
    database: process.env.DB_NAME,
    ssl: { rejectUnauthorized: false }
});

async function check() {
    const res = await pool.query("SELECT details->>'external_property_id' as pid, city FROM properties ORDER BY city, id;");
    console.log(JSON.stringify(res.rows, null, 2));
    await pool.end();
}
check();
