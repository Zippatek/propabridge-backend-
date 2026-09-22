/**
 * Boot-time migration runner.
 *
 * Same logic as src/db/migrate.js but in-process, never exits, and never
 * fails the boot — at worst it logs and the service continues with the
 * pre-migration schema (additive migrations only land new objects).
 */

const fs = require('fs');
const path = require('path');
const { pool } = require('../config/database');

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

async function runStartupMigrations() {
    if (!fs.existsSync(MIGRATIONS_DIR)) return { applied: 0, skipped: 0 };

    const files = fs
        .readdirSync(MIGRATIONS_DIR)
        .filter((f) => f.endsWith('.sql'))
        .sort();
    if (files.length === 0) return { applied: 0, skipped: 0 };

    const client = await pool.connect();
    try {
        // Check if users table exists. If not, initialize schema.sql
        const { rows: tableExistsRows } = await client.query(`
            SELECT EXISTS (
                SELECT FROM pg_tables 
                WHERE schemaname = 'public' 
                AND tablename = 'users'
            )
        `);
        const usersTableExists = tableExistsRows[0] && tableExistsRows[0].exists;

        if (!usersTableExists) {
            console.log('[Startup] Fresh database detected. Initializing schema.sql...');
            const schemaPath = path.join(__dirname, 'schema.sql');
            if (fs.existsSync(schemaPath)) {
                const schemaSQL = fs.readFileSync(schemaPath, 'utf8');
                await client.query('BEGIN');
                try {
                    await client.query(schemaSQL);
                    await client.query('COMMIT');
                    console.log('[Startup] Database schema successfully initialized.');
                } catch (schemaErr) {
                    await client.query('ROLLBACK');
                    console.error('[Startup] Failed to initialize database schema:', schemaErr.message);
                    throw schemaErr;
                }
            } else {
                console.warn('[Startup] Warning: schema.sql not found at', schemaPath);
            }
        }

        // Check if properties table exists
        const { rows: propExistsRows } = await client.query(`
            SELECT EXISTS (
                SELECT FROM pg_tables 
                WHERE schemaname = 'public' 
                AND tablename = 'properties'
            )
        `);
        const propertiesTableExists = propExistsRows[0] && propExistsRows[0].exists;

        if (!propertiesTableExists) {
            console.log('[Startup] "properties" table not found. Creating canonical "properties" table...');
            await client.query('BEGIN');
            try {
                await client.query(`
                    CREATE TABLE IF NOT EXISTS properties (
                        id SERIAL PRIMARY KEY,
                        title VARCHAR,
                        slug VARCHAR,
                        property_id VARCHAR UNIQUE,
                        status VARCHAR,
                        price VARCHAR,
                        location VARCHAR,
                        neighbourhood VARCHAR,
                        city VARCHAR,
                        bedrooms VARCHAR,
                        bathrooms VARCHAR,
                        size_sqm VARCHAR,
                        plot_sqm VARCHAR,
                        parking VARCHAR,
                        floors VARCHAR,
                        year_built VARCHAR,
                        finishing VARCHAR,
                        transaction_type VARCHAR,
                        property_type VARCHAR,
                        listing_type VARCHAR,
                        description TEXT,
                        images JSONB,
                        amenities JSONB,
                        agency_id UUID,
                        owner_id UUID REFERENCES users(id) ON DELETE CASCADE,
                        verified BOOLEAN DEFAULT false,
                        featured BOOLEAN DEFAULT false,
                        cover_image_url VARCHAR,
                        previous_price NUMERIC,
                        verification_status VARCHAR DEFAULT 'draft',
                        address VARCHAR,
                        neighborhood VARCHAR,
                        intent VARCHAR,
                        currency VARCHAR DEFAULT 'NGN',
                        payment_plan VARCHAR,
                        sort_order INTEGER DEFAULT 0,
                        deleted_at TIMESTAMP,
                        views INTEGER DEFAULT 0,
                        favorites INTEGER DEFAULT 0,
                        details JSONB DEFAULT '{}'::jsonb,
                        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        updated_at TIMESTAMP
                    )
                `);
                await client.query('COMMIT');
                console.log('[Startup] Canonical "properties" table created successfully.');
            } catch (propErr) {
                await client.query('ROLLBACK');
                console.error('[Startup] Failed to create "properties" table:', propErr.message);
                throw propErr;
            }
        }

        // Ensure admin_fraud_alerts listing_id references properties(id) and is INTEGER
        const { rows: alertsExistsRows } = await client.query(`
            SELECT EXISTS (
                SELECT FROM pg_tables 
                WHERE schemaname = 'public' 
                AND tablename = 'admin_fraud_alerts'
            )
        `);
        const alertsTableExists = alertsExistsRows[0] && alertsExistsRows[0].exists;

        if (alertsTableExists) {
            console.log('[Startup] Ensuring admin_fraud_alerts.listing_id is correctly configured...');
            await client.query('BEGIN');
            try {
                await client.query(`
                    DO $$
                    BEGIN
                        IF EXISTS (
                            SELECT 1 FROM information_schema.table_constraints 
                            WHERE constraint_name = 'admin_fraud_alerts_listing_id_fkey'
                        ) THEN
                            ALTER TABLE admin_fraud_alerts DROP CONSTRAINT admin_fraud_alerts_listing_id_fkey;
                        END IF;

                        IF EXISTS (
                            SELECT 1 FROM information_schema.columns 
                            WHERE table_name = 'admin_fraud_alerts' AND column_name = 'listing_id' AND data_type = 'uuid'
                        ) THEN
                            ALTER TABLE admin_fraud_alerts ALTER COLUMN listing_id TYPE INTEGER USING NULL;
                        END IF;

                        IF NOT EXISTS (
                            SELECT 1 FROM information_schema.table_constraints 
                            WHERE constraint_name = 'admin_fraud_alerts_listing_id_properties_fkey'
                        ) THEN
                            ALTER TABLE admin_fraud_alerts ADD CONSTRAINT admin_fraud_alerts_listing_id_properties_fkey FOREIGN KEY (listing_id) REFERENCES properties(id) ON DELETE CASCADE;
                        END IF;
                    END $$;
                `);
                await client.query('COMMIT');
                console.log('[Startup] admin_fraud_alerts table configuration successfully verified.');
            } catch (alertErr) {
                await client.query('ROLLBACK');
                console.error('[Startup] Failed to configure admin_fraud_alerts table:', alertErr.message);
                throw alertErr;
            }
        }

        // Ensure property_media is dropped if it has legacy UUID type
        const { rows: mediaExistsRows } = await client.query(`
            SELECT EXISTS (
                SELECT FROM pg_tables 
                WHERE schemaname = 'public' 
                AND tablename = 'property_media'
            )
        `);
        const mediaTableExists = mediaExistsRows[0] && mediaExistsRows[0].exists;

        if (mediaTableExists) {
            console.log('[Startup] Checking if property_media table is legacy UUID type...');
            await client.query('BEGIN');
            try {
                await client.query(`
                    DO $$
                    BEGIN
                        IF EXISTS (
                            SELECT 1 FROM information_schema.columns 
                            WHERE table_name = 'property_media' AND column_name = 'property_id' AND data_type = 'uuid'
                        ) THEN
                            DROP TABLE property_media CASCADE;
                        END IF;
                    END $$;
                `);
                await client.query('COMMIT');
                console.log('[Startup] Checked property_media table.');
            } catch (mediaErr) {
                await client.query('ROLLBACK');
                console.error('[Startup] Failed to check/drop legacy property_media table:', mediaErr.message);
                throw mediaErr;
            }
        }

        await client.query(`
            CREATE TABLE IF NOT EXISTS schema_migrations (
                filename   VARCHAR PRIMARY KEY,
                applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
        `);
        const { rows } = await client.query(
            `SELECT filename FROM schema_migrations`
        );
        const applied = new Set(rows.map((r) => r.filename));

        let appliedCount = 0;
        let skippedCount = 0;
        for (const file of files) {
            if (applied.has(file)) {
                skippedCount += 1;
                continue;
            }
            const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
            console.log(`[Startup] Applying migration ${file}…`);
            await client.query('BEGIN');
            try {
                await client.query(sql);
                await client.query(
                    `INSERT INTO schema_migrations (filename) VALUES ($1)
                     ON CONFLICT DO NOTHING`,
                    [file]
                );
                await client.query('COMMIT');
                appliedCount += 1;
                console.log(`[Startup] ✓ ${file}`);
            } catch (err) {
                await client.query('ROLLBACK');
                console.error(`[Startup] ✗ ${file}: ${err.message}`);
                throw err;
            }
        }
        return { applied: appliedCount, skipped: skippedCount };
    } finally {
        client.release();
    }
}

/**
 * Runs every boot (not tracked in schema_migrations). Recovers prod drift where
 * migration 017 was skipped or schema_migrations disagrees with actual columns.
 */
async function ensureAppointmentsUpdatedAtColumn() {
    const client = await pool.connect();
    try {
        await client.query(`
            ALTER TABLE IF EXISTS appointments
            ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()
        `);
    } finally {
        client.release();
    }
}

/**
 * Recover drift for agency identity + lead ownership (migration 041). If an
 * earlier unapplied migration aborts runStartupMigrations, 041 is skipped and
 * GET /agency/admin/agencies fails with "column a.username does not exist".
 * These statements are additive and idempotent — safe on every boot.
 */
