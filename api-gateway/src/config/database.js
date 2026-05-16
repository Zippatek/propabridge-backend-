const { Pool } = require('pg');
require('dotenv').config();

let pool;
let isMock = false;

const hasCredentials =
    process.env.DB_USER &&
    process.env.DB_NAME &&
    (process.env.DB_PASS || process.env.DB_PASSWORD);
const unixSocket = (process.env.INSTANCE_UNIX_SOCKET || '').trim();
const dbHost = (process.env.DB_HOST || '').trim();

if (hasCredentials && unixSocket) {
    pool = new Pool({
        user: process.env.DB_USER,
        password: process.env.DB_PASS || process.env.DB_PASSWORD,
        database: process.env.DB_NAME,
        host: unixSocket,
        port: 5432,
    });
    console.log('✅ Database connecting via Cloud SQL Unix socket');

} else if (hasCredentials && dbHost && !['localhost', '127.0.0.1', ''].includes(dbHost)) {
    pool = new Pool({
        host: dbHost,
        port: parseInt(process.env.DB_PORT) || 5432,
        user: process.env.DB_USER,
        password: process.env.DB_PASS || process.env.DB_PASSWORD,
        database: process.env.DB_NAME,
        ssl: { rejectUnauthorized: false },
        connectionTimeoutMillis: 20000,
    });
    console.log(`✅ Database connecting via ${dbHost} (SSL)`);

} else if (hasCredentials) {
    pool = new Pool({
        host: dbHost || 'localhost',
        port: parseInt(process.env.DB_PORT) || 5432,
        user: process.env.DB_USER,
        password: process.env.DB_PASS || process.env.DB_PASSWORD,
        database: process.env.DB_NAME,
    });
    console.log('✅ Database connecting locally (no SSL)');

} else {
    console.warn('⚠️  Database credentials missing or unreachable — using in-memory mock database.');
    isMock = true;

    pool = {
        query: (text, params) => {
            console.log(`[Mock DB] ${text.substring(0, 80)}`);
            if (text.toLowerCase().includes('from properties')) {
                // Return dummy property rows for UI testing
                return Promise.resolve({
                    rows: [
                        {
                            id: 'mock-1',
                            property_id: 'PB-LUX-001',
                            title: 'Luxury Waterfront Villa',
                            price: '₦250,000,000',
                            location: 'Banana Island, Lagos',
                            neighbourhood: 'Banana Island',
                            bedrooms: '5',
                            bathrooms: '6',
                            images: ['https://images.unsplash.com/photo-1613490493576-7fde63acd811?auto=format&fit=crop&q=80&w=800'],
                            featured: true,
                            verified: true
                        },
                        {
                            id: 'mock-2',
                            property_id: 'PB-LUX-002',
                            title: 'Modern Terrace Duplex',
                            price: '₦120,000,000',
                            location: 'Lekki Phase 1, Lagos',
                            neighbourhood: 'Lekki Phase 1',
                            bedrooms: '4',
                            bathrooms: '4',
                            images: ['https://images.unsplash.com/photo-1600596542815-ffad4c1539a9?auto=format&fit=crop&q=80&w=800'],
                            featured: false,
                            verified: true
                        }
                    ],
                    rowCount: 2
                });
            }
            if (text.toLowerCase().includes('from property_media')) {
                return Promise.resolve({
                    rows: [
                        { property_id: 'mock-1', url: 'https://images.unsplash.com/photo-1613490493576-7fde63acd811?auto=format&fit=crop&q=80&w=800' },
                        { property_id: 'mock-2', url: 'https://images.unsplash.com/photo-1600596542815-ffad4c1539a9?auto=format&fit=crop&q=80&w=800' }
                    ],
                    rowCount: 2
                });
            }
            if (text.toLowerCase().startsWith('select')) {
                return Promise.resolve({ rows: [], rowCount: 0 });
            }
            return Promise.resolve({ rows: [{ id: 'mock-id' }], rowCount: 1 });
        },
        connect: () => Promise.resolve({
            query: (text, params) => pool.query(text, params),
            release: () => {},
        }),
        end: () => Promise.resolve(),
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
    if (isMock || !pool || typeof pool.end !== 'function') return;
    try {
        await pool.end();
        console.log('PostgreSQL pool has ended.');
    } catch (err) {
        console.error('Error closing PostgreSQL pool:', err.stack);
    }
};

module.exports = { pool, testConnection, isMock, closePool };
