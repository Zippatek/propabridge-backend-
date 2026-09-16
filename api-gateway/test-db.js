const { Pool } = require('pg');
const pool = new Pool({
  host: process.env.DB_HOST || '34.172.235.60',
  port: process.env.DB_PORT || 5432,
  user: process.env.DB_USER || 'propabridge_user',
  password: process.env.DB_PASSWORD || 'm4o.q-J%C1t-2`vM',
  database: process.env.DB_NAME || 'propabridge_db'
});
async function test() {
  const { rows } = await pool.query(
    `SELECT p.property_id, p.title, p.verification_status, lv.construction_status 
     FROM properties p 
     LEFT JOIN listing_verifications lv ON lv.listing_id::text = p.property_id::text 
     WHERE p.slug LIKE '4-bedroom-terrace-duple%' LIMIT 1`
  );
  console.log('Result:', rows);
  process.exit(0);
}
test().catch(console.error);
