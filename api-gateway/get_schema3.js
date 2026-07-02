const { Pool } = require('pg');

const pool = new Pool({
  host: '127.0.0.1',
  port: 5433,
  user: 'propabridge_user',
  password: 'm4o.q-J%C1t-2`vM',
  database: 'propabridge_db',
});

async function main() {
  const res = await pool.query("SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'agencies'");
  console.log('agencies schema:', res.rows);
  await pool.end();
}

main().catch(console.error);
