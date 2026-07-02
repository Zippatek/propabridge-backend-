const { Pool } = require('pg');

const pool = new Pool({
  host: '127.0.0.1',
  port: 5433,
  user: 'propabridge_user',
  password: 'm4o.q-J%C1t-2`vM',
  database: 'propabridge_db',
});

async function main() {
  const res = await pool.query("SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'agency_members'");
  console.log('agency_members schema:', res.rows);
  const res2 = await pool.query("SELECT * FROM agency_members WHERE agency_id = 'ea5cbdb3-aa15-48d2-be68-0c6dea580fbd'");
  console.log('members:', res2.rows);
  await pool.end();
}

main().catch(console.error);
