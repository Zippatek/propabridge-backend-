const { pool } = require('./config/database');
async function run() {
    try {
        const res = await pool.query('SELECT id, title, slug FROM properties ORDER BY created_at DESC LIMIT 10;');
        console.log("PROPERTIES:");
        console.table(res.rows);
        
        const res2 = await pool.query('SELECT id, title, status FROM pending_listings WHERE status = $1 ORDER BY created_at DESC LIMIT 5;', ['approved']);
        console.log("APPROVED PENDING LISTINGS:");
        console.table(res2.rows);
    } catch (e) {
        console.error('ERROR:', e.message);
    } finally {
        process.exit();
    }
}
run();
