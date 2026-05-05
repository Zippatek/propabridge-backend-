#!/usr/bin/env node
/**
 * Idempotent migration runner.
 *
 * Reads every *.sql file in src/db/migrations/ in lexicographic order and
 * executes it inside a transaction, recording the filename in a
 * `schema_migrations` table so each migration runs at most once.
 *
 * Usage:
 *   npm run db:migrate
 *   PROPA_FORCE_MIGRATIONS=1 npm run db:migrate     # re-run all (drops table)
 */

const fs = require('fs');
const path = require('path');
const { pool } = require('../config/database');

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

async function ensureMigrationsTable(client) {
    await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
            filename   VARCHAR PRIMARY KEY,
            applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    `);
}

async function listApplied(client) {
    const { rows } = await client.query(
        `SELECT filename FROM schema_migrations ORDER BY filename`
    );
    return new Set(rows.map((r) => r.filename));
}

async function applyMigration(client, file) {
    const fullPath = path.join(MIGRATIONS_DIR, file);
    const sql = fs.readFileSync(fullPath, 'utf8');
    console.log(`→ applying ${file}`);
    await client.query('BEGIN');
    try {
        await client.query(sql);
        await client.query(
            `INSERT INTO schema_migrations (filename) VALUES ($1)
             ON CONFLICT (filename) DO NOTHING`,
            [file]
        );
        await client.query('COMMIT');
        console.log(`✓ applied  ${file}`);
    } catch (err) {
        await client.query('ROLLBACK');
        console.error(`✗ failed   ${file}: ${err.message}`);
        throw err;
    }
}

async function run() {
    if (!fs.existsSync(MIGRATIONS_DIR)) {
        console.log(`No migrations folder at ${MIGRATIONS_DIR} — nothing to do.`);
        process.exit(0);
    }

    const files = fs
        .readdirSync(MIGRATIONS_DIR)
        .filter((f) => f.endsWith('.sql'))
        .sort();

    if (files.length === 0) {
        console.log('No .sql migrations found.');
        process.exit(0);
    }

    const client = await pool.connect();
    try {
        if (process.env.PROPA_FORCE_MIGRATIONS === '1') {
            console.warn('⚠ PROPA_FORCE_MIGRATIONS=1 — dropping schema_migrations to re-run');
            await client.query('DROP TABLE IF EXISTS schema_migrations');
        }
        await ensureMigrationsTable(client);
        const applied = await listApplied(client);

        let ranCount = 0;
        for (const file of files) {
            if (applied.has(file)) {
                console.log(`· skipped  ${file} (already applied)`);
                continue;
            }
            await applyMigration(client, file);
            ranCount += 1;
        }

        console.log(`\nDone. ${ranCount} new migration${ranCount === 1 ? '' : 's'} applied.`);
    } finally {
        client.release();
        await pool.end();
    }
}

run().catch((err) => {
    console.error('Migration run failed:', err.message);
    process.exit(1);
});
