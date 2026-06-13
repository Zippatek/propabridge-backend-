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
                    
                    // Clean pg-mem unsupported syntax
                    // Replace GEOGRAPHY(...) and GEOMETRY(...) with TEXT
                    sql = sql.replace(/\bGEOGRAPHY\s*\([^)]*\)/gi, 'TEXT');
                    sql = sql.replace(/\bGEOMETRY\s*\([^)]*\)/gi, 'TEXT');
                    
                    // 1. Strip comments
                    let cleanSql = sql.replace(/--.*$/gm, '');
                    cleanSql = cleanSql.replace(/\/\*[\s\S]*?\*\//g, '');

                    // 2. Split by semicolon, respecting single/double/dollar quotes
                    const statements = [];
                    let current = '';
                    let inQuote = false;
                    let quoteChar = null;
                    let inDollarQuote = false;
                    let dollarTag = null;

                    for (let i = 0; i < cleanSql.length; i++) {
                        const char = cleanSql[i];
                        
                        if (inDollarQuote) {
                            current += char;
                            if (char === '$' && cleanSql.slice(i - dollarTag.length + 1, i + 1) === dollarTag) {
                                inDollarQuote = false;
                                dollarTag = null;
                            }
                        } else if (inQuote) {
                            current += char;
                            if (char === quoteChar) {
                                if (cleanSql[i - 1] !== '\\') {
                                    inQuote = false;
                                    quoteChar = null;
                                }
                            }
                        } else {
                            if (char === '\'' || char === '"') {
                                inQuote = true;
                                quoteChar = char;
                                current += char;
                            } else if (char === '$' && cleanSql.slice(i).match(/^\$[a-zA-Z_0-9]*\$/)) {
                                const match = cleanSql.slice(i).match(/^\$[a-zA-Z_0-9]*\$/)[0];
                                inDollarQuote = true;
                                dollarTag = match;
                                current += match;
                                i += match.length - 1;
                            } else if (char === ';') {
                                statements.push(current.trim());
                                current = '';
                            } else {
                                current += char;
                            }
                        }
                    }
                    if (current.trim()) {
                        statements.push(current.trim());
                    }

                    // 3. Execute each statement
                    for (let stmt of statements) {
                        if (!stmt) continue;
                        
                        // Clean USING GIST (pg-mem doesn't support GIST indices)
                        stmt = stmt.replace(/\bUSING\s+GIST\b/gi, '');
                        // Strip IF EXISTS / IF NOT EXISTS since pg-mem fails on column-level checks
                        stmt = stmt.replace(/\bIF\s+EXISTS\b/gi, '');
                        stmt = stmt.replace(/\bIF\s+NOT\s+EXISTS\b/gi, '');

                        try {
                            memDb.public.none(stmt);
                        } catch (stmtErr) {
                            const msg = stmtErr.message.toLowerCase();
                            // Skip common idempotent/safe database execution errors
                            if (
                                msg.includes('already exists') ||
                                msg.includes('duplicate key') ||
                                msg.includes('duplicate column') ||
                                msg.includes('does not exist')
                            ) {
                                continue;
                            }
                            console.log(`[pg-mem] Warning: skipped statement in ${file} due to: ${stmtErr.message}`);
                        }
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

                // Compatibility layer for migrations that fail/skip in pg-mem
                try {
                    memDb.public.none('CREATE TABLE developers (id UUID PRIMARY KEY, name VARCHAR(255), slug VARCHAR(255), created_at TIMESTAMPTZ, updated_at TIMESTAMPTZ);');
                    console.log('[pg-mem] Created developers table.');
                } catch (e) {
                    // ignore
                }
                try {
                    memDb.public.none('ALTER TABLE listing_verifications ADD COLUMN trust_score INTEGER;');
                    console.log('[pg-mem] Added trust_score column.');
                } catch (e) {
                    // ignore
                }
                try {
                    memDb.public.none('ALTER TABLE listing_verifications ADD COLUMN trust_score_band VARCHAR;');
                    console.log('[pg-mem] Added trust_score_band column.');
                } catch (e) {
                    // ignore
                }
                try {
                    memDb.public.none('ALTER TABLE listing_verifications ADD COLUMN trust_score_breakdown JSONB;');
                    console.log('[pg-mem] Added trust_score_breakdown column.');
                } catch (e) {
                    // ignore
                }
                try {
                    memDb.public.none('ALTER TABLE listing_verifications ADD COLUMN trust_score_computed_at TIMESTAMP;');
                    console.log('[pg-mem] Added trust_score_computed_at column.');
                } catch (e) {
                    // ignore
                }
                try {
                    memDb.public.none(`
                        CREATE TABLE IF NOT EXISTS commissions (
                            id                  UUID PRIMARY KEY,
                            agency_id           UUID NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
                            lead_id             VARCHAR REFERENCES leads(id) ON DELETE SET NULL,
                            property_id         VARCHAR,
                            property_title      VARCHAR,
                            buyer_name          VARCHAR,
                            sale_price_ngn      NUMERIC NOT NULL,
                            commission_rate     NUMERIC NOT NULL,
                            commission_ngn      NUMERIC NOT NULL,
                            status              VARCHAR NOT NULL DEFAULT 'pending',
                            closing_date        TIMESTAMP,
                            paid_at             TIMESTAMP,
                            payout_reference    VARCHAR,
                            notes               TEXT,
                            created_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                            updated_at          TIMESTAMP
                        );
                    `);
                    console.log('[pg-mem] Created commissions table.');
                } catch (e) {
                    // ignore
                }
                try {
                    memDb.public.none('ALTER TABLE properties ADD COLUMN neighborhood VARCHAR;');
                    console.log('[pg-mem] Added neighborhood column to properties.');
                } catch (e) {
                    // ignore
                }
                try {
                    memDb.public.none('ALTER TABLE properties ADD COLUMN previous_price VARCHAR;');
                    console.log('[pg-mem] Added previous_price column to properties.');
                } catch (e) {
                    // ignore
                }
                try {
                    memDb.public.none('ALTER TABLE properties ADD COLUMN cover_image_url VARCHAR;');
                    console.log('[pg-mem] Added cover_image_url column to properties.');
                } catch (e) {
                    // ignore
                }
                try {
                    memDb.public.none('ALTER TABLE properties ADD COLUMN developer_id UUID;');
                    console.log('[pg-mem] Added developer_id column to properties.');
                } catch (e) {
                    // ignore
                }
                try {
                    memDb.public.none('ALTER TABLE properties ADD COLUMN units_available INTEGER;');
                    console.log('[pg-mem] Added units_available column to properties.');
                } catch (e) {
                    // ignore
                }
                try {
                    memDb.public.none('ALTER TABLE properties ADD COLUMN agency_id UUID;');
                    console.log('[pg-mem] Added agency_id column to properties.');
                } catch (e) {
                    // ignore
                }
                try {
                    memDb.public.none('ALTER TABLE properties ADD COLUMN is_land BOOLEAN DEFAULT FALSE;');
                    console.log('[pg-mem] Added is_land column to properties.');
                } catch (e) {
                    // ignore
                }
                try {
                    memDb.public.none('ALTER TABLE properties ADD COLUMN has_site_plan BOOLEAN DEFAULT FALSE;');
                    console.log('[pg-mem] Added has_site_plan column to properties.');
                } catch (e) {
                    // ignore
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
