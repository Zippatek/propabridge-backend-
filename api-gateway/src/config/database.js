const { Pool } = require('pg');
const { newDb, DataType } = require('pg-mem');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

require('dotenv').config();

console.log('Database Configuration Context:', {
    DB_MEM: process.env.DB_MEM,
    NODE_ENV: process.env.NODE_ENV,
    DATABASE_URL: !!process.env.DATABASE_URL
});

const dbHost = (process.env.DB_HOST || '').trim();
const hasCredentials =
    process.env.DB_USER &&
    process.env.DB_NAME &&
    (process.env.DB_PASS || process.env.DB_PASSWORD);

let isMock = false;

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildConnectionCandidates() {
    const base = {
        user: process.env.DB_USER,
        password: process.env.DB_PASS || process.env.DB_PASSWORD,
        database: process.env.DB_NAME,
        connectionTimeoutMillis: parseInt(process.env.DB_CONNECT_TIMEOUT_MS || '15000', 10),
        max: Math.max(5, parseInt(process.env.DB_POOL_MAX || '25', 10) || 25),
        idleTimeoutMillis: 30000,
    };

    const candidates = [];
    const seen = new Set();

    const pushCandidate = (label, host, extra = {}) => {
        const key = `${host}:${extra.port || ''}`;
        if (seen.has(key)) return;
        seen.add(key);
        candidates.push({
            label,
            options: {
                ...base,
                host,
                ...(extra.port ? { port: extra.port } : {}),
                ...(Object.prototype.hasOwnProperty.call(extra, 'ssl') ? { ssl: extra.ssl } : {}),
            },
        });
    };

    const unixSocket = (process.env.INSTANCE_UNIX_SOCKET || '').trim();
    if (unixSocket) {
        pushCandidate('cloudsql-unix-socket', unixSocket);
    }

    const instanceName = (process.env.INSTANCE_CONNECTION_NAME || '').trim();
    if (instanceName) {
        pushCandidate('cloudsql-instance-name', `/cloudsql/${instanceName}`);
    }

    if (dbHost && !['localhost', '127.0.0.1', ''].includes(dbHost)) {
        pushCandidate('tcp-public', dbHost, {
            port: parseInt(process.env.DB_PORT) || 5432,
            ssl: { rejectUnauthorized: false },
        });
    }

    pushCandidate('tcp-local', dbHost || 'localhost', {
        port: parseInt(process.env.DB_PORT) || 5432,
        ssl: false,
    });

    return candidates;
}

async function createVerifiedPool() {
    const candidates = buildConnectionCandidates();
    const maxAttempts = parseInt(process.env.DB_CONNECT_RETRIES || '3', 10);
    let lastError;

    for (const { label, options } of candidates) {
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            let tempPool;
            try {
                console.log(
                    `[DB] Connecting via ${label} (attempt ${attempt}/${maxAttempts}) → ${options.host}${options.port ? `:${options.port}` : ''}`
                );
                tempPool = new Pool(options);
                const client = await tempPool.connect();
                await client.query('SELECT 1');
                client.release();
                const healthPool = new Pool({
                    ...options,
                    max: 2,
                    connectionTimeoutMillis: 2000,
                    idleTimeoutMillis: 10000,
                });
                console.log(`✅ Real database connection verified via ${label}.`);
                return { pool: tempPool, healthPool };
            } catch (err) {
                lastError = err;
                console.warn(`[DB] ${label} attempt ${attempt} failed: ${err.message}`);
                if (tempPool) {
                    await tempPool.end().catch(() => {});
                }
                if (attempt < maxAttempts) {
                    await sleep(1000 * attempt);
                }
            }
        }
    }

    throw lastError || new Error('No database connection candidates configured');
}

class LazyPool extends EventEmitter {
    constructor() {
        super();
        this._realPool = null;
        this._healthPool = null;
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
        this._initPromise = this._initializePool().catch((err) => {
            this._initPromise = null;
            throw err;
        });
        return this._initPromise;
    }

