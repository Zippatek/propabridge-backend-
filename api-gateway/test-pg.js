const { Pool } = require('pg');
const pool = new Pool({
  host: '34.172.235.60',
  port: 5432,
  user: 'propabridge_user',
  password: 'm4o.q-J%C1t-2`vM',
  database: 'propabridge_db'
});
async function run() {
  try {
    const { rows } = await pool.query("SELECT id, title, status FROM listings WHERE title ILIKE '%Dawaki%' LIMIT 5");
    console.log(JSON.stringify(rows, null, 2));
  } catch (e) {
    console.error(e);
  } finally {
    process.exit(0);
  }
}
run();
