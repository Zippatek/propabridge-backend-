const { Pool } = require('pg');
require('dotenv').config();

let pool;
let isMock = false;

/**
 * Propabridge PostgreSQL connection — property-db-instance (Cloud SQL)
 *
 * Connection strategy (in priority order):
 *   1. INSTANCE_UNIX_SOCKET — Cloud Run native connection via Cloud SQL Auth proxy
 *      socket path: /cloudsql/PROJECT:REGION:INSTANCE
 *   2. DB_HOST (non-localhost) — public IP with SSL for staging/local dev
 *   3. Mock DB — fallback when no credentials provided at all
 */

const hasCredentials = process.env.DB_USER && process.env.DB_NAME && process.env.DB_PASS;
const unixSocket = (process.env.INSTANCE_UNIX_SOCKET || '').trim();
const dbHost = (process.env.DB_HOST || '').trim();

if (hasCredentials && unixSocket) {
    // Cloud Run → Cloud SQL via Unix socket (preferred in production)
    pool = new Pool({
        user: process.env.DB_USER,
        password: process.env.DB_PASS || process.env.DB_PASSWORD,
        database: process.env.DB_NAME,
        host: unixSocket,
        port: 5432,
    });
    console.log('✅ Database connecting via Cloud SQL Unix socket');
} else if (hasCredentials && dbHost && !['localhost', '127.0.0.1', ''].includes(dbHost)) {
    // Local dev or external IP with SSL
    pool = new Pool({
        host: dbHost,
        port: parseInt(process.env.DB_PORT) || 5432,
        user: process.env.DB_USER,
        password: process.env.DB_PASS || process.env.DB_PASSWORD,
        database: process.env.DB_NAME,
        ssl: { rejectUnauthorized: false },
        connectionTimeoutMillis: 10_000,
    });
    console.log(`✅ Database connecting via ${dbHost} (SSL)`);
} else {
    console.warn('⚠️  Database credentials missing — using in-memory mock database.');
    isMock = true;

    pool = {
        query: (text, params) => {
            console.log(`[Mock DB] ${text.substring(0, 80)}`);
            if (text.toLowerCase().startsWith('select')) {
                return Promise.resolve({
                    rows: [],
                    rowCount: 0,
                });
            }
            return Promise.resolve({ rows: [{ id: 'mock-id' }], rowCount: 1 });
        },
        connect: () => Promise.resolve({
            query: (text, params) => {
                if (text.toLowerCase().startsWith('select')) {
                    return Promise.resolve({ rows: [], rowCount: 0 });
                }
                return Promise.resolve({ rows: [{ id: 'mock-id' }], rowCount: 1 });
            },
            release: () => {},
        }),
        on: () => {},
    };
}

const testConnection = async () => {
    if (isMock) return;
    try {
        const client = await pool.connect();
        await client.query('SELECT 1');
        client.release();
        console.log('✅ Database connection verified');
    } catch (err) {
        console.error('❌ Database connection failed:', err.message);
    }
};

const closePool = async () => {
    if (isMock || !pool) return;
    try {
        await pool.end();
        console.log('PostgreSQL pool has ended.');
    } catch (err) {
        console.error('Error closing PostgreSQL pool:', err.stack);
    }
};

module.exports = { pool, testConnection, isMock, closePool };
