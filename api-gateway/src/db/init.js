const fs = require('fs');
const path = require('path');
const { pool } = require('../config/database');

const initializeDatabase = async () => {
    const schemaPath = path.join(__dirname, 'schema.sql');

    let schemaSQL;
    try {
        schemaSQL = fs.readFileSync(schemaPath, 'utf8');
    } catch (error) {
        console.error('Failed to read schema.sql file:', error);
        process.exit(1);
    }

    const client = await pool.connect();

    try {
        console.log('Starting database initialization...');

        await client.query('BEGIN');

        await client.query(schemaSQL);

        await client.query('COMMIT');

        console.log('Database schema successfully initialized.');
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Database initialization failed:', error);
        process.exit(1);
    } finally {
        client.release();
        // Close the pool since this is a standalone script
        await pool.end();
    }
};

initializeDatabase();
