#!/usr/bin/env node
/**
 * Onboard a new affiliate agency from the CLI.
 *
 * Usage (interactive):
 *   npm run agency:onboard
 *
 * Usage (non-interactive — for CI / scripts):
 *   AGENCY_NAME="Sites & Lifestyle" \
 *   AGENCY_EMAIL=affiliateships@sitesandlifestyle.com \
 *   AGENCY_PASSWORD='strong-temp-password' \
 *   AGENCY_COMMISSION_RATE=0.05 \
 *   AGENCY_PHONE='+2348012345678' \
 *   AGENCY_ADDRESS='Wuse 2, Abuja' \
 *   npm run agency:onboard
 *
 * The agency receives the temp password out of band (WhatsApp / email). They
 * change it on first login (TODO: change-password endpoint in routes/agency.js).
 */

const readline = require('readline');
const bcrypt = require('bcryptjs');
const { pool } = require('../config/database');

function ask(question, { hidden = false } = {}) {
    return new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        if (hidden) {
            const stdin = process.openStdin();
            process.stdin.on('data', () => {});
            rl.question(question, (answer) => {
                rl.close();
                resolve(answer);
            });
            // Crude but works for this script
            rl._writeToOutput = () => {};
        } else {
            rl.question(question, (answer) => {
                rl.close();
                resolve(answer);
            });
        }
    });
}

async function getInput(envKey, prompt, opts) {
    if (process.env[envKey]) return process.env[envKey];
    return (await ask(prompt, opts)).trim();
}

async function main() {
    console.log('\n──── Propabridge — Onboard Agency ────\n');

    const name = await getInput('AGENCY_NAME', 'Agency name: ');
    const email = (await getInput('AGENCY_EMAIL', 'Email: ')).toLowerCase();
    const password = await getInput('AGENCY_PASSWORD', 'Temporary password (≥8 chars): ');
    const rateRaw = await getInput(
        'AGENCY_COMMISSION_RATE',
        'Commission rate (0–1, default 0.05): '
    );
    const phone = await getInput('AGENCY_PHONE', 'Phone (optional): ');
    const address = await getInput('AGENCY_ADDRESS', 'Address (optional): ');

    if (!name || !email || !password) {
        console.error('✗ name, email, password are all required');
        process.exit(1);
    }
    if (password.length < 8) {
        console.error('✗ password must be at least 8 characters');
        process.exit(1);
    }
    const rate = rateRaw ? Number(rateRaw) : 0.05;
    if (Number.isNaN(rate) || rate < 0 || rate > 1) {
        console.error('✗ commission rate must be between 0 and 1');
        process.exit(1);
    }

    const passwordHash = await bcrypt.hash(password, 12);

    try {
        const { rows } = await pool.query(
            `INSERT INTO agencies (name, email, password_hash, commission_rate, phone, address, onboarded_by)
             VALUES ($1, LOWER($2), $3, $4, $5, $6, 'cli')
             RETURNING id, name, email, status, commission_rate, created_at`,
            [name, email, passwordHash, rate, phone || null, address || null]
        );
        const a = rows[0];
        console.log('\n✓ Agency created:\n');
        console.log(`   ID:              ${a.id}`);
        console.log(`   Name:            ${a.name}`);
        console.log(`   Email:           ${a.email}`);
        console.log(`   Commission rate: ${(Number(a.commission_rate) * 100).toFixed(1)}%`);
        console.log(`   Status:          ${a.status}`);
        console.log(`   Created:         ${a.created_at}`);
        console.log('\n   Send the agency this temp password out of band; they change it on first login.\n');
    } catch (err) {
        if (err.code === '23505') {
            console.error(`✗ An agency with email "${email}" already exists.`);
        } else {
            console.error(`✗ Failed: ${err.message}`);
        }
        process.exit(1);
    } finally {
        await pool.end();
    }
}

main().catch((err) => {
    console.error('Onboard failed:', err.message);
    process.exit(1);
});
