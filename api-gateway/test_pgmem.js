const { newDb } = require('pg-mem');
const db = newDb();
const { Pool } = db.adapters.createPg();
const pool = new Pool();
console.log('connect:', typeof pool.connect);
console.log('query:', typeof pool.query);
