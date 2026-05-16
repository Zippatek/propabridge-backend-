const { pool } = require('../src/config/database');
async function run() {
    try {
        const query = `
            UPDATE property_media 
            SET url = regexp_replace(url, '^\\((.*),\\d+\\)$', '\\1') 
            WHERE url LIKE '(http%)'
        `;
        const result = await pool.query(query);
        console.log('Fixed property_media rows:', result.rowCount);
    } catch (err) {
        console.error(err);
    } finally {
        process.exit(0);
    }
}
run();
