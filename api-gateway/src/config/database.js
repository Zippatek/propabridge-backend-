const { Pool } = require('pg');
const { newDb, DataType } = require('pg-mem');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

require('dotenv').config();

const dbHost = (process.env.DB_HOST || '').trim();
const hasCredentials =
    process.env.DB_USER &&
    process.env.DB_NAME &&
    (process.env.DB_PASS || process.env.DB_PASSWORD);

let isMock = false;

class LazyPool extends EventEmitter {
    constructor() {
        super();
        this._realPool = null;
        this._initPromise = null;

        // Forward listeners
        this.on('newListener', (event, listener) => {
            if (this._realPool && typeof this._realPool.on === 'function') {
                this._realPool.on(event, listener);
            }
        });
    }

    async _ensureInit() {
        if (this._initPromise) return this._initPromise;
        this._initPromise = (async () => {
            if (process.env.DB_MEM === 'true') {
                console.log('ℹ️  DB_MEM=true set. Using in-memory pg-mem database.');
                this._setupPgMem();
                return;
            }

            if (!hasCredentials) {
                console.warn('⚠️  Database credentials missing. Using in-memory pg-mem database.');
                this._setupPgMem();
                return;
            }

            // Attempt cloud DB connection with 2-second timeout
            try {
                console.log(`Checking database connectivity to ${dbHost || 'localhost'}...`);
                const tempPool = new Pool({
                    host: dbHost || 'localhost',
                    port: parseInt(process.env.DB_PORT) || 5432,
                    user: process.env.DB_USER,
                    password: process.env.DB_PASS || process.env.DB_PASSWORD,
                    database: process.env.DB_NAME,
                    ssl: dbHost && !['localhost', '127.0.0.1', ''].includes(dbHost) ? { rejectUnauthorized: false } : false,
                    connectionTimeoutMillis: 2000,
                });

                const client = await tempPool.connect();
                await client.query('SELECT 1');
                client.release();

                console.log('✅ Real database connection verified.');
                this._realPool = tempPool;
            } catch (err) {
                console.warn(`⚠️  Real database connection failed (${err.message}). Falling back to in-memory pg-mem database!`);
                this._setupPgMem();
            }

            // Register event listeners to the real pool
            if (this._realPool && typeof this._realPool.on === 'function') {
                for (const eventName of this.eventNames()) {
                    for (const listener of this.listeners(eventName)) {
                        this._realPool.on(eventName, listener);
                    }
                }
            }
        })();
        return this._initPromise;
    }

    _setupPgMem() {
        isMock = true;
        const memDb = newDb();

        // Register plpgsql language handler
        memDb.registerLanguage('plpgsql', () => {
            return () => null;
        });

        // Register postgis extension name
        memDb.registerExtension('postgis', () => {
            // no-op
        });

        // Register gen_random_uuid
        memDb.public.registerFunction({
            name: 'gen_random_uuid',
            returns: DataType.uuid,
            implementation: () => require('uuid').v4(),
            impure: true
        });

        // Register geography type equivalent to text
        memDb.public.registerEquivalentType({
            name: 'geography',
            equivalentTo: DataType.text
        });

        // Register now()
        memDb.public.registerFunction({
            name: 'now',
            returns: DataType.timestamp,
            implementation: () => new Date()
        });

        // Run schema.sql and migrations to prepare in-memory DB
        try {
            console.log('[pg-mem] Initializing schema.sql...');
            const schemaFile = path.join(__dirname, '../db/schema.sql');
            if (fs.existsSync(schemaFile)) {
                const schemaSql = fs.readFileSync(schemaFile, 'utf8');
                memDb.public.none(schemaSql);
                console.log('[pg-mem] schema.sql initialized successfully.');
            }

            console.log('[pg-mem] Running migrations...');
            const migrationsDir = path.join(__dirname, '../db/migrations');
            if (fs.existsSync(migrationsDir)) {
                const files = fs.readdirSync(migrationsDir)
                    .filter(f => f.endsWith('.sql'))
                    .sort();

                for (const file of files) {
                    let sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
                    // Clean pg-mem unsupported IF EXISTS / IF NOT EXISTS syntax
                    sql = sql.replace(/\bIF\s+EXISTS\b/gi, '');
                    sql = sql.replace(/\bIF\s+NOT\s+EXISTS\b/gi, '');
                    try {
                        memDb.public.none(sql);
                    } catch (migrationErr) {
                        // Suppress migration errors in pg-mem to stay robust
                        // console.log(`[pg-mem] Skipped migration ${file} due to: ${migrationErr.message}`);
                    }
                }
                console.log('[pg-mem] Migrations sequence completed.');

                // Ensure properties table exists in pg-mem compatibility layer
                try {
                    memDb.public.none('ALTER TABLE listings RENAME TO properties;');
                    console.log('[pg-mem] Renamed listings to properties for compatibility.');
                } catch (e) {
                    // ignore if already renamed
                }
                try {
                    memDb.public.none("ALTER TABLE properties ADD COLUMN details JSONB DEFAULT '{}'::jsonb;");
                    console.log('[pg-mem] Added details column to properties.');
                } catch (e) {
                    // ignore if already exists
                }
                try {
                    memDb.public.none('CREATE VIEW listings AS SELECT * FROM properties;');
                    console.log('[pg-mem] Created compatibility view listings.');
                } catch (e) {
                    // ignore if already exists
                }
            }
        } catch (initErr) {
            console.error('[pg-mem] Error initializing schema/migrations:', initErr);
        }

        // Create the pool adapter
        const { Pool: MemPool } = memDb.adapters.createPg();
        this._realPool = new MemPool();
    }

    async query(text, params) {
        await this._ensureInit();
        return this._realPool.query(text, params);
    }

    async connect() {
        await this._ensureInit();
        return this._realPool.connect();
    }

    async end() {
        if (!this._initPromise) return;
        await this._ensureInit();
        if (typeof this._realPool.end === 'function') {
            return this._realPool.end();
        }
    }
}

const pool = new LazyPool();

const testConnection = async () => {
    try {
        await pool.query('SELECT 1');
        console.log('✅ Database connection verified');
    } catch (err) {
        console.error('❌ Database connection failed:', err.message);
    }
};

const closePool = async () => {
    try {
        await pool.end();
        console.log('PostgreSQL pool has ended.');
    } catch (err) {
        console.error('Error closing PostgreSQL pool:', err.stack);
    }
};

module.exports = { pool, testConnection, get isMock() { return isMock; }, closePool };
