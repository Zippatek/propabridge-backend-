const { pool } = require('./backend/api-gateway/src/config/database');

async function checkData() {
  try {
    const result = await pool.query('SELECT id, title, images, cover_image_url FROM properties LIMIT 5');
    console.log(JSON.stringify(result.rows, null, 2));
  } catch (err) {
    console.error(err);
  } finally {
    process.exit();
  }
}

checkData();
