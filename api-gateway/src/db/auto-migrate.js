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

module.exports = {
    runStartupMigrations,
    ensureAppointmentsUpdatedAtColumn,
    ensureAppointmentSchedulingColumns,
};