async function ensureAgencyIdentityColumns() {
    const client = await pool.connect();
    try {
        await client.query(
            `ALTER TABLE IF EXISTS agencies ADD COLUMN IF NOT EXISTS username VARCHAR;`
        );
        await client.query(
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_agencies_username_lower
                 ON agencies (LOWER(username)) WHERE username IS NOT NULL;`
        ).catch(() => {});
        await client.query(
            `ALTER TABLE IF EXISTS leads ADD COLUMN IF NOT EXISTS property_id VARCHAR;`
        );
        await client.query(
            `CREATE INDEX IF NOT EXISTS idx_leads_property_id ON leads (property_id);`
        ).catch(() => {});
    } finally {
        client.release();
    }
}

/**
 * Recover prod drift for the canonical `properties.property_id` column.
 *
 * The read path (`getProperty`/`getProperties` in services/db.js, the views
 * counter in routes/listings.js, and the `listing_verifications` join) all
 * reference `properties.property_id`. That column is only created by schema.sql
 * (fresh DBs) or the canonical CREATE TABLE fallback — there is no tracked
 * `ALTER TABLE properties ADD COLUMN property_id` migration. On legacy staging
 * databases keyed by the integer SERIAL `id`, the column is absent, so every
 * listing read fails with `column p.property_id does not exist` (Postgres
 * 42703 → HTTP 500).
 *
 * This safeguard is additive + idempotent (safe on every boot):
 *   1. Adds the column if missing.
 *   2. Backfills a stable PB-prefixed value derived from `id` + `city`,
 *      mirroring the fallback generated by `mapPropertyRow` so the value the
 *      app has been displaying for these rows stays stable. Rows that already
 *      carry a `property_id` or a `details->>'external_property_id'` are left
 *      untouched.
 *   3. Adds a lookup index used by the filter/join paths.
 */
async function ensurePropertiesPropertyIdColumn() {
    const client = await pool.connect();
    try {
        await client.query(
            `ALTER TABLE IF EXISTS properties ADD COLUMN IF NOT EXISTS property_id VARCHAR;`
        );
        // Legacy staging tables lack `location` (canonical schema has it). The
        // admin verify path, agency listing edit, and public submit all read or
        // write it, so a missing column 500s those flows. Additive + idempotent.
        await client.query(
            `ALTER TABLE IF EXISTS properties ADD COLUMN IF NOT EXISTS location VARCHAR;`
        ).catch((e) => console.error('[Startup] properties.location column add skipped (non-fatal):', e.message));
        // Backfill only rows missing both property_id and an external id, using
        // the same city-code mapping as mapPropertyRow() so the canonical
        // identifier matches what the read path already renders.
        await client.query(`
            UPDATE properties
            SET property_id = 'PB-' ||
                CASE
                    WHEN LOWER(COALESCE(city, '')) LIKE '%kaduna%'        THEN 'KAD'
                    WHEN LOWER(COALESCE(city, '')) LIKE '%lagos%'         THEN 'LOS'
                    WHEN LOWER(COALESCE(city, '')) LIKE '%kano%'          THEN 'KAN'
                    WHEN LOWER(COALESCE(city, '')) LIKE '%port harcourt%' THEN 'PHC'
                    ELSE 'ABJ'
                END || '-' || LPAD(id::text, GREATEST(4, LENGTH(id::text)), '0')
            WHERE (property_id IS NULL OR property_id = '')
              AND COALESCE(details->>'external_property_id', '') = '';
        `).catch((e) => {
            console.error('[Startup] property_id backfill skipped (non-fatal):', e.message);
        });
        await client.query(
            `CREATE INDEX IF NOT EXISTS idx_properties_property_id ON properties (property_id);`
        ).catch(() => {});
        // Self-heal listings verified before status flipped to 'active': a verified
        // listing is live, so it must not linger as 'pending' in the agency view.
        // Idempotent — only touches the stuck verified+pending rows.
        await client.query(`
            UPDATE properties
            SET status = 'active', updated_at = NOW()
            WHERE verification_status = 'verified'
              AND status = 'pending';
        `).catch((e) => {
            console.error('[Startup] verified-listing status backfill skipped (non-fatal):', e.message);
        });
    } finally {
        client.release();
    }
}

/**
 * Consolidate the legacy "developer" entity into agencies (migration 042) and
 * drop it. agency is the single source of truth for property ownership. Runs
 * every boot, idempotent + guarded, so it applies on drift-affected staging
 * where runStartupMigrations may have aborted before reaching 042.
 */
async function ensureDeveloperConsolidation() {
    const client = await pool.connect();
    try {
        // Relax agencies for name-only "unclaimed" rows.
        await client.query(`ALTER TABLE IF EXISTS agencies ALTER COLUMN email DROP NOT NULL;`).catch(() => {});
        await client.query(`ALTER TABLE IF EXISTS agencies ALTER COLUMN password_hash DROP NOT NULL;`).catch(() => {});
        await client.query(`ALTER TABLE IF EXISTS agencies DROP CONSTRAINT IF EXISTS agencies_status_check;`).catch(() => {});
        await client.query(
            `ALTER TABLE IF EXISTS agencies ADD CONSTRAINT agencies_status_check
                 CHECK (status IN ('active','paused','suspended','invited','unclaimed'));`
        ).catch(() => {});

        // Merge developer ownership into agencies, then drop the entity.
        await client.query(`
            DO $$
            BEGIN
                IF to_regclass('public.developers') IS NOT NULL THEN
                    INSERT INTO agencies (name, status)
                    SELECT DISTINCT d.name, 'unclaimed'
                    FROM developers d
                    JOIN properties p ON p.developer_id = d.id AND p.agency_id IS NULL
                    WHERE COALESCE(TRIM(d.name), '') <> ''
                      AND NOT EXISTS (SELECT 1 FROM agencies a WHERE LOWER(a.name) = LOWER(d.name));

                    UPDATE properties p
                    SET agency_id = a.id
                    FROM developers d
                    JOIN agencies a ON LOWER(a.name) = LOWER(d.name)
                    WHERE p.developer_id = d.id AND p.agency_id IS NULL;
                END IF;
            END $$;
        `).catch((e) => console.error('[Startup] developer merge step failed (non-fatal):', e.message));

        await client.query(`ALTER TABLE IF EXISTS properties DROP COLUMN IF EXISTS developer_id;`).catch(() => {});
        await client.query(`DROP TABLE IF EXISTS developers;`).catch(() => {});
    } finally {
        client.release();
    }
}

/** Recover prod drift: scheduling columns required by /agency/inspections and /admin/appointments. */
async function ensureAppointmentSchedulingColumns() {
    const client = await pool.connect();
    try {
        await client.query(`
            ALTER TABLE IF EXISTS appointments ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ;
            ALTER TABLE IF EXISTS appointments ADD COLUMN IF NOT EXISTS listing_id VARCHAR(255);
            ALTER TABLE IF EXISTS appointments ADD COLUMN IF NOT EXISTS notes TEXT;
        `);
    } finally {
        client.release();
    }
}

/**
 * Recover prod drift for the AI rewrite + data-quality auditor. Migrations
 * 019/020 may be skipped because an earlier migration aborts the tracked
 * loop; these statements are additive and idempotent, safe on every boot.
 */
async function ensurePropertyTextMetadataAndAuditTables() {
    const client = await pool.connect();
    try {
        await client.query(`
            ALTER TABLE IF EXISTS properties
                ADD COLUMN IF NOT EXISTS search_keywords TEXT[] DEFAULT '{}'::text[],
                ADD COLUMN IF NOT EXISTS summary         TEXT;
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_properties_search_keywords
                ON properties USING GIN (search_keywords);
        `);
        await client.query(`
            CREATE TABLE IF NOT EXISTS property_audits (
                id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                property_id TEXT NOT NULL,
                issues      JSONB NOT NULL DEFAULT '[]'::jsonb,
                severity    TEXT,
                created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_property_audits_property_id ON property_audits (property_id);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_property_audits_created_at  ON property_audits (created_at DESC);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_property_audits_severity    ON property_audits (severity);`);
        await client.query(`
            ALTER TABLE property_audits
                ADD COLUMN IF NOT EXISTS fix_log JSONB DEFAULT '[]'::jsonb;
        `);
    } finally {
        client.release();
    }
}

/**
 * Ensure the building_footprints_abuja table and title_documents column exist.
 * Mirrors migration 026. Safe to run every boot — all statements are additive
 * and idempotent. This guards against cases where Cloud SQL picks up the
 * migration file but the transaction aborts partway through.
 */
async function ensureOpenBuildingsInfra() {
    const client = await pool.connect();
    try {
        await client.query('CREATE EXTENSION IF NOT EXISTS postgis;').catch(() => {});

        await client.query(`
            CREATE TABLE IF NOT EXISTS building_footprints_abuja (
                id             BIGSERIAL PRIMARY KEY,
                geom           GEOGRAPHY(POLYGON, 4326) NOT NULL,
                confidence     NUMERIC(4,3) NOT NULL DEFAULT 0.0,
                area_in_meters NUMERIC,
                source_version VARCHAR NOT NULL DEFAULT 'v3_2024',
                plus_code      VARCHAR
            );
        `);
        await client.query(
            `CREATE INDEX IF NOT EXISTS idx_bfa_geom ON building_footprints_abuja USING GIST (geom);`
        ).catch(() => {});
        await client.query(`
            ALTER TABLE IF EXISTS properties
                ADD COLUMN IF NOT EXISTS title_documents TEXT[] DEFAULT ARRAY[]::TEXT[];
        `);
        await client.query(`
            CREATE TABLE IF NOT EXISTS title_document_hashes (
                id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                sha256       VARCHAR(64) NOT NULL,
                listing_id   UUID NOT NULL,
                document_url VARCHAR NOT NULL,
                created_at   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
        `);
        await client.query(
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_tdh_sha256 ON title_document_hashes (sha256);`
        ).catch(() => {});
        await client.query(
            `CREATE INDEX IF NOT EXISTS idx_tdh_listing ON title_document_hashes (listing_id);`
        ).catch(() => {});
    } finally {
        client.release();
    }
}

/**
 * Ensure the LandMap tables (plots, plot_reservations, payments,
 * payment_schedule) and the properties land flags exist. Mirrors migration
 * 032. Additive + idempotent — safe to run every boot. Guards against Cloud SQL
 * picking up the migration file but aborting the transaction partway through.
 */
async function ensureLandMapInfra() {
    const client = await pool.connect();
    try {
        await client.query('CREATE EXTENSION IF NOT EXISTS postgis;').catch(() => {});

        await client.query(`
            ALTER TABLE IF EXISTS properties
                ADD COLUMN IF NOT EXISTS is_land       BOOLEAN NOT NULL DEFAULT FALSE,
                ADD COLUMN IF NOT EXISTS has_site_plan BOOLEAN NOT NULL DEFAULT FALSE;
        `).catch(() => {});

        try {
            await client.query(`
                CREATE TABLE IF NOT EXISTS plots (
                    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                    listing_id      VARCHAR(255) NOT NULL,
                    plot_number     VARCHAR(64)  NOT NULL,
                    label           VARCHAR(255),
                    geom            GEOGRAPHY,
                    geojson         TEXT,
                    centroid_lat    DOUBLE PRECISION,
                    centroid_lng    DOUBLE PRECISION,
                    area_sqm        NUMERIC,
                    price           NUMERIC,
                    dimensions_text VARCHAR(128),
                    is_corner       BOOLEAN NOT NULL DEFAULT FALSE,
                    premium         BOOLEAN NOT NULL DEFAULT FALSE,
                    status          VARCHAR(16) NOT NULL DEFAULT 'available'
                                      CHECK (status IN ('available','held','reserved','sold','inactive')),
                    held_until      TIMESTAMPTZ,
                    held_by         VARCHAR(255),
                    reserved_by     VARCHAR(255),
                    sold_to         VARCHAR(255),
                    sort_order      INTEGER NOT NULL DEFAULT 0,
                    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
            `);
        } catch (plotsErr) {
            await client.query(`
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
                    status          VARCHAR(16) NOT NULL DEFAULT 'available'
                                      CHECK (status IN ('available','held','reserved','sold','inactive')),
                    held_until      TIMESTAMPTZ,
                    held_by         VARCHAR(255),
                    reserved_by     VARCHAR(255),
                    sold_to         VARCHAR(255),
                    sort_order      INTEGER NOT NULL DEFAULT 0,
                    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
            `).catch(() => {});
        }
        await client.query(`CREATE INDEX IF NOT EXISTS idx_plots_listing ON plots (listing_id);`).catch(() => {});
        await client.query(`CREATE INDEX IF NOT EXISTS idx_plots_status ON plots (status);`).catch(() => {});
        await client.query(`CREATE INDEX IF NOT EXISTS idx_plots_geom ON plots USING GIST (geom);`).catch(() => {});
        await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_plots_listing_number ON plots (listing_id, plot_number);`).catch(() => {});

        try {
            await client.query(`
                CREATE TABLE IF NOT EXISTS plot_reservations (
                    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                    plot_id        UUID NOT NULL REFERENCES plots(id) ON DELETE CASCADE,
                    listing_id     VARCHAR(255) NOT NULL,
                    user_id        VARCHAR(255) NOT NULL,
                    user_email     VARCHAR(255),
                    user_name      VARCHAR(255),
                    user_phone     VARCHAR(64),
                    status         VARCHAR(16) NOT NULL DEFAULT 'pending'
                                     CHECK (status IN ('pending','active','completed','cancelled','expired')),
                    payment_plan   VARCHAR(16) NOT NULL DEFAULT 'full'
                                     CHECK (payment_plan IN ('full','installments')),
                    total_price    NUMERIC NOT NULL,
                    deposit_amount NUMERIC NOT NULL DEFAULT 0,
                    amount_paid    NUMERIC NOT NULL DEFAULT 0,
                    balance        NUMERIC NOT NULL DEFAULT 0,
                    installments   INTEGER NOT NULL DEFAULT 1,
                    expires_at     TIMESTAMPTZ,
                    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
            `);
        } catch (resvErr) {
            await client.query(`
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
            `).catch(() => {});
        }
        await client.query(`CREATE INDEX IF NOT EXISTS idx_resv_plot ON plot_reservations (plot_id);`).catch(() => {});
        await client.query(`CREATE INDEX IF NOT EXISTS idx_resv_user ON plot_reservations (user_id);`).catch(() => {});
        await client.query(`CREATE INDEX IF NOT EXISTS idx_resv_status ON plot_reservations (status);`).catch(() => {});

        await client.query(`
            CREATE TABLE IF NOT EXISTS payments (
                id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                reservation_id     UUID,
                plot_id            UUID,
                user_id            VARCHAR(255) NOT NULL,
                provider           VARCHAR(32) NOT NULL DEFAULT 'paystack',
                amount             NUMERIC NOT NULL,
                currency           VARCHAR(8) NOT NULL DEFAULT 'NGN',
                type               VARCHAR(16) NOT NULL
                                     CHECK (type IN ('deposit','installment','balance','full')),
                paystack_reference VARCHAR(128) NOT NULL,
                status             VARCHAR(16) NOT NULL DEFAULT 'initialized'
                                     CHECK (status IN ('initialized','success','failed','abandoned')),
                paid_at            TIMESTAMPTZ,
                raw_webhook        JSONB,
                created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `).catch(() => {});
        await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_pay_reference ON payments (paystack_reference);`).catch(() => {});
        await client.query(`CREATE INDEX IF NOT EXISTS idx_pay_reservation ON payments (reservation_id);`).catch(() => {});
        await client.query(`CREATE INDEX IF NOT EXISTS idx_pay_user ON payments (user_id);`).catch(() => {});

        await client.query(`
            CREATE TABLE IF NOT EXISTS payment_schedule (
                id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                reservation_id UUID,
                seq            INTEGER NOT NULL DEFAULT 1,
                due_date       DATE NOT NULL,
                amount         NUMERIC NOT NULL,
                status         VARCHAR(16) NOT NULL DEFAULT 'due'
                                 CHECK (status IN ('due','paid','overdue','waived')),
                payment_id     UUID,
                created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `).catch(() => {});
        await client.query(`CREATE INDEX IF NOT EXISTS idx_sched_reservation ON payment_schedule (reservation_id);`).catch(() => {});
        await client.query(`CREATE INDEX IF NOT EXISTS idx_sched_due ON payment_schedule (due_date);`).catch(() => {});
    } finally {
        client.release();
    }
}

/**
 * Ensure full payment infra including virtual accounts exists.
 */
async function ensurePaymentInfra() {
    const client = await pool.connect();
    try {
        await client.query(`
            CREATE TABLE IF NOT EXISTS virtual_accounts (
                id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                user_id          VARCHAR(255) NOT NULL UNIQUE,
                customer_id      VARCHAR(255) NOT NULL,
                customer_code    VARCHAR(255) NOT NULL,
                bank_name        VARCHAR(255) NOT NULL,
                account_number   VARCHAR(255) NOT NULL,
                account_name     VARCHAR(255) NOT NULL,
                status           VARCHAR(32) DEFAULT 'active',
                created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `);
    } finally {
        client.release();
    }
}

/**
 * Recover drift on property_media.url. Staging carries an out-of-band
 * `cdn_url_only` CHECK that only permits https://cdn.propabridge.com/... URLs,
 * but the app stores/serves https://storage.googleapis.com/... while the CDN
 * DNS is not yet wired (see services/media/publicMediaUrl.js). That mismatch
 * makes every agency listing submission fail with:
 *   new row for relation "property_media" violates check constraint "cdn_url_only"
 *
 * Align the DB guardrail with the app contract in services/media/validateImages.js:
 * allow the GCS bucket host, the canonical CDN host, and Unsplash. Additive +
 * idempotent — safe on every boot. NOT VALID so legacy rows are never rejected.
 */
/**
 * The allowlist above predates the move to CloudFront. It was written for the
 * GCS era and never learned about the active CDN, so every insert of a
 * CloudFront URL failed with a check-constraint violation — which is why
 * capture photos never reached the gallery on any listing: the capture sync
 * only warns when its insert throws. The constraint is rebuilt on every boot
 * from the hosts the app is actually configured to serve.
 */
function mediaUrlPrefixes() {
    const prefixes = [
        'https://storage.googleapis.com/',
        'https://cdn.propabridge.com/',
        'https://images.unsplash.com/',
    ];
    const add = (value) => {
        const raw = String(value || '').trim();
        if (!raw) return;
        const host = raw.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
        // Hostnames only — anything else would be going straight into DDL.
        if (!/^[a-z0-9.-]+$/i.test(host)) return;
        const prefix = `https://${host}/`;
        if (!prefixes.includes(prefix)) prefixes.push(prefix);
    };
    add(process.env.CDN_DOMAIN);
    add(process.env.S3_PUBLIC_BASE);
    add(process.env.MEDIA_PUBLIC_BASE);
    if (process.env.S3_BUCKET && process.env.AWS_REGION) {
        add(`${process.env.S3_BUCKET}.s3.${process.env.AWS_REGION}.amazonaws.com`);
    }
    return prefixes;
}

async function ensurePropertyMediaUrlConstraint() {
    const client = await pool.connect();
    try {
        await client.query(
            `ALTER TABLE IF EXISTS property_media DROP CONSTRAINT IF EXISTS cdn_url_only;`
        ).catch(() => {});
        const check = mediaUrlPrefixes()
            .map((p) => `url LIKE '${p}%'`)
            .join(' OR ');
        await client.query(`
            DO $$
            BEGIN
                IF to_regclass('public.property_media') IS NOT NULL THEN
                    ALTER TABLE property_media
                        DROP CONSTRAINT IF EXISTS property_media_public_url;
                    ALTER TABLE property_media ADD CONSTRAINT property_media_public_url
                        CHECK (${check}) NOT VALID;
                END IF;
            END $$;
        `).catch((e) => console.error('[Startup] property_media url constraint add skipped (non-fatal):', e.message));
    } finally {
        client.release();
    }
}

/**
 * Reconcile the `properties.property_type` taxonomy on drift-affected staging.
 *
 * Long-lived staging databases carry constraint/data drift between the older
 * `002_verification.sql` set (terrace, semi_detached, detached, flat, plot,
 * mixed_use, commercial) and the canonical 8-slug taxonomy locked by
 * migrations 025/026. If `runStartupMigrations` aborts before 025 lands, the
 * stale CHECK (or stale data) survives and admin edits fail with:
 *   new row for relation "properties" violates check constraint "property_type_check"
 *
 * This safeguard mirrors migration 025 STEP 9 + STEP 10 and is idempotent —
 * safe on every boot. Guarded so it is non-fatal:
 *   1. Collapse any NULL / non-canonical row to 'house' so the constraint can
 *      be (re)applied without failing.
 *   2. Drop any existing property_type_check.
 *   3. Add the canonical CHECK over the 8 locked slugs.
 */
/**
 * Neighborhood verification columns — mirrors migration 043 when boot-time
 * migration runner aborts early on drift-affected staging DBs.
 */
async function ensureNeighborhoodVerification() {
    const client = await pool.connect();
    try {
        await client.query(`
            ALTER TABLE IF EXISTS neighborhoods
                ADD COLUMN IF NOT EXISTS status VARCHAR NOT NULL DEFAULT 'verified',
                ADD COLUMN IF NOT EXISTS source VARCHAR NOT NULL DEFAULT 'admin',
                ADD COLUMN IF NOT EXISTS submitted_by_agency_id UUID REFERENCES agencies(id) ON DELETE SET NULL,
                ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMP,
                ADD COLUMN IF NOT EXISTS verified_at TIMESTAMP,
                ADD COLUMN IF NOT EXISTS verified_by VARCHAR,
                ADD COLUMN IF NOT EXISTS rejection_reason TEXT,
                ADD COLUMN IF NOT EXISTS normalized_name VARCHAR;
        `).catch((e) => console.error('[Startup] neighborhoods verification columns skipped (non-fatal):', e.message));

        await client.query(`
            UPDATE neighborhoods
            SET status = 'verified',
                source = COALESCE(NULLIF(source, ''), 'admin'),
                verified_at = COALESCE(verified_at, created_at, NOW())
            WHERE status IS NULL OR status = '' OR status NOT IN ('verified', 'pending', 'rejected');
        `).catch(() => {});

        await client.query(`
            UPDATE neighborhoods
            SET normalized_name = LOWER(TRIM(REGEXP_REPLACE(name, '\\s+', ' ', 'g')))
            WHERE normalized_name IS NULL AND name IS NOT NULL;
        `).catch(() => {});

        await client.query(`CREATE INDEX IF NOT EXISTS idx_neighborhoods_status ON neighborhoods (status);`).catch(() => {});
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_neighborhoods_normalized_city
                ON neighborhoods (normalized_name, LOWER(TRIM(city)));
        `).catch(() => {});
    } finally {
        client.release();
    }
}

async function ensurePropertyTypeTaxonomy() {
    const client = await pool.connect();
    try {
        await client.query(`
            UPDATE properties
            SET property_type = 'house'
            WHERE property_type IS NULL
               OR property_type NOT IN ('apartment','house','duplex','bungalow','land','commercial','villa','penthouse');
        `).catch((e) => console.error('[Startup] property_type catch-all backfill skipped (non-fatal):', e.message));
        await client.query(
            `ALTER TABLE IF EXISTS properties DROP CONSTRAINT IF EXISTS property_type_check;`
        ).catch(() => {});
        await client.query(`
            ALTER TABLE IF EXISTS properties
                ADD CONSTRAINT property_type_check
                CHECK (property_type IN ('apartment','house','duplex','bungalow','land','commercial','villa','penthouse'));
        `).catch((e) => console.error('[Startup] property_type_check constraint add skipped (non-fatal):', e.message));
    } finally {
        client.release();
    }
}

/**
 * listing_verifications still carried the 002-era property_type CHECK on many DBs.
 * Mirror properties canonical taxonomy so agency createSubmission can insert apartment/house/etc.
 */
async function ensureListingVerificationPropertyType() {
    const client = await pool.connect();
    try {
        await client.query(`
            UPDATE listing_verifications
            SET property_type = 'house'
            WHERE property_type IS NOT NULL
              AND property_type NOT IN (
                'apartment','house','duplex','bungalow','land','commercial','villa','penthouse'
              );
        `).catch(() => {});

        await client.query(
            `ALTER TABLE IF EXISTS listing_verifications
                DROP CONSTRAINT IF EXISTS listing_verifications_property_type_check;`
        ).catch(() => {});

        await client.query(`
            ALTER TABLE IF EXISTS listing_verifications
                ADD CONSTRAINT listing_verifications_property_type_check
                CHECK (
                    property_type IS NULL OR property_type IN (
                        'apartment','house','duplex','bungalow','land','commercial','villa','penthouse'
                    )
                );
        `).catch((e) =>
            console.error('[Startup] listing_verifications property_type_check skipped (non-fatal):', e.message)
        );
    } finally {
        client.release();
    }
}

async function ensureListingHistoryTable() {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(`
            CREATE TABLE IF NOT EXISTS listing_history (
                id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                listing_id      INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
                agency_id       UUID,
                edited_by_user  UUID,
                edit_source     VARCHAR NOT NULL DEFAULT 'agency',
                snapshot        JSONB NOT NULL,
                changed_fields  TEXT[] DEFAULT '{}',
                created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `);
        await client.query('CREATE INDEX IF NOT EXISTS idx_listing_history_listing_id ON listing_history(listing_id)');
        await client.query('CREATE INDEX IF NOT EXISTS idx_listing_history_created_at ON listing_history(created_at DESC)');
        await client.query('COMMIT');
    } catch (e) {
        await client.query('ROLLBACK');
        console.error('[Startup] listing_history table setup skipped (non-fatal):', e.message);
    } finally {
        client.release();
    }
}

/**
 * Open Buildings recheck writes imagery_source='google_open_buildings_v3', but the
 * 002-era CHECK only allowed satellite vendors. Without this widen, the UPDATE
 * aborts the recheck transaction (even when JS catches the error).
 */
async function ensureListingVerificationImagerySource() {
    const client = await pool.connect();
    try {
        await client.query(
            `ALTER TABLE IF EXISTS listing_verifications
                DROP CONSTRAINT IF EXISTS listing_verifications_imagery_source_check;`
        ).catch(() => {});

        await client.query(`
            ALTER TABLE IF EXISTS listing_verifications
                ADD CONSTRAINT listing_verifications_imagery_source_check
                CHECK (
                    imagery_source IS NULL OR imagery_source IN (
                        'sentinel_2',
                        'planet',
                        'airbus',
                        'manual_drone',
                        'google_open_buildings_v3',
                        'google_maps_static'
                    )
                );
        `).catch((e) =>
            console.error('[Startup] listing_verifications imagery_source_check skipped (non-fatal):', e.message)
        );
    } finally {
        client.release();
    }
}

/**
 * Agency / WhatsApp UI taxonomy (finished, semi_finished, …) must not 500 when a
 * write path forgets to map to physical stages. Accept both sets; app code still
 * maps UI → physical for fraud / geospatial consumers.
 */
async function ensureListingVerificationConstructionStatus() {
    const client = await pool.connect();
    try {
        await client.query(
            `ALTER TABLE IF EXISTS listing_verifications
                DROP CONSTRAINT IF EXISTS listing_verifications_construction_status_check;`
        ).catch(() => {});

        await client.query(`
            ALTER TABLE IF EXISTS listing_verifications
                ADD CONSTRAINT listing_verifications_construction_status_check
                CHECK (
                    construction_status IS NULL OR construction_status IN (
                        'bare_land', 'excavation', 'foundation', 'walling',
                        'roofing', 'finishing', 'completed',
                        'finished', 'semi_finished', 'under_construction',
                        'off_plan', 'plots'
                    )
                );
        `).catch((e) =>
            console.error(
                '[Startup] listing_verifications construction_status_check skipped (non-fatal):',
                e.message,
            )
        );
    } finally {
        client.release();
    }
}

async function ensureListingPublishLog() {
    const client = await pool.connect();
    try {
        await client.query(`
            CREATE TABLE IF NOT EXISTS listing_publish_log (
                id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                property_id     INTEGER NOT NULL,
                published_by    VARCHAR,
                source_env      VARCHAR NOT NULL DEFAULT 'staging',
                dest_env        VARCHAR NOT NULL DEFAULT 'production',
                fields_snapshot JSONB,
                created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `).catch(() => {});
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_listing_publish_log_property_id
                ON listing_publish_log (property_id);
        `).catch(() => {});
    } finally {
        client.release();
    }
}

/**
 * Field Jobs (L3 Looker / L4 Survey) + vendor roster.
 * Idempotent safeguard so Cloud Run still gets tables if migration 046 was skipped.
 */
async function ensureFieldJobsInfra() {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(`
            CREATE TABLE IF NOT EXISTS field_vendors (
                id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                name        VARCHAR NOT NULL,
                phone       VARCHAR NOT NULL,
                role        VARCHAR NOT NULL CHECK (role IN ('looker', 'surveyor')),
                active      BOOLEAN NOT NULL DEFAULT true,
                notes       TEXT,
                created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_field_vendors_active
                ON field_vendors (active) WHERE active = true;
        `);
        await client.query(`
            CREATE TABLE IF NOT EXISTS field_jobs (
                id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                listing_id           TEXT NOT NULL,
                property_id          VARCHAR,
                title_snapshot       TEXT,
                address_snapshot     TEXT,
                tier                 VARCHAR NOT NULL CHECK (tier IN ('L3', 'L4')),
                kind                 VARCHAR NOT NULL CHECK (kind IN ('looker', 'survey_legal')),
                status               VARCHAR NOT NULL DEFAULT 'queued'
                                         CHECK (status IN (
                                             'queued', 'assigned', 'in_progress', 'submitted',
                                             'qa_pass', 'qa_fail', 'cancelled'
                                         )),
                vendor_id            UUID REFERENCES field_vendors(id) ON DELETE SET NULL,
                vendor_name          VARCHAR,
                vendor_phone         VARCHAR,
                notes                TEXT,
                evidence             JSONB NOT NULL DEFAULT '[]'::jsonb,
                checklist            JSONB NOT NULL DEFAULT '{}'::jsonb,
                evidence_token       VARCHAR NOT NULL UNIQUE,
                assigned_at          TIMESTAMPTZ,
                submitted_at         TIMESTAMPTZ,
                completed_at         TIMESTAMPTZ,
                whatsapp_sent_at     TIMESTAMPTZ,
                whatsapp_message_id  VARCHAR,
                whatsapp_error       TEXT,
                created_by           VARCHAR,
                created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_field_jobs_listing_id ON field_jobs (listing_id);
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_field_jobs_status ON field_jobs (status);
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_field_jobs_created_at ON field_jobs (created_at DESC);
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_field_jobs_evidence_token ON field_jobs (evidence_token);
        `);
        // Demo vendors: local/dev only. Never auto-seed on production Cloud Run.
        if (process.env.NODE_ENV !== 'production' && !process.env.K_SERVICE) {
            await client.query(`
                INSERT INTO field_vendors (name, phone, role, notes, active)
                SELECT v.name, v.phone, v.role, v.notes, true
                FROM (VALUES
                    ('Amina Looker — Abuja', '08031234567', 'looker', 'Demo Looker for Verification OS L3 jobs'),
                    ('Chidi Field Ops — Abuja', '08039876543', 'looker', 'Demo Looker residual coverage'),
                    ('Estate Survey Residual — FCT', '08035551234', 'surveyor', 'Demo L4 survey / legal residual')
                ) AS v(name, phone, role, notes)
                WHERE NOT EXISTS (
                    SELECT 1 FROM field_vendors fv
                    WHERE fv.phone = v.phone AND fv.role = v.role
                );
            `);
        } else {
            // Deactivate known demo seed phones if they already exist in prod
            await client.query(`
                UPDATE field_vendors
                SET active = false, updated_at = NOW()
                WHERE active = true
                  AND phone IN ('08031234567', '08039876543', '08035551234')
                  AND (notes ILIKE '%Demo%' OR name ILIKE '%Demo%' OR name ILIKE '%Residual%');
            `);
        }
        await client.query('COMMIT');
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('[Startup] field_jobs infra setup skipped (non-fatal):', e.message);
    } finally {
        client.release();
    }
}

/**
 * Authenticated captures (L2) + Verification OS certificates.
 * Idempotent safeguard parallel to field_jobs (046 / ensureFieldJobsInfra).
 */
async function ensureAuthenticatedCapturesInfra() {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(`
            CREATE TABLE IF NOT EXISTS authenticated_captures (
                id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                token           VARCHAR NOT NULL UNIQUE,
                listing_id      TEXT NOT NULL,
                status          VARCHAR NOT NULL DEFAULT 'pending'
                                    CHECK (status IN ('pending', 'in_progress', 'complete', 'expired')),
                required_shots  JSONB NOT NULL DEFAULT '[]'::jsonb,
                shots           JSONB NOT NULL DEFAULT '[]'::jsonb,
                geofence        JSONB,
                completed_at    TIMESTAMPTZ,
                created_by      VARCHAR,
                created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_auth_captures_listing_id
                ON authenticated_captures (listing_id);
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_auth_captures_status
                ON authenticated_captures (status);
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_auth_captures_token
                ON authenticated_captures (token);
        `);
        await client.query(`
            CREATE TABLE IF NOT EXISTS verification_os_certificates (
                id               VARCHAR PRIMARY KEY,
                listing_id       TEXT NOT NULL,
                tier             VARCHAR NOT NULL,
                badge            VARCHAR NOT NULL,
                trust_score      NUMERIC,
                coverage         JSONB NOT NULL DEFAULT '{}'::jsonb,
                findings_summary JSONB NOT NULL DEFAULT '[]'::jsonb,
                evidence_hashes  JSONB NOT NULL DEFAULT '[]'::jsonb,
                issued_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                issuer           VARCHAR NOT NULL DEFAULT 'Propabridge Verification OS',
                decision_source  VARCHAR NOT NULL,
                content_hash     VARCHAR NOT NULL,
                created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_vos_certs_listing_id
                ON verification_os_certificates (listing_id);
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_vos_certs_issued_at
                ON verification_os_certificates (issued_at DESC);
        `);
        // Seller-ops columns (048) — invite/nudge tracking + intake enqueue bridge
        await client.query(`
            ALTER TABLE authenticated_captures
                ADD COLUMN IF NOT EXISTS invite_sent_at TIMESTAMPTZ,
                ADD COLUMN IF NOT EXISTS nudge_sent_at TIMESTAMPTZ,
                ADD COLUMN IF NOT EXISTS seller_phone VARCHAR,
                ADD COLUMN IF NOT EXISTS requested_items JSONB,
                ADD COLUMN IF NOT EXISTS collected_fields JSONB NOT NULL DEFAULT '{}'::jsonb;
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_auth_captures_nudge
                ON authenticated_captures (status, invite_sent_at)
                WHERE nudge_sent_at IS NULL AND status IN ('pending', 'in_progress');
        `).catch(() => {});
        await client.query(`
            ALTER TABLE pending_listings
                ADD COLUMN IF NOT EXISTS enqueued_listing_id TEXT,
                ADD COLUMN IF NOT EXISTS agency_id UUID;
        `).catch(() => {});
        await client.query(`
            ALTER TABLE agencies
                ADD COLUMN IF NOT EXISTS wa_invite_sent_at TIMESTAMPTZ;
        `).catch(() => {});
        await client.query('COMMIT');
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('[Startup] authenticated_captures infra setup skipped (non-fatal):', e.message);
    } finally {
        client.release();
    }
}

/**
 * Intake outreach audit + last inbound receipt (ops anti-dupe cues).
 * Idempotent — safe on every boot.
 */
async function ensureIntakeOutreachInfra() {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(`
            CREATE TABLE IF NOT EXISTS intake_outreach_events (
                id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                pending_listing_id  UUID,
                listing_id          TEXT,
                capture_token       TEXT,
                agency_id           UUID,
                phone               TEXT NOT NULL,
                kind                TEXT NOT NULL
                                        CHECK (kind IN (
                                            'capture_request',
                                            'missing_info',
                                            'capture_nudge',
                                            'price_suggest',
                                            'agency_invite'
                                        )),
                status              TEXT NOT NULL DEFAULT 'sent'
                                        CHECK (status IN ('sent', 'failed', 'mock', 'skipped')),
                message_sid         TEXT,
                message_preview     TEXT,
                metadata            JSONB NOT NULL DEFAULT '{}'::jsonb,
                sent_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_intake_outreach_pending_sent
                ON intake_outreach_events (pending_listing_id, sent_at DESC)
                WHERE pending_listing_id IS NOT NULL;
        `).catch(() => {});
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_intake_outreach_phone_sent
                ON intake_outreach_events (phone, sent_at DESC);
        `).catch(() => {});
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_intake_outreach_kind_pending
                ON intake_outreach_events (pending_listing_id, kind, sent_at DESC)
                WHERE pending_listing_id IS NOT NULL;
        `).catch(() => {});
        await client.query(`
            CREATE TABLE IF NOT EXISTS wa_inbound_receipts (
                phone_e164          TEXT PRIMARY KEY,
                last_received_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                message_sid         TEXT,
                body_preview        TEXT,
                source              TEXT NOT NULL DEFAULT 'twilio',
                updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_wa_inbound_receipts_received
                ON wa_inbound_receipts (last_received_at DESC);
        `).catch(() => {});
        // Widen kind CHECK for VOS decision + AI auto-notify (idempotent).
        await client.query(`
            ALTER TABLE intake_outreach_events
                DROP CONSTRAINT IF EXISTS intake_outreach_events_kind_check;
        `).catch(() => {});
        await client.query(`
            ALTER TABLE intake_outreach_events
                ADD CONSTRAINT intake_outreach_events_kind_check
                CHECK (kind IN (
                    'capture_request',
                    'missing_info',
                    'capture_nudge',
                    'price_suggest',
                    'agency_invite',
                    'needs_info_decision',
                    'rejected_decision',
                    'ai_needs_info'
                ));
        `).catch((e) => {
            console.warn('[Startup] outreach kind CHECK widen skipped:', e.message);
        });
        await client.query('COMMIT');
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('[Startup] intake_outreach infra setup skipped (non-fatal):', e.message);
    } finally {
        client.release();
    }
}

