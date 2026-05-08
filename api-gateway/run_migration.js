const { Pool } = require('pg');

const pool = new Pool({
  host: '34.140.216.248',
  port: 5432,
  user: 'propabridge_user',
  password: 'm4o.q-J%C1t-2`vM',
  database: 'propabridge_db',
  ssl: { rejectUnauthorized: false },
});

async function run() {
  try {
    console.log('Connecting to DB at 34.140.216.248...');
    const client = await pool.connect();
    console.log('Connected! Running migration...');
    
    await client.query(`
      ALTER TABLE users 
      ADD COLUMN IF NOT EXISTS password_hash VARCHAR(255),
      ADD COLUMN IF NOT EXISTS kyc_status VARCHAR(50) DEFAULT 'pending',
      ADD COLUMN IF NOT EXISTS role VARCHAR(50) DEFAULT 'buyer';
    `);
    
    console.log('Migration successful: Added password_hash, kyc_status, and role to users table.');
    client.release();
  } catch (err) {
    console.error('Migration failed:', err.message);
  } finally {
    await pool.end();
  }
}

run();