    async _initializePool() {
            if (process.env.DB_MEM === 'true') {
                if (process.env.NODE_ENV === 'production') {
                    throw new Error("PostgreSQL connection required in production. pg-mem is disabled.");
                }
                console.log('ℹ️  DB_MEM=true set. Using in-memory pg-mem database.');
                this._setupPgMem();
                return;
            }

            if (!hasCredentials) {
                if (process.env.NODE_ENV === 'production') {
                    throw new Error("PostgreSQL credentials missing in production. pg-mem fallback is disabled.");
                }
                console.warn('⚠️  Database credentials missing. Using in-memory pg-mem database.');
                this._setupPgMem();
                return;
            }

            try {
                const created = await createVerifiedPool();
                this._realPool = created.pool;
                this._healthPool = created.healthPool || null;
            } catch (err) {
                if (process.env.NODE_ENV === 'production') {
                    console.error(`❌ CRITICAL: Real database connection failed in production: ${err.message}`);
                    throw new Error(`PostgreSQL connection required in production. pg-mem fallback is disabled. Connection error: ${err.message}`);
                }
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

        // Register version()
        memDb.public.registerFunction({
            name: 'version',
            returns: DataType.text,
            implementation: () => 'pg-mem'
        });

        // Register trim(text)
        memDb.public.registerFunction({
            name: 'trim',
            args: [DataType.text],
            returns: DataType.text,
            implementation: (x) => x == null ? null : x.trim()
        });

        // Register nullif(text, text)
        memDb.public.registerFunction({
            name: 'nullif',
            args: [DataType.text, DataType.text],
            returns: DataType.text,
            implementation: (v1, v2) => v1 === v2 ? null : v1
        });

        // Register json_build_object (variadic text fallback)
        memDb.public.registerFunction({
            name: 'json_build_object',
            argsVariadic: DataType.text,
            returns: DataType.jsonb,
            implementation: (...args) => {
                const obj = {};
                for (let i = 0; i < args.length; i += 2) {
                    const key = args[i];
                    const val = args[i + 1];
                    if (key != null) {
                        obj[key] = val;
                    }
                }
                return obj;
            }
        });

        // Register 20-arg json_build_object overload for property_audits (timestamptz)
        memDb.public.registerFunction({
            name: 'json_build_object',
            args: [
                DataType.text, DataType.text,
                DataType.text, DataType.text,
                DataType.text, DataType.text,
                DataType.text, DataType.text,
                DataType.text, DataType.text,
                DataType.text, DataType.text,
                DataType.text, DataType.text,
                DataType.text, DataType.text,
                DataType.text, DataType.timestamptz,
                DataType.text, DataType.timestamptz
            ],
            returns: DataType.jsonb,
            implementation: (...args) => {
                const obj = {};
                for (let i = 0; i < args.length; i += 2) {
                    const key = args[i];
                    const val = args[i + 1];
                    if (key != null) {
                        obj[key] = val;
                    }
                }
                return obj;
            }
        });

        // Register 20-arg json_build_object overload for property_audits (timestamp)
        memDb.public.registerFunction({
            name: 'json_build_object',
            args: [
                DataType.text, DataType.text,
                DataType.text, DataType.text,
                DataType.text, DataType.text,
                DataType.text, DataType.text,
                DataType.text, DataType.text,
                DataType.text, DataType.text,
                DataType.text, DataType.text,
                DataType.text, DataType.text,
                DataType.text, DataType.timestamp,
                DataType.text, DataType.timestamp
            ],
            returns: DataType.jsonb,
            implementation: (...args) => {
                const obj = {};
                for (let i = 0; i < args.length; i += 2) {
                    const key = args[i];
                    const val = args[i + 1];
                    if (key != null) {
                        obj[key] = val;
                    }
                }
                return obj;
            }
        });

        // Register regexp_replace (3 arguments)
        memDb.public.registerFunction({
            name: 'regexp_replace',
            args: [DataType.text, DataType.text, DataType.text],
            returns: DataType.text,
            implementation: (source, pattern, replacement) => {
                if (source == null || pattern == null || replacement == null) return null;
                const regex = new RegExp(pattern);
                return source.replace(regex, replacement);
            }
        });

        // Register regexp_replace (4 arguments)
        memDb.public.registerFunction({
            name: 'regexp_replace',
            args: [DataType.text, DataType.text, DataType.text, DataType.text],
            returns: DataType.text,
            implementation: (source, pattern, replacement, flags) => {
                if (source == null || pattern == null || replacement == null) return null;
                let regexFlags = '';
                if (flags) {
                    if (flags.includes('i')) regexFlags += 'i';
                    if (flags.includes('g')) regexFlags += 'g';
                }
                const regex = new RegExp(pattern, regexFlags);
                return source.replace(regex, replacement);
            }
        });

        // Register to_timestamp
        memDb.public.registerFunction({
            name: 'to_timestamp',
            args: [DataType.text, DataType.text],
            returns: DataType.timestamptz,
            implementation: (str, format) => {
                if (!str) return null;
                const cleaned = str.trim();
                const d = new Date(cleaned);
                if (Number.isNaN(d.getTime())) {
                    const match = cleaned.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})/);
                    if (match) {
                        const [_, y, m, day, h, min] = match;
                        return new Date(Date.UTC(parseInt(y), parseInt(m) - 1, parseInt(day), parseInt(h), parseInt(min)));
                    }
                    return null;
                }
                return d;
            }
        });

        // Register ~ operator in pg_catalog
        try {
            const pgCatalog = memDb.schemas.get('pg_catalog');
            pgCatalog.registerOperator({
                operator: '~',
                left: DataType.text,
                right: DataType.text,
                returns: DataType.bool,
                implementation: (left, right) => {
                    if (left == null || right == null) return null;
                    const regex = new RegExp(right);
                    return regex.test(left);
                }
            });
        } catch (opErr) {
            console.error('[pg-mem] Failed to register ~ operator:', opErr.message);
        }

        // Run schema.sql and migrations to prepare in-memory DB
        try {
            console.log('[pg-mem] Initializing schema.sql...');
            const schemaFile = path.join(__dirname, '../db/schema.sql');
            if (fs.existsSync(schemaFile)) {
                const schemaSql = fs.readFileSync(schemaFile, 'utf8');
                memDb.public.none(schemaSql);
                console.log('[pg-mem] schema.sql initialized successfully.');
                
                // Immediately align listings to properties canonical state
                try {
                    memDb.public.none('ALTER TABLE listings RENAME TO properties;');
                    memDb.public.none('CREATE VIEW listings AS SELECT * FROM properties;');
                    console.log('[pg-mem] Table listings renamed to properties, and initial compatibility view listings created.');
                } catch (renameErr) {
                    console.error('[pg-mem] Error during listings rename/view creation:', renameErr);
                }
            }

            console.log('[pg-mem] Running migrations...');
            const migrationsDir = path.join(__dirname, '../db/migrations');
            if (fs.existsSync(migrationsDir)) {
                const files = fs.readdirSync(migrationsDir)
                    .filter(f => f.endsWith('.sql'))
                    .sort();

                for (const file of files) {
                    let sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
                    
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
                    for (const stmt of statements) {
                        if (!stmt) continue;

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

                // Fallback compatibility layer for pg-mem unsupported migrations (e.g. ALTER TABLE IF EXISTS, PostGIS types)
                // 1. Table-level fallbacks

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
                    console.log('[pg-mem] Fallback: Created commissions table.');
                } catch (e) {
                    // ignore
                }

                try {
                    memDb.public.none(`
                        CREATE TABLE IF NOT EXISTS property_media (
                            id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                            property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
                            url         TEXT NOT NULL,
                            type        VARCHAR(20) DEFAULT 'image',
                            position    INTEGER DEFAULT 0,
                            created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
                        );
                    `);
                    console.log('[pg-mem] Fallback: Created property_media table.');
                } catch (e) {
                    // ignore
                }

                // Ensure listing_verifications exists and has all columns
                try {
                    memDb.public.none('CREATE TABLE IF NOT EXISTS listing_verifications (id UUID PRIMARY KEY DEFAULT gen_random_uuid());');
                } catch (e) {
                    // ignore
                }
                const verifColumns = [
                    ['listing_id', 'VARCHAR UNIQUE'],
                    ['submitted_by_agency_id', 'UUID REFERENCES agencies(id) ON DELETE SET NULL'],
                    ['submitted_by_user_id', 'UUID'],
                    ['submission_channel', "VARCHAR NOT NULL DEFAULT 'portal'"],
                    ['intent', 'VARCHAR'],
                    ['address_line', 'VARCHAR'],
                    ['city', 'VARCHAR'],
                    ['lga_or_area_council', 'VARCHAR'],
                    ['cadastral_zone', 'VARCHAR'],
                    ['plot_number', 'VARCHAR'],
                    ['plot_polygon', 'TEXT'],
                    ['centroid', 'TEXT'],
                    ['title_type', 'VARCHAR'],
                    ['title_file_no', 'VARCHAR'],
                    ['title_holder_name', 'VARCHAR'],
                    ['title_issued_date', 'DATE'],
                    ['title_issuing_authority', 'VARCHAR'],
                    ['title_chain', "JSONB DEFAULT '[]'::jsonb"],
                    ['agis_lookup_status', "VARCHAR DEFAULT 'pending'"],
                    ['property_type', 'VARCHAR'],
                    ['bedrooms', 'INTEGER'],
                    ['bathrooms', 'INTEGER'],
                    ['toilets', 'INTEGER'],
                    ['declared_plot_size_sqm', 'NUMERIC'],
                    ['built_up_area_sqm', 'NUMERIC'],
                    ['floors', 'INTEGER'],
                    ['parking_spaces', 'INTEGER'],
                    ['bq_units', 'INTEGER'],
                    ['construction_status', 'VARCHAR'],
                    ['expected_completion_date', 'DATE'],
                    ['condition', 'VARCHAR'],
                    ['asking_price_ngn', 'NUMERIC'],
                    ['currency', "VARCHAR NOT NULL DEFAULT 'NGN'"],
                    ['payment_plan', 'VARCHAR'],
                    ['installment_terms', 'JSONB'],
                    ['service_charge_ngn_per_year', 'NUMERIC'],
                    ['propabridge_commission_pct', 'NUMERIC NOT NULL DEFAULT 5.0'],
                    ['attribution_window_months', 'INTEGER NOT NULL DEFAULT 12'],
                    ['mou_id', 'UUID REFERENCES mou_records(id) ON DELETE SET NULL'],
                    ['power_supply', 'VARCHAR'],
                    ['water_supply', 'VARCHAR'],
                    ['sewage', 'VARCHAR'],
                    ['internet_ready', 'BOOLEAN'],
                    ['road_access', 'VARCHAR'],
                    ['is_estate_unit', 'BOOLEAN DEFAULT FALSE'],
                    ['estate_name', 'VARCHAR'],
                    ['estate_developer_id', 'UUID REFERENCES agencies(id) ON DELETE SET NULL'],
                    ['estate_amenities', 'TEXT[] DEFAULT ARRAY[]::TEXT[]'],
                    ['service_charge_governance', 'VARCHAR'],
                    ['selling_entity_type', 'VARCHAR'],
                    ['selling_entity_legal_name', 'VARCHAR'],
                    ['cac_rc_number', 'VARCHAR'],
                    ['cac_status_check', "VARCHAR DEFAULT 'pending'"],
                    ['directors', "JSONB DEFAULT '[]'::jsonb"],
                    ['litigation_search_status', "VARCHAR DEFAULT 'not_run'"],
                    ['inspector_id', 'UUID'],
                    ['inspection_date', 'DATE'],
                    ['inspector_gps', 'TEXT'],
                    ['inspector_gps_accuracy_m', 'NUMERIC'],
                    ['boundary_observed', 'BOOLEAN'],
                    ['neighbours_corroborate', 'BOOLEAN'],
                    ['signage_matches_developer', 'BOOLEAN'],
                    ['physical_construction_status', 'VARCHAR'],
                    ['site_red_flags', 'TEXT[] DEFAULT ARRAY[]::TEXT[]'],
                    ['inspector_summary', 'TEXT'],
                    ['agis_search_run_at', 'TIMESTAMP'],
                    ['agis_result', "VARCHAR DEFAULT 'pending'"],
                    ['court_litigation_run_at', 'TIMESTAMP'],
                    ['litigation_result', "VARCHAR DEFAULT 'pending'"],
                    ['mortgage_or_lien_status', "VARCHAR DEFAULT 'pending'"],
                    ['family_consent_status', "VARCHAR DEFAULT 'n_a'"],
                    ['imagery_source', 'VARCHAR'],
                    ['imagery_date', 'DATE'],
                    ['imagery_cloud_cover_pct', 'NUMERIC'],
                    ['detected_built_footprint_sqm', 'NUMERIC'],
                    ['footprint_delta_pct', 'NUMERIC'],
                    ['iou_with_declared_polygon', 'NUMERIC'],
                    ['roof_present', 'BOOLEAN'],
                    ['roof_completed_class', 'VARCHAR'],
                    ['geospatial_anomalies', 'TEXT[] DEFAULT ARRAY[]::TEXT[]'],
                    ['model_confidence', 'NUMERIC'],
                    ['geospatial_human_overrode', 'BOOLEAN DEFAULT FALSE'],
                    ['geospatial_override_note', 'TEXT'],
                    ['verified_by_user_id', 'UUID'],
                    ['verified_at', 'TIMESTAMP'],
                    ['rejection_reason', 'TEXT'],
                    ['created_at', 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP'],
                    ['updated_at', 'TIMESTAMP'],
                    ['trust_score', 'INTEGER'],
                    ['trust_score_band', 'VARCHAR'],
                    ['trust_score_breakdown', 'JSONB'],
                    ['trust_score_computed_at', 'TIMESTAMP']
                ];
                for (const [colName, colType] of verifColumns) {
                    try {
                        memDb.public.none(`ALTER TABLE listing_verifications ADD COLUMN IF NOT EXISTS ${colName} ${colType};`);
                    } catch (e) {
                        // ignore
                    }
                }
                console.log('[pg-mem] Fallback: Created/aligned listing_verifications table.');

                // Ensure verification_findings exists and has all columns
                try {
                    memDb.public.none('CREATE TABLE IF NOT EXISTS verification_findings (id UUID);');
                } catch (e) {
                    // ignore
                }
                const findingsCols = [
                    ['verification_id', 'UUID NOT NULL REFERENCES listing_verifications(id) ON DELETE CASCADE'],
                    ['section', 'INTEGER NOT NULL'],
                    ['code', 'VARCHAR NOT NULL'],
                    ['severity', 'VARCHAR NOT NULL'],
                    ['message', 'TEXT NOT NULL'],
                    ['payload', 'JSONB'],
                    ['state', "VARCHAR NOT NULL DEFAULT 'open'"],
                    ['resolved_by', 'UUID'],
                    ['resolved_at', 'TIMESTAMP'],
                    ['resolution_note', 'TEXT'],
                    ['created_at', 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP']
                ];
                for (const [colName, colType] of findingsCols) {
                    try {
                        memDb.public.none(`ALTER TABLE verification_findings ADD COLUMN IF NOT EXISTS ${colName} ${colType};`);
                    } catch (e) {
                        console.error(`[pg-mem] ALTER findings error for ${colName}:`, e.message);
                    }
                }
                console.log('[pg-mem] Fallback: Created/aligned verification_findings table.');

                // Ensure verification_documents exists and has all columns
                try {
                    memDb.public.none('CREATE TABLE IF NOT EXISTS verification_documents (id UUID);');
                } catch (e) {
                    // ignore
                }
                const documentsCols = [
                    ['verification_id', 'UUID NOT NULL REFERENCES listing_verifications(id) ON DELETE CASCADE'],
                    ['section', 'INTEGER NOT NULL'],
                    ['field', 'VARCHAR'],
                    ['kind', 'VARCHAR NOT NULL'],
                    ['url', 'VARCHAR NOT NULL'],
                    ['sha256', 'VARCHAR'],
                    ['uploaded_by', 'UUID'],
                    ['captured_at', 'TIMESTAMP'],
                    ['captured_lat', 'NUMERIC'],
                    ['captured_lng', 'NUMERIC'],
                    ['note', 'TEXT'],
                    ['created_at', 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP']
                ];
                for (const [colName, colType] of documentsCols) {
                    try {
                        memDb.public.none(`ALTER TABLE verification_documents ADD COLUMN IF NOT EXISTS ${colName} ${colType};`);
                    } catch (e) {
                        console.error(`[pg-mem] ALTER documents error for ${colName}:`, e.message);
                    }
                }
                console.log('[pg-mem] Fallback: Created/aligned verification_documents table.');

                try {
                    memDb.public.none(`
                        CREATE TABLE IF NOT EXISTS plots (
                            id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                            listing_id      VARCHAR(255) NOT NULL,
                            plot_number     VARCHAR(64)  NOT NULL,
                            label           VARCHAR(255),
                            geom            TEXT,
                            geojson         TEXT,
                            centroid_lat    DOUBLE PRECISION,
                            centroid_lng    DOUBLE PRECISION,
                            area_sqm        NUMERIC,
                            price           NUMERIC,
                            dimensions_text VARCHAR(128),
                            is_corner       BOOLEAN NOT NULL DEFAULT FALSE,
                            premium         BOOLEAN NOT NULL DEFAULT FALSE,
                            status          VARCHAR(16) NOT NULL DEFAULT 'available',
                            held_until      TIMESTAMPTZ,
                            held_by         VARCHAR(255),
                            reserved_by     VARCHAR(255),
                            sold_to         VARCHAR(255),
                            sort_order      INTEGER NOT NULL DEFAULT 0,
                            created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                            updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
                        );
                    `);
                    console.log('[pg-mem] Fallback: Created plots table.');
                } catch (e) {
                    // ignore
                }

                try {
                    memDb.public.none(`
                        CREATE TABLE IF NOT EXISTS plot_reservations (
                            id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                            plot_id        UUID,
                            listing_id     VARCHAR(255) NOT NULL,
                            user_id        VARCHAR(255) NOT NULL,
                            user_email     VARCHAR(255),
                            user_name      VARCHAR(255),
                            user_phone     VARCHAR(64),
                            status         VARCHAR(16) NOT NULL DEFAULT 'pending',
                            payment_plan   VARCHAR(16) NOT NULL DEFAULT 'full',
                            total_price    NUMERIC NOT NULL DEFAULT 0,
                            deposit_amount NUMERIC NOT NULL DEFAULT 0,
                            amount_paid    NUMERIC NOT NULL DEFAULT 0,
                            balance        NUMERIC NOT NULL DEFAULT 0,
                            installments   INTEGER NOT NULL DEFAULT 1,
                            expires_at     TIMESTAMPTZ,
                            created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                            updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
                        );
                    `);
                    console.log('[pg-mem] Fallback: Created plot_reservations table.');
                } catch (e) {
                    console.error('[pg-mem] plot_reservations error:', e.message);
                }

                try {
                    memDb.public.none(`
                        CREATE TABLE IF NOT EXISTS payments (
                            id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                            reservation_id     UUID,
                            plot_id            UUID,
                            user_id            VARCHAR(255) NOT NULL,
                            provider           VARCHAR(32) NOT NULL DEFAULT 'paystack',
                            amount             NUMERIC NOT NULL DEFAULT 0,
                            currency           VARCHAR(8) NOT NULL DEFAULT 'NGN',
                            type               VARCHAR(16) NOT NULL DEFAULT 'full',
                            paystack_reference VARCHAR(128),
                            status             VARCHAR(16) NOT NULL DEFAULT 'initialized',
                            paid_at            TIMESTAMPTZ,
                            raw_webhook        JSONB,
                            created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
                        );
                    `);
                    console.log('[pg-mem] Fallback: Created payments table.');
                } catch (e) {
                    console.error('[pg-mem] payments error:', e.message);
                }

                try {
                    memDb.public.none(`
                        CREATE TABLE IF NOT EXISTS building_footprints_abuja (
                            id              BIGSERIAL PRIMARY KEY,
                            geom            TEXT NOT NULL,
                            confidence      NUMERIC(4,3) NOT NULL DEFAULT 0.0,
                            area_in_meters  NUMERIC,
                            source_version  VARCHAR NOT NULL DEFAULT 'v3_2024',
                            plus_code       VARCHAR
                        );
                    `);
                    console.log('[pg-mem] Fallback: Created building_footprints_abuja table.');
                } catch (e) {
                    // ignore
                }

                // 2. properties column-level fallbacks (due to skipped ALTER TABLE IF EXISTS or PostGIS column declarations)
                const propertiesColumns = [
                    ['agency_id', 'UUID'],
                    ['address', 'VARCHAR'],
                    ['neighborhood', 'VARCHAR'],
                    ['intent', 'VARCHAR'],
                    ['currency', "VARCHAR DEFAULT 'NGN'"],
                    ['payment_plan', 'VARCHAR'],
                    ['service_charge_ngn_per_year', 'NUMERIC'],
                    ['propabridge_commission_pct', 'NUMERIC'],
                    ['attribution_window_months', 'INTEGER'],
                    ['selling_entity_type', 'VARCHAR'],
                    ['selling_entity_legal_name', 'VARCHAR'],
                    ['cac_rc_number', 'VARCHAR'],
                    ['power_supply', 'VARCHAR'],
                    ['water_supply', 'VARCHAR'],
                    ['sewage', 'VARCHAR'],
                    ['road_access', 'VARCHAR'],
                    ['is_estate_unit', 'BOOLEAN DEFAULT FALSE'],
                    ['estate_name', 'VARCHAR'],
                    ['construction_status', 'VARCHAR'],
                    ['condition', 'VARCHAR'],
                    ['title_type', 'VARCHAR'],
                    ['title_file_no', 'VARCHAR'],
                    ['title_holder_name', 'VARCHAR'],
                    ['title_issued_date', 'DATE'],
                    ['title_issuing_authority', 'VARCHAR'],
                    ['cadastral_zone', 'VARCHAR'],
                    ['plot_number', 'VARCHAR'],
                    ['polygon_geojson', 'TEXT'],
                    ['latitude', 'NUMERIC'],
                    ['longitude', 'NUMERIC'],
                    ['built_up_area_sqm', 'NUMERIC'],
                    ['declared_plot_size_sqm', 'NUMERIC'],
                    ['cover_image_url', 'VARCHAR'],
                    ['previous_price', 'NUMERIC'],
                    ['units_available', 'INTEGER'],
                    ['search_keywords', 'VARCHAR[]'],
                    ['summary', 'TEXT'],
                    ['plan_url', 'VARCHAR'],
                    ['plan_file_name', 'VARCHAR'],
                    ['categories', 'VARCHAR[]'],
                    ['video_url', 'VARCHAR'],
                    ['title_documents', 'VARCHAR[]'],
                    ['is_land', 'BOOLEAN DEFAULT FALSE'],
                    ['has_site_plan', 'BOOLEAN DEFAULT FALSE'],
                    ['virtual_tour_url', 'VARCHAR'],
                    ['property_id', 'VARCHAR']
                ];
                for (const [colName, colType] of propertiesColumns) {
                    try {
                        memDb.public.none(`ALTER TABLE properties ADD COLUMN IF NOT EXISTS ${colName} ${colType};`);
                    } catch (e) {
                        // ignore
                    }
                }

                // 3. Schema Fingerprint Integrity Verification
                const expectedSchema = {
                    properties: [
                        'address', 'agency_id', 'amenities', 'attribution_window_months', 'bathrooms',
                        'bedrooms', 'built_up_area_sqm', 'cac_rc_number', 'cadastral_zone', 'categories',
                        'city', 'condition', 'construction_status', 'cover_image_url', 'created_at',
                        'currency', 'declared_plot_size_sqm', 'deleted_at', 'description',
                        'estate_name', 'favorites', 'featured', 'has_site_plan', 'id', 'intent',
                        'is_estate_unit', 'is_land', 'latitude', 'listing_type', 'longitude', 'neighborhood',
                        'payment_plan', 'plan_file_name', 'plan_url', 'plot_number', 'polygon_geojson',
                        'power_supply', 'previous_price', 'price', 'property_id', 'propabridge_commission_pct', 'property_type',
                        'road_access', 'search_keywords', 'selling_entity_legal_name', 'selling_entity_type',
                        'service_charge_ngn_per_year', 'sewage', 'size_sqm', 'slug', 'sort_order', 'status',
                        'summary', 'title', 'title_documents', 'title_file_no', 'title_holder_name',
                        'title_issued_date', 'title_issuing_authority', 'title_type', 'units_available',
                        'updated_at', 'verification_status', 'video_url', 'views', 'virtual_tour_url',
                        'water_supply', 'year_built'
                    ],
                    agencies: [
                        'address', 'commission_rate', 'created_at', 'email', 'id', 'logo_url', 'name',
                        'notes', 'onboarded_by', 'password_hash', 'payout_account_name', 'payout_account_number',
                        'payout_bank', 'phone', 'status', 'updated_at'
                    ],
                    listing_verifications: [
                        'id', 'listing_id', 'submitted_by_agency_id', 'submitted_by_user_id',
                        'submission_channel', 'intent', 'address_line', 'city', 'lga_or_area_council',
                        'cadastral_zone', 'plot_number', 'plot_polygon', 'centroid', 'title_type',
                        'title_file_no', 'title_holder_name', 'title_issued_date', 'title_issuing_authority',
                        'title_chain', 'agis_lookup_status', 'property_type', 'bedrooms', 'bathrooms',
                        'toilets', 'declared_plot_size_sqm', 'built_up_area_sqm', 'floors', 'parking_spaces',
                        'bq_units', 'construction_status', 'expected_completion_date', 'condition',
                        'asking_price_ngn', 'currency', 'payment_plan', 'installment_terms',
                        'service_charge_ngn_per_year', 'propabridge_commission_pct', 'attribution_window_months',
                        'mou_id', 'power_supply', 'water_supply', 'sewage', 'internet_ready', 'road_access',
                        'is_estate_unit', 'estate_name', 'estate_developer_id', 'estate_amenities',
                        'service_charge_governance', 'selling_entity_type', 'selling_entity_legal_name',
                        'cac_rc_number', 'cac_status_check', 'directors', 'litigation_search_status',
                        'inspector_id', 'inspection_date', 'inspector_gps', 'inspector_gps_accuracy_m',
                        'boundary_observed', 'neighbours_corroborate', 'signage_matches_developer',
                        'physical_construction_status', 'site_red_flags', 'inspector_summary',
                        'agis_search_run_at', 'agis_result', 'court_litigation_run_at', 'litigation_result',
                        'mortgage_or_lien_status', 'family_consent_status', 'imagery_source', 'imagery_date',
                        'imagery_cloud_cover_pct', 'detected_built_footprint_sqm', 'footprint_delta_pct',
                        'iou_with_declared_polygon', 'roof_present', 'roof_completed_class',
                        'geospatial_anomalies', 'model_confidence', 'geospatial_human_overrode',
                        'geospatial_override_note', 'verified_by_user_id', 'verified_at', 'rejection_reason',
                        'created_at', 'updated_at', 'trust_score', 'trust_score_band',
                        'trust_score_breakdown', 'trust_score_computed_at'
                    ],
                    commissions: [
                        'agency_id', 'buyer_name', 'closing_date', 'commission_ngn', 'commission_rate',
                        'created_at', 'id', 'lead_id', 'notes', 'paid_at', 'payout_reference', 'property_id',
                        'property_title', 'sale_price_ngn', 'status', 'updated_at'
                    ],
                    verification_findings: [
                        'id', 'verification_id', 'section', 'code', 'severity', 'message', 'payload',
                        'state', 'resolved_by', 'resolved_at', 'resolution_note', 'created_at'
                    ]
                };

                for (const [table, expectedCols] of Object.entries(expectedSchema)) {
                    const actualRows = memDb.public.many(`
                        SELECT column_name FROM information_schema.columns 
                        WHERE table_schema = 'public' AND table_name = '${table}'
                    `);
                    const actualCols = actualRows.map(r => r.column_name);
                    const missingCols = expectedCols.filter(col => !actualCols.includes(col));
                    
                    if (missingCols.length > 0) {
                        throw new Error(`Database schema verification failed: table "${table}" is missing columns: ${missingCols.join(', ')}`);
                    }
                    console.log(`[pg-mem] Verified schema integrity for table "${table}".`);
                }
                console.log('[pg-mem] All schema integrity assertions passed successfully.');

                // 4. Recreate compatibility view listings pointing to properties
                try {
                    memDb.public.none('DROP VIEW IF EXISTS listings CASCADE;');
                    memDb.public.none('CREATE VIEW listings AS SELECT * FROM properties;');
                    console.log('[pg-mem] Recreated compatibility view listings.');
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

    /**
     * Lightweight liveness probe. Uses a dedicated 2-connection pool so
     * long listing transactions on the main pool cannot stall Cloud Run
     * / load-balancer healthchecks into 503/504s.
     */
    async healthCheck(timeoutMs = 2000) {
        const started = Date.now();
        try {
            await this._ensureInit();
            if (isMock) {
                return { ok: true, mock: true, ms: Date.now() - started };
            }
            const target = this._healthPool || this._realPool;
            const timeout = new Promise((_, reject) => {
                setTimeout(() => reject(new Error('health_timeout')), timeoutMs);
            });
            await Promise.race([target.query('SELECT 1'), timeout]);
            return { ok: true, ms: Date.now() - started };
        } catch (err) {
            return { ok: false, error: err.message, ms: Date.now() - started };
        }
    }

    async end() {
        if (!this._initPromise) return;
        await this._ensureInit();
        if (this._healthPool && typeof this._healthPool.end === 'function') {
            await this._healthPool.end().catch(() => {});
        }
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

module.exports = {
    pool,
    testConnection,
    get isMock() { return isMock; },
    closePool,
    healthCheck: (timeoutMs) => pool.healthCheck(timeoutMs),
};