/**
 * Partner Network + Demand Desk drift healer (additive only).
 * Full schema lives in 050_partner_demand_os.sql; this covers the hot columns
 * if an earlier migration abort skipped 050.
 */
async function ensurePartnerDemandOs() {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(`
            ALTER TABLE IF EXISTS agencies
                ADD COLUMN IF NOT EXISTS inner_circle BOOLEAN NOT NULL DEFAULT FALSE;
        `);
        await client.query(`
            ALTER TABLE IF EXISTS agencies
                ADD COLUMN IF NOT EXISTS service_areas JSONB NOT NULL DEFAULT '[]'::jsonb;
        `);
        // pending status for public partner applications (idempotent)
        await client.query(`
            DO $$ BEGIN
                ALTER TABLE affiliates DROP CONSTRAINT IF EXISTS affiliates_status_check;
                ALTER TABLE affiliates ADD CONSTRAINT affiliates_status_check
                    CHECK (status IN ('active', 'paused', 'suspended', 'invited', 'pending'));
            EXCEPTION WHEN undefined_table THEN
                NULL;
            END $$;
        `);
        // previous_codes so renamed slugs keep resolving (migration 053)
        await client.query(`
            ALTER TABLE IF EXISTS affiliates
                ADD COLUMN IF NOT EXISTS previous_codes TEXT[] NOT NULL DEFAULT '{}'::text[];
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_affiliates_previous_codes
                ON affiliates USING GIN (previous_codes);
        `);
        await client.query('COMMIT');
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('[Startup] partner/demand OS safeguard skipped (non-fatal):', e.message);
    } finally {
        client.release();
    }
}

