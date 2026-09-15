const { Pool } = require('pg');
const pool = new Pool({
  host: '34.172.235.60',
  port: 5432,
  user: 'propabridge_user',
  password: 'm4o.q-J%C1t-2`vM',
  database: 'propabridge_db'
});
async function run() {
  const res = await pool.query("SELECT DISTINCT app_name FROM events LIMIT 1");
  console.log(res.rows);
  process.exit(0);
}
run();
