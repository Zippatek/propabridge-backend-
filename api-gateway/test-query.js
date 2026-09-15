const { pool } = require('./src/config/database.js');
async function run() {
  try {
    const { rows } = await pool.query("SELECT id, title, agent_name, status FROM listings WHERE title ILIKE '%Dawaki%' LIMIT 5");
    console.log(JSON.stringify(rows, null, 2));
  } catch (e) {
    console.error(e);
  } finally {
    process.exit(0);
  }
}
run();