/**
 * Closer 5% ledger: widen affiliate_rewards.event_type for deal_closed,
 * store recorded consideration on affiliate_deals. Does not drop CPA history.
 */
async function ensureAffiliateCloserLedger() {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(`
            ALTER TABLE IF EXISTS affiliate_deals
                ADD COLUMN IF NOT EXISTS transaction_amount DECIMAL(15,2);
        `);
        await client.query(`
            ALTER TABLE IF EXISTS affiliate_deals
                ADD COLUMN IF NOT EXISTS lead_id VARCHAR(80);
        `);
        await client.query(`
            ALTER TABLE IF EXISTS affiliates
                ADD COLUMN IF NOT EXISTS coverage_areas TEXT[];
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_affiliate_deals_lead_id
                ON affiliate_deals (lead_id)
                WHERE lead_id IS NOT NULL;
        `);
        await client.query(`
            DO $$
            DECLARE
                r RECORD;
            BEGIN
                IF to_regclass('public.affiliate_rewards') IS NULL THEN
                    RETURN;
                END IF;
                FOR r IN
                    SELECT c.conname
                    FROM pg_constraint c
                    JOIN pg_class t ON c.conrelid = t.oid
                    WHERE t.relname = 'affiliate_rewards'
                      AND c.contype = 'c'
                      AND pg_get_constraintdef(c.oid) ILIKE '%event_type%'
                LOOP
                    EXECUTE format('ALTER TABLE affiliate_rewards DROP CONSTRAINT IF EXISTS %I', r.conname);
                END LOOP;
                ALTER TABLE affiliate_rewards
                    ADD CONSTRAINT affiliate_rewards_event_type_check
                    CHECK (event_type IN (
                        'click', 'wa_start', 'signup', 'inspection', 'close',
                        'listing_live', 'deal_closed'
                    ));
            END $$;
        `);
        await client.query('COMMIT');
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('[Startup] affiliate closer ledger safeguard skipped (non-fatal):', e.message);
    } finally {
        client.release();
    }
}

