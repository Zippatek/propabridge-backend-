const { pool } = require('./src/config/database');
async function clear() {
  await pool.query("UPDATE verification_orders SET report = NULL, status = 'in_progress', verified_at = NULL WHERE public_id = 'VO-220DA901'");
  console.log('Cleared report VO-220DA901');
  process.exit(0);
}
clear().catch(console.error);
