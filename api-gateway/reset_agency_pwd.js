const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

const pool = new Pool({
  host: '127.0.0.1',
  port: 5433,
  user: 'propabridge_user',
  password: 'm4o.q-J%C1t-2`vM',
  database: 'propabridge_db',
});

async function main() {
  const email = 'partnerships@sitesandlifestyle.com';
  const newPassword = 'Password123!';
  const hashedPassword = await bcrypt.hash(newPassword, 10);
  
  const res = await pool.query('UPDATE agencies SET password_hash = $1 WHERE email = $2 RETURNING id, email', [hashedPassword, email]);
  
  if (res.rowCount > 0) {
    console.log(`Password reset for agency ${res.rows[0].email} to: ${newPassword}`);
  } else {
    console.log('Agency not found.');
  }
  
  await pool.end();
}

main().catch(console.error);