/**
 * Heal upcoming appointments missing denormalized lead_phone when the linked
 * lead (or session) has a phone. ADK book_viewing historically omitted these
 * columns; admin /scheduler/remind then failed with "no lead_phone".
 * Idempotent — safe on every boot. Returns { healed }.
 */

async function ensurePageEventsTable() {
    const client = await pool.connect();
    try {
        await client.query(`
            CREATE TABLE IF NOT EXISTS page_events (
                id SERIAL PRIMARY KEY,
                event VARCHAR(255) NOT NULL,
                session_id VARCHAR(255),
                properties JSONB DEFAULT '{}'::jsonb,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_page_events_event ON page_events(event);`).catch(()=>{});
        await client.query(`CREATE INDEX IF NOT EXISTS idx_page_events_created_at ON page_events(created_at);`).catch(()=>{});
        await client.query(`CREATE INDEX IF NOT EXISTS idx_page_events_session_id ON page_events(session_id);`).catch(()=>{});
    } catch (e) {
        console.warn('[Migrate] ensurePageEventsTable failed (pg-mem?):', e.message);
    } finally {
        client.release();
    }
}

async function healAppointmentLeadPhones() {
    const client = await pool.connect();
    try {
        // Prefer text-cast join (int vs varchar id drift). Scope to upcoming /
        // pending / confirmed so we do not rewrite ancient history noisily.
        const result = await client.query(`
            WITH candidates AS (
                SELECT a.id,
                       l.phone AS lead_phone,
                       COALESCE(NULLIF(TRIM(a.lead_name), ''), l.name) AS lead_name,
                       COALESCE(NULLIF(TRIM(a.lead_email), ''), l.email) AS lead_email
                FROM appointments a
                JOIN leads l ON l.id::text = a.lead_id::text
                WHERE (a.lead_phone IS NULL OR TRIM(a.lead_phone) = '')
                  AND l.phone IS NOT NULL AND TRIM(l.phone) <> ''
                  AND COALESCE(a.status, 'confirmed') NOT IN ('cancelled', 'completed')
                  AND (
                        (a.date IS NOT NULL AND a.date::text >= to_char(CURRENT_DATE, 'YYYY-MM-DD'))
                     OR (a.scheduled_at IS NOT NULL AND a.scheduled_at >= NOW() - INTERVAL '1 day')
                  )
            )
            UPDATE appointments a
            SET lead_phone = c.lead_phone,
                lead_name  = COALESCE(NULLIF(TRIM(a.lead_name), ''), c.lead_name, a.lead_name),
                lead_email = COALESCE(NULLIF(TRIM(a.lead_email), ''), c.lead_email, a.lead_email),
                updated_at = NOW()
            FROM candidates c
            WHERE a.id = c.id
            RETURNING a.id
        `);
        const healed = result.rowCount || 0;
        if (healed > 0) {
            console.log(`[Startup] Healed ${healed} upcoming appointment(s) missing lead_phone`);
        } else {
            console.log('[Startup] Appointment lead_phone heal: 0 rows needed');
        }
        return { healed };
    } catch (e) {
        console.error('[Startup] Appointment lead_phone heal skipped (non-fatal):', e.message);
        return { healed: 0, error: e.message };
    } finally {
        client.release();
    }
}

