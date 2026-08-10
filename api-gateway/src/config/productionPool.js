const { Pool } = require('pg');

let productionPool = null;
let initPromise = null;

function isPromotionEnabled() {
    return process.env.ENABLE_LISTING_PROMOTION === 'true';
}

function buildProductionPoolOptions() {
    const user = process.env.PROD_DB_USER || process.env.DB_USER;
    const password =
        process.env.PROD_DB_PASS ||
        process.env.PROD_DB_PASSWORD ||
        process.env.DB_PASS ||
        process.env.DB_PASSWORD;
    const database = process.env.PROD_DB_NAME || 'propabridge_db';

    if (!user || !password || !database) {
        return null;
    }

    const base = {
        user,
        password,
        database,
        connectionTimeoutMillis: parseInt(process.env.DB_CONNECT_TIMEOUT_MS || '15000', 10),
        max: 5,
        idleTimeoutMillis: 30000,
    };

    const unixSocket = (process.env.PROD_INSTANCE_UNIX_SOCKET || '').trim();
    if (unixSocket) {
        return { ...base, host: unixSocket };
    }

    const instanceName = (process.env.PROD_INSTANCE_CONNECTION_NAME || '').trim();
    if (instanceName) {
        return { ...base, host: `/cloudsql/${instanceName}` };
    }

    const host = (process.env.PROD_DB_HOST || '').trim();
    if (host) {
        return {
            ...base,
            host,
            port: parseInt(process.env.PROD_DB_PORT || '5432', 10),
            ssl: { rejectUnauthorized: false },
        };
    }

    return null;
}

async function getProductionPool() {
    if (!isPromotionEnabled()) {
        throw new Error('Listing promotion is not enabled on this service (ENABLE_LISTING_PROMOTION)');
    }

    if (productionPool) return productionPool;

    if (!initPromise) {
        initPromise = (async () => {
            const options = buildProductionPoolOptions();
            if (!options) {
                throw new Error(
                    'Production database credentials not configured (PROD_DB_* or PROD_INSTANCE_CONNECTION_NAME)'
                );
            }

            const pool = new Pool(options);
            const client = await pool.connect();
            try {
                await client.query('SELECT 1');
            } finally {
                client.release();
            }

            console.log('[DB] Production pool verified for listing promotion.');
            productionPool = pool;
            return pool;
        })().catch((err) => {
            initPromise = null;
            throw err;
        });
    }

    return initPromise;
}

module.exports = { getProductionPool, isPromotionEnabled };
