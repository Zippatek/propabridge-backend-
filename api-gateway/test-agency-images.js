const { Pool } = require('pg');
const pool = new Pool({ connectionString: 'postgres://postgres:password@localhost:5433/propabridge_prod' });

async function run() {
  const { rows } = await pool.query(`SELECT id, details->'images' as raw_images FROM properties WHERE agency_id IS NOT NULL LIMIT 5`);
  console.log('raw:', rows);
  
  const { rows: media } = await pool.query(`SELECT * FROM property_media LIMIT 5`);
  console.log('media:', media);
  process.exit(0);
}
run();