/**
 * Cache columns for Queue auto-run satellite + footprint checks.
 * Additive only — lets the admin UI reload last Gemini / footprint result
 * without re-running expensive vision on every open.
 */
async function ensureSatelliteVisionCacheColumns() {
    const client = await pool.connect();
    try {
        await client.query(`
            ALTER TABLE IF EXISTS listing_verifications
                ADD COLUMN IF NOT EXISTS satellite_vision_result JSONB,
                ADD COLUMN IF NOT EXISTS satellite_vision_at TIMESTAMPTZ,
                ADD COLUMN IF NOT EXISTS footprint_check_result JSONB,
                ADD COLUMN IF NOT EXISTS footprint_check_at TIMESTAMPTZ,
                ADD COLUMN IF NOT EXISTS sentinel_temporal_result JSONB,
                ADD COLUMN IF NOT EXISTS sentinel_temporal_at TIMESTAMPTZ,
                ADD COLUMN IF NOT EXISTS anomaly_checks_at TIMESTAMPTZ,
                ADD COLUMN IF NOT EXISTS location_accuracy JSONB,
                ADD COLUMN IF NOT EXISTS location_accuracy_at TIMESTAMPTZ;
        `);
    } catch (e) {
        console.error('[Startup] satellite vision cache columns skipped (non-fatal):', e.message);
    } finally {
        client.release();
    }
}

/**
 * Admin-togglable feature flags (Earth Engine cost control, etc.).
 * Additive only — empty table means env defaults apply.
 */
async function ensurePlatformSettingsTable() {
    const { ensurePlatformSettingsTable: ensure } = require('../services/platformSettings');
    return ensure();
}

/**
 * Listing pin location_intel JSONB (migration 052). Additive only —
 * measured Distance Matrix anchors; never invents drive times.
 */
async function ensureLocationIntelColumn() {
    const client = await pool.connect();
    try {
        await client.query(`
            ALTER TABLE IF EXISTS properties
                ADD COLUMN IF NOT EXISTS location_intel JSONB;
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_properties_location_intel_updated
                ON properties ((location_intel->>'updated_at'))
                WHERE location_intel IS NOT NULL;
        `).catch(() => {});
    } catch (e) {
        console.error('[Startup] location_intel column safeguard skipped (non-fatal):', e.message);
    } finally {
        client.release();
    }
}

/** Unified account: partners.user_id + agency_members (migration 055). */
/**
 * Ensure users.status exists (active | unsubscribed).
 * schema.sql defines it, but older prod DBs never received the column —
 * GET /auth/profile selects it and 500s without this safeguard.
 */
async function ensureUsersStatusColumn() {
    const client = await pool.connect();
    try {
        await client.query(`
            ALTER TABLE IF EXISTS users
                ADD COLUMN IF NOT EXISTS status VARCHAR DEFAULT 'active';
        `);
        await client.query(`
            DO $$
            BEGIN
              IF NOT EXISTS (
                SELECT 1 FROM pg_constraint WHERE conname = 'users_status_check'
              ) THEN
                ALTER TABLE users
                  ADD CONSTRAINT users_status_check
                  CHECK (status IN ('active', 'unsubscribed'));
              END IF;
            END $$;
        `).catch(() => {});
        await client.query(`
            UPDATE users SET status = 'active' WHERE status IS NULL;
        `).catch(() => {});
    } catch (e) {
        console.error('[Startup] users.status safeguard skipped (non-fatal):', e.message);
    } finally {
        client.release();
    }
}

async function ensureUnifiedAccountLinks() {
    const client = await pool.connect();
    try {
        await client.query(`
            ALTER TABLE IF EXISTS affiliates
                ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE SET NULL;
        `);
        await client.query(`
            CREATE UNIQUE INDEX IF NOT EXISTS idx_partners_user_id
                ON affiliates (user_id) WHERE user_id IS NOT NULL;
        `).catch(() => {});
        await client.query(`
            ALTER TABLE IF EXISTS agencies
                ADD COLUMN IF NOT EXISTS owner_user_id UUID REFERENCES users(id) ON DELETE SET NULL;
        `);
        await client.query(`
            CREATE TABLE IF NOT EXISTS agency_members (
                id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                agency_id   UUID NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
                role        TEXT NOT NULL DEFAULT 'owner'
                                CHECK (role IN ('owner', 'agent', 'viewer')),
                status      TEXT NOT NULL DEFAULT 'active'
                                CHECK (status IN ('active', 'invited', 'revoked')),
                created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                UNIQUE (user_id, agency_id)
            );
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_agency_members_user
                ON agency_members (user_id) WHERE status = 'active';
        `).catch(() => {});
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_agency_members_agency
                ON agency_members (agency_id) WHERE status = 'active';
        `).catch(() => {});

        // Staged account upgrades (Partner reuse partners.status; Agency uses this table)
        await client.query(`
            CREATE TABLE IF NOT EXISTS account_upgrade_requests (
                id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                stage         TEXT NOT NULL CHECK (stage IN ('partner', 'agency')),
                status        TEXT NOT NULL DEFAULT 'pending'
                                  CHECK (status IN ('pending', 'approved', 'rejected')),
                company_name  TEXT,
                phone         TEXT,
                email         TEXT,
                notes         TEXT,
                agency_id     UUID REFERENCES agencies(id) ON DELETE SET NULL,
                reviewed_at   TIMESTAMPTZ,
                created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_account_upgrade_user_stage
                ON account_upgrade_requests (user_id, stage, status);
        `).catch(() => {});
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_account_upgrade_pending
                ON account_upgrade_requests (created_at DESC)
                WHERE status = 'pending';
        `).catch(() => {});

        // Legacy backfill: link active partners → users by email when free
        await client.query(`
            UPDATE affiliates p
            SET user_id = u.id, updated_at = NOW()
            FROM users u
            WHERE p.user_id IS NULL
              AND p.email IS NOT NULL
              AND LOWER(p.email) = LOWER(u.email)
              AND p.status IN ('pending', 'invited', 'active')
              AND NOT EXISTS (
                SELECT 1 FROM partners p2 WHERE p2.user_id = u.id
              );
        `).catch((e) => console.warn('[Startup] partner user_id backfill:', e.message));

        // Legacy backfill: agency owners by matching login email (active)
        await client.query(`
            INSERT INTO agency_members (user_id, agency_id, role, status)
            SELECT u.id, a.id, 'owner', 'active'
            FROM agencies a
            JOIN users u ON LOWER(u.email) = LOWER(a.email)
            WHERE a.status = 'active'
              AND a.email IS NOT NULL
            ON CONFLICT (user_id, agency_id) DO UPDATE
              SET status = 'active', updated_at = NOW();
        `).catch((e) => console.warn('[Startup] agency_members backfill:', e.message));

        // Unified Sign in proves email ownership — activate stuck invited agencies
        // that already have a matching buyer user (accept-invite never completed).
        await client.query(`
            UPDATE agencies a
            SET status = 'active',
                owner_user_id = COALESCE(a.owner_user_id, u.id),
                username = COALESCE(
                    a.username,
                    LEFT(REGEXP_REPLACE(LOWER(TRIM(a.name)), '[^a-z0-9]+', '-', 'g'), 24)
                ),
                invite_token = NULL,
                invite_expires_at = NULL,
                updated_at = NOW()
            FROM users u
            WHERE a.status = 'invited'
              AND a.email IS NOT NULL
              AND LOWER(a.email) = LOWER(u.email);
        `).catch((e) => console.warn('[Startup] invited agency activate:', e.message));

        await client.query(`
            INSERT INTO agency_members (user_id, agency_id, role, status)
            SELECT u.id, a.id, 'owner', 'active'
            FROM agencies a
            JOIN users u ON LOWER(u.email) = LOWER(a.email)
            WHERE a.status = 'active'
              AND a.email IS NOT NULL
            ON CONFLICT (user_id, agency_id) DO UPDATE
              SET status = 'active', updated_at = NOW();
        `).catch((e) => console.warn('[Startup] agency_members post-activate backfill:', e.message));

        await client.query(`
            UPDATE agencies a
            SET owner_user_id = m.user_id, updated_at = NOW()
            FROM agency_members m
            WHERE m.agency_id = a.id
              AND m.role = 'owner'
              AND m.status = 'active'
              AND a.owner_user_id IS NULL;
        `).catch(() => {});
    } catch (e) {
        console.error('[Startup] unified account links safeguard skipped (non-fatal):', e.message);
    } finally {
        client.release();
    }
}

