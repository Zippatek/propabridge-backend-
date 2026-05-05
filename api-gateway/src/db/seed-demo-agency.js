#!/usr/bin/env node
/**
 * Seed demo agency for development/testing.
 *
 * Usage:
 *   node src/db/seed-demo-agency.js
 *
 * Creates demo@propabridge.com / demo123456 if it doesn't exist.
 * Idempotent — safe to run multiple times.
 */

const bcrypt = require('bcryptjs');
const { pool } = require('../config/database');

async function main() {
    const email = 'demo@propabridge.com';
    const password = 'demo123456';
    const name = 'Demo Realty Agency';

    try {
        const existing = await pool.query(
            'SELECT id FROM agencies WHERE LOWER(email) = LOWER($1) LIMIT 1',
            [email]
        );
        if (existing.rows.length > 0) {
            console.log(`✓ Demo agency already exists: ${email}`);
            await pool.end();
            return;
        }

        const passwordHash = await bcrypt.hash(password, 12);
        const { rows } = await pool.query(
            `INSERT INTO agencies (name, email, password_hash, commission_rate, phone, address, onboarded_by, status)
             VALUES ($1, LOWER($2), $3, $4, $5, $6, 'seed_script', 'active')
             RETURNING id, name, email, status`,
            [name, email, passwordHash, 0.05, '+2348000000001', '123 Demo Street, Wuse 2, Abuja']
        );
        const a = rows[0];
        console.log(`✓ Demo agency created:`);
        console.log(`   ID:     ${a.id}`);
        console.log(`   Name:   ${a.name}`);
        console.log(`   Email:  ${a.email}`);
        console.log(`   Status: ${a.status}`);
        console.log(`\n   Login:  demo@propabridge.com / demo123456`);
    } catch (err) {
        console.error('✗ Failed:', err.message);
        process.exit(1);
    } finally {
        await pool.end();
    }
}

main();
