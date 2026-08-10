const { pool } = require('./src/config/database');

pool.query('SELECT * FROM properties ORDER BY created_at ASC')
    .then(res => {
        const fs = require('fs');
        fs.writeFileSync('listings_dump.json', JSON.stringify(res.rows, null, 2));
        console.log('Done. Written to listings_dump.json. Total rows:', res.rowCount);
        process.exit(0);
    })
    .catch(err => {
        console.error('Error:', err.message);
        process.exit(1);
    });