/**
 * Listing pricing extras (starts_at | per_sqm | …) + pending intake construction fields.
 * Idempotent — safe on every boot even if migration 058 has not been applied yet.
 */
async function ensureListingPricingDetails() {
    const client = await pool.connect();
    try {
        await client.query(`
            UPDATE properties SET details = '{}'::jsonb WHERE details IS NULL
        `).catch(() => {});
        await client.query(`
            ALTER TABLE properties ALTER COLUMN details SET DEFAULT '{}'::jsonb
        `).catch(() => {});
        await client.query(`
            ALTER TABLE pending_listings
                ADD COLUMN IF NOT EXISTS construction_status TEXT,
                ADD COLUMN IF NOT EXISTS pricing_unit TEXT,
                ADD COLUMN IF NOT EXISTS details JSONB NOT NULL DEFAULT '{}'::jsonb
        `).catch(() => {});
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_properties_details_pricing_unit
              ON properties ((details->>'pricing_unit'))
              WHERE details ? 'pricing_unit'
        `).catch(() => {});
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_pending_listings_construction
              ON pending_listings (construction_status)
              WHERE construction_status IS NOT NULL
        `).catch(() => {});
        console.log('[Startup] listing pricing / pending intake details ensured.');
    } catch (e) {
        console.error('[Startup] listing pricing details safeguard skipped (non-fatal):', e.message);
    } finally {
        client.release();
    }
}

/**
 * Pin provenance + lat/lng backfill (migration 059), repeated on every boot.
 *
 * runStartupMigrations aborts the whole remaining queue if any earlier file
 * fails, and this is the highest-value change in the verification pipeline — it
 * is what makes the geospatial checks see coordinates we already hold. So it
 * also runs as an unconditional, additive, idempotent safeguard.
 *
 * Returns the number of rows the backfill touched so the boot log can report it.
 */
