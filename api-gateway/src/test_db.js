const { pool } = require('./config/database');
async function run() {
    try {
        const res = await pool.query('SELECT id, title, slug, created_at FROM properties ORDER BY created_at DESC LIMIT 5;');
        console.table(res.rows);
        
        const res2 = await pool.query('SELECT id, name, phone, photos, title FROM pending_listings WHERE status = $1 ORDER BY created_at DESC LIMIT 5;', ['approved']);
        console.log("Approved pending listings:");
        console.table(res2.rows.map(r => ({id: r.id, title: r.title})));
    } catch (e) {
        console.error(e.message);
    } finally {
        process.exit();
    }
}
run();