async function ensurePinProvenance() {
    const client = await pool.connect();
    try {
        await client.query(`
            ALTER TABLE IF EXISTS properties
                ADD COLUMN IF NOT EXISTS pin_source      VARCHAR,
                ADD COLUMN IF NOT EXISTS pin_accuracy_m  NUMERIC,
                ADD COLUMN IF NOT EXISTS pin_observed_at TIMESTAMPTZ;
        `);
        await client.query(`
            DO $$
            BEGIN
              IF NOT EXISTS (
                SELECT 1 FROM pg_constraint WHERE conname = 'properties_pin_source_check'
              ) THEN
                ALTER TABLE properties
                  ADD CONSTRAINT properties_pin_source_check
                  CHECK (pin_source IS NULL OR pin_source IN (
                      'capture_gps','field_gps','manual','ops_verified',
                      'geocode','import','unknown'
                  ));
              END IF;
            END $$;
        `).catch(() => {});

        // Existing coordinates keep their value — we only record that we cannot
        // vouch for how they were obtained.
        const unknown = await client.query(`
            UPDATE properties
               SET pin_source = 'unknown'
             WHERE pin_source IS NULL
               AND latitude IS NOT NULL
               AND longitude IS NOT NULL;
        `).catch(() => ({ rowCount: 0 }));

        // Backfill only rows with no coordinate at all. Nigeria bounding box so
        // a bad geocode cannot plant a pin somewhere impossible.
        const backfilled = await client.query(`
            UPDATE properties p
               SET latitude        = (p.location_intel -> 'pin' ->> 'lat')::numeric,
                   longitude       = (p.location_intel -> 'pin' ->> 'lng')::numeric,
                   pin_source      = 'geocode',
                   pin_observed_at = CASE
                                         WHEN (p.location_intel ->> 'updated_at') ~ '^\\d{4}-'
                                         THEN (p.location_intel ->> 'updated_at')::timestamptz
                                         ELSE NOW()
                                     END,
                   updated_at      = NOW()
             WHERE p.deleted_at IS NULL
               AND (p.latitude IS NULL OR p.longitude IS NULL)
               AND (p.location_intel -> 'pin' ->> 'lat') ~ '^-?\\d+(\\.\\d+)?$'
               AND (p.location_intel -> 'pin' ->> 'lng') ~ '^-?\\d+(\\.\\d+)?$'
               AND (p.location_intel -> 'pin' ->> 'lat')::numeric BETWEEN 4 AND 14
               AND (p.location_intel -> 'pin' ->> 'lng')::numeric BETWEEN 2.5 AND 15;
        `);

        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_properties_pin_source
                ON properties (pin_source) WHERE pin_source IS NOT NULL;
        `).catch(() => {});

        return {
            provenance_stamped: unknown.rowCount || 0,
            pins_backfilled: backfilled.rowCount || 0,
        };
    } catch (e) {
        console.error('[Startup] pin provenance safeguard skipped (non-fatal):', e.message);
        return { provenance_stamped: 0, pins_backfilled: 0, error: e.message };
    } finally {
        client.release();
    }
}

/** Field-job QA evidence gate (migration 060). */
async function ensureFieldJobQaGate() {
    const client = await pool.connect();
    try {
        await client.query(`
            ALTER TABLE IF EXISTS field_jobs
                ADD COLUMN IF NOT EXISTS qa_evidence_ok     BOOLEAN,
                ADD COLUMN IF NOT EXISTS qa_gate_reason     TEXT,
                ADD COLUMN IF NOT EXISTS qa_gate_checked_at TIMESTAMPTZ;
        `);
        await client.query(`
            UPDATE field_jobs
               SET qa_evidence_ok = FALSE,
                   qa_gate_reason = 'Downgraded by evidence gate: qa_pass was granted without real evidence and/or a complete checklist. Public Field-verified badge withheld until a Looker re-attends. Ops record preserved.',
                   qa_gate_checked_at = COALESCE(qa_gate_checked_at, NOW())
             WHERE status = 'qa_pass'
               AND qa_evidence_ok IS NULL
               AND NOT (
                   EXISTS (
                       SELECT 1 FROM jsonb_array_elements(COALESCE(evidence, '[]'::jsonb)) e
                        WHERE e ->> 'url' ~* '^(https?://|data:image/)'
                   )
                   AND jsonb_typeof(COALESCE(checklist, '{}'::jsonb)) = 'object'
                   AND (SELECT COUNT(*) FROM jsonb_each(COALESCE(checklist, '{}'::jsonb))) > 0
                   AND NOT EXISTS (
                       SELECT 1 FROM jsonb_each(COALESCE(checklist, '{}'::jsonb)) c
                        WHERE c.value <> 'true'::jsonb
                   )
               );
        `).catch((e) => console.warn('[Startup] qa gate downgrade:', e.message));
        await client.query(`
            UPDATE field_jobs
               SET qa_evidence_ok = TRUE,
                   qa_gate_checked_at = COALESCE(qa_gate_checked_at, NOW())
             WHERE status = 'qa_pass' AND qa_evidence_ok IS NULL;
        `).catch(() => {});
    } catch (e) {
        console.error('[Startup] field-job QA gate safeguard skipped (non-fatal):', e.message);
    } finally {
        client.release();
    }
}

/** Outcome label table (migration 061). */
async function ensureVerificationOutcomes() {
    const client = await pool.connect();
    try {
        await client.query(`
            CREATE TABLE IF NOT EXISTS verification_outcomes (
                id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                listing_id      TEXT NOT NULL,
                verification_id UUID,
                label           VARCHAR NOT NULL,
                source          VARCHAR NOT NULL,
                source_ref      VARCHAR,
                observed_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                confidence      NUMERIC,
                note            TEXT,
                evidence_urls   JSONB NOT NULL DEFAULT '[]'::jsonb,
                snapshot        JSONB NOT NULL DEFAULT '{}'::jsonb,
                recorded_by     VARCHAR,
                created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `);
        // Two partial indexes, not one COALESCE expression: timestamptz→text is not
        // IMMUTABLE so Postgres refuses it in an index expression.
        await client.query(`
            CREATE UNIQUE INDEX IF NOT EXISTS idx_vo_dedupe_sourced
                ON verification_outcomes (listing_id, label, source, source_ref)
                WHERE source_ref IS NOT NULL;
        `).catch(() => {});
        await client.query(`
            CREATE UNIQUE INDEX IF NOT EXISTS idx_vo_dedupe_manual
                ON verification_outcomes (listing_id, label, source, observed_at)
                WHERE source_ref IS NULL;
        `).catch(() => {});
        for (const idx of [
            `CREATE INDEX IF NOT EXISTS idx_vo_listing ON verification_outcomes (listing_id)`,
            `CREATE INDEX IF NOT EXISTS idx_vo_label ON verification_outcomes (label)`,
            `CREATE INDEX IF NOT EXISTS idx_vo_observed_at ON verification_outcomes (observed_at DESC)`,
            `CREATE INDEX IF NOT EXISTS idx_vo_verification ON verification_outcomes (verification_id)`,
        ]) {
            await client.query(idx).catch(() => {});
        }
    } catch (e) {
        console.error('[Startup] verification_outcomes safeguard skipped (non-fatal):', e.message);
    } finally {
        client.release();
    }
}

/**
 * Widen appointments.status to include 'no_show' (migration 062).
 *
 * The agency route has accepted 'no_show' since it was written but the CHECK
 * constraint rejected it, so every no-show silently failed to save. It is also
 * the only cheap negative outcome label we can observe.
 */
async function ensureAppointmentNoShowStatus() {
    const client = await pool.connect();
    try {
        // Drop the old CHECK first so we can normalise outliers that would
        // block the widened constraint (seen on first prod deploy of 062).
        await client.query(`
            DO $$
            BEGIN
              IF EXISTS (
                SELECT 1 FROM pg_constraint
                 WHERE conrelid = 'appointments'::regclass
                   AND conname = 'appointments_status_check'
              ) THEN
                ALTER TABLE appointments DROP CONSTRAINT appointments_status_check;
              END IF;
            END $$;
        `).catch(() => {});

        const normalized = await client.query(`
            UPDATE appointments
               SET status = 'cancelled'
             WHERE status IS NULL
                OR TRIM(status) = ''
                OR LOWER(TRIM(status)) NOT IN (
                    'pending', 'confirmed', 'completed', 'cancelled', 'canceled',
                    'no_show', 'noshow', 'no show'
                )
        `).catch(() => ({ rowCount: 0 }));

        await client.query(`
            UPDATE appointments SET status = 'pending'   WHERE LOWER(TRIM(status)) = 'pending'   AND status <> 'pending';
            UPDATE appointments SET status = 'confirmed' WHERE LOWER(TRIM(status)) = 'confirmed' AND status <> 'confirmed';
            UPDATE appointments SET status = 'completed' WHERE LOWER(TRIM(status)) = 'completed' AND status <> 'completed';
            UPDATE appointments SET status = 'cancelled' WHERE LOWER(TRIM(status)) IN ('cancelled','canceled') AND status <> 'cancelled';
            UPDATE appointments SET status = 'no_show'
             WHERE LOWER(TRIM(REPLACE(status, ' ', '_'))) IN ('no_show','noshow') AND status <> 'no_show';
        `).catch(() => {});

        await client.query(`
            DO $$
            BEGIN
              IF NOT EXISTS (
                SELECT 1 FROM pg_constraint
                 WHERE conrelid = 'appointments'::regclass
                   AND conname = 'appointments_status_check_v2'
              ) THEN
                ALTER TABLE appointments
                  ADD CONSTRAINT appointments_status_check_v2
                  CHECK (status IN ('pending','confirmed','completed','cancelled','no_show'));
              END IF;
            END $$;
        `);
        if ((normalized.rowCount || 0) > 0) {
            console.log(`[Startup] appointment status normalised: ${normalized.rowCount} outlier row(s) → cancelled`);
        }
    } catch (e) {
        console.error('[Startup] appointment no_show safeguard skipped (non-fatal):', e.message);
    } finally {
        client.release();
    }
}

/**
 * Verification coverage KPI — the number that says whether the pin backfill
 * worked. Deliberately cheap enough to log on every boot: "how many live
 * listings can the geospatial pipeline actually see, and how many carry a
 * Verification OS tier".
 */
async function verificationCoverageSnapshot() {
    const client = await pool.connect();
    try {
        const { rows } = await client.query(`
            WITH live AS (
                SELECT p.id, p.property_id, p.latitude, p.longitude, p.pin_source,
                       p.location_intel
                  FROM properties p
                 WHERE p.deleted_at IS NULL
                   AND p.verification_status = 'verified'
            )
            SELECT
              (SELECT COUNT(*)::int FROM live) AS live_listings,
              (SELECT COUNT(*)::int FROM live
                WHERE latitude IS NOT NULL AND longitude IS NOT NULL) AS with_coordinates,
              (SELECT COUNT(*)::int FROM live
                WHERE location_intel -> 'pin' ->> 'lat' IS NOT NULL) AS with_location_intel_pin,
              (SELECT COUNT(*)::int FROM live
                WHERE (latitude IS NULL OR longitude IS NULL)
                  AND location_intel -> 'pin' ->> 'lat' IS NOT NULL) AS pin_not_yet_backfilled,
              -- "Usable" is the KPI that actually matters: a finite coordinate
              -- inside Nigeria, i.e. one the spatial checks will not skip.
              (SELECT COUNT(*)::int FROM live
                WHERE latitude BETWEEN 4 AND 14
                  AND longitude BETWEEN 2.5 AND 15) AS with_usable_coordinates,
              (SELECT COUNT(*)::int FROM live
                WHERE pin_source IN ('capture_gps','field_gps','manual','ops_verified')) AS with_observed_pin,
              (SELECT COUNT(*)::int FROM live l
                WHERE EXISTS (
                    SELECT 1 FROM verification_os_certificates c
                     WHERE c.listing_id = l.property_id OR c.listing_id = l.id::text
                )) AS with_vos_tier,
              (SELECT COUNT(*)::int FROM live l
                WHERE EXISTS (
                    SELECT 1 FROM listing_verifications lv
                     WHERE (lv.listing_id = l.property_id OR lv.listing_id = l.id::text)
                       AND lv.trust_score IS NOT NULL
                )) AS with_trust_score,
              (SELECT COUNT(*)::int FROM live l
                WHERE EXISTS (
                    SELECT 1 FROM listing_verifications lv
                     WHERE (lv.listing_id = l.property_id OR lv.listing_id = l.id::text)
                       AND lv.trust_score_band IS NOT NULL
                       AND lv.trust_score_band <> 'provisional'
                )) AS with_non_provisional_band
        `);
        return rows[0] || null;
    } catch (e) {
        return { error: e.message };
    } finally {
        client.release();
    }
}

/**
 * Media provenance hash table + capture gallery confirm columns (migration 063).
 */
async function ensureMediaProvenanceAndGallery() {
    const client = await pool.connect();
    try {
        await client.query(`
            CREATE TABLE IF NOT EXISTS media_content_hashes (
                content_hash     TEXT PRIMARY KEY,
                perceptual_hash  TEXT,
                listing_id       TEXT,
                url              TEXT,
                capture_id       UUID,
                shot_kind        TEXT,
                exif_gps_lat     DOUBLE PRECISION,
                exif_gps_lng     DOUBLE PRECISION,
                created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_mch_perceptual
                ON media_content_hashes (perceptual_hash)
                WHERE perceptual_hash IS NOT NULL;
        `).catch(() => {});
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_mch_listing
                ON media_content_hashes (listing_id)
                WHERE listing_id IS NOT NULL;
        `).catch(() => {});

        await client.query(`
            ALTER TABLE IF EXISTS property_media
                ADD COLUMN IF NOT EXISTS source VARCHAR(32),
                ADD COLUMN IF NOT EXISTS capture_id UUID,
                ADD COLUMN IF NOT EXISTS content_hash TEXT,
                ADD COLUMN IF NOT EXISTS perceptual_hash TEXT,
                ADD COLUMN IF NOT EXISTS public_ok BOOLEAN DEFAULT TRUE,
                ADD COLUMN IF NOT EXISTS gallery_confirmed_at TIMESTAMPTZ,
                ADD COLUMN IF NOT EXISTS gallery_confirmed_by TEXT;
        `);
        await client.query(`
            UPDATE property_media
               SET source = COALESCE(source, 'legacy'),
                   public_ok = COALESCE(public_ok, TRUE)
             WHERE source IS NULL OR public_ok IS NULL;
        `).catch(() => {});

        await client.query(`
            ALTER TABLE IF EXISTS authenticated_captures
                ADD COLUMN IF NOT EXISTS challenge_nonce TEXT,
                ADD COLUMN IF NOT EXISTS challenge_expires_at TIMESTAMPTZ,
                ADD COLUMN IF NOT EXISTS used_nonces JSONB DEFAULT '[]'::jsonb;
        `);

        await client.query(`
            ALTER TABLE IF EXISTS verification_documents
                ADD COLUMN IF NOT EXISTS ocr_result JSONB,
                ADD COLUMN IF NOT EXISTS ocr_at TIMESTAMPTZ,
                ADD COLUMN IF NOT EXISTS document_kind TEXT;
        `).catch(() => {});

        return { ok: true };
    } catch (e) {
        console.error('[Startup] media provenance safeguard skipped (non-fatal):', e.message);
        return { ok: false, error: e.message };
    } finally {
        client.release();
    }
}

module.exports = {
    runStartupMigrations,
    ensurePinProvenance,
    ensureFieldJobQaGate,
    ensureVerificationOutcomes,
    ensureAppointmentNoShowStatus,
    ensureMediaProvenanceAndGallery,
    verificationCoverageSnapshot,
    ensurePropertyTypeTaxonomy,
    ensureListingVerificationPropertyType,
    ensureListingVerificationImagerySource,
    ensureListingVerificationConstructionStatus,
    ensureNeighborhoodVerification,
    ensurePropertiesPropertyIdColumn,
    ensureAgencyIdentityColumns,
    ensureDeveloperConsolidation,
    ensureAppointmentsUpdatedAtColumn,
    ensureAppointmentSchedulingColumns,
    ensurePropertyTextMetadataAndAuditTables,
    ensureOpenBuildingsInfra,
    ensureLandMapInfra,
    ensurePaymentInfra,
    ensurePropertyMediaUrlConstraint,
    ensureListingHistoryTable,
    ensureListingPublishLog,
    ensureFieldJobsInfra,
    ensureAuthenticatedCapturesInfra,
    ensureIntakeOutreachInfra,
    ensurePartnerDemandOs,
    ensureAffiliateCloserLedger,
    ensureLocationIntelColumn,
    ensureSatelliteVisionCacheColumns,
    ensurePlatformSettingsTable,
    ensureUsersStatusColumn,
    ensureUnifiedAccountLinks,
    ensureListingPricingDetails,
    ensurePageEventsTable,
    healAppointmentLeadPhones,
};
