#!/usr/bin/env node
/**
 * Seed complete demo dataset for the agency portal.
 *
 * Usage:
 *   node src/db/seed-demo-agency-full.js
 *
 * Idempotent: updates existing demo rows by stable keys.
 */

const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/database');

const DEMO = {
    email: 'demo@propabridge.com',
    password: 'demo123456',
    name: 'Demo Realty Agency',
    phone: '+2348000000001',
    address: '123 Demo Street, Wuse 2, Abuja',
    commissionRate: 0.05,
};

const LISTINGS = [
    {
        property_id: 'PB-ABJ-2001',
        title: '4BR Detached Duplex - Guzape',
        transaction_type: 'sale',
        price: '185000000',
        city: 'Abuja',
        neighbourhood: 'Guzape',
        bedrooms: '4',
        bathrooms: '5',
        status: 'active',
        verification_status: 'verified',
        images: ['/images/property-guzape-1.jpg'],
        views: 1320,
        favorites: 24,
        ageDays: 12,
    },
    {
        property_id: 'PB-ABJ-2002',
        title: '3BR Apartment - Maitama',
        transaction_type: 'rent',
        price: '6500000',
        city: 'Abuja',
        neighbourhood: 'Maitama',
        bedrooms: '3',
        bathrooms: '4',
        status: 'active',
        verification_status: 'verified',
        images: ['/images/property-maitama-1.jpg'],
        views: 940,
        favorites: 17,
        ageDays: 8,
    },
    {
        property_id: 'PB-ABJ-2003',
        title: '5BR Villa - Asokoro',
        transaction_type: 'sale',
        price: '420000000',
        city: 'Abuja',
        neighbourhood: 'Asokoro',
        bedrooms: '5',
        bathrooms: '6',
        status: 'active',
        verification_status: 'verified',
        images: ['/images/property-lokogoma-1.jpg'],
        views: 1660,
        favorites: 31,
        ageDays: 20,
    },
    {
        property_id: 'PB-LAG-2004',
        title: '2BR Flat - Lekki Phase 1',
        transaction_type: 'rent',
        price: '5200000',
        city: 'Lagos',
        neighbourhood: 'Lekki',
        bedrooms: '2',
        bathrooms: '3',
        status: 'pending',
        verification_status: 'submitted',
        images: [],
        views: 110,
        favorites: 3,
        ageDays: 2,
    },
    {
        property_id: 'PB-ABJ-2005',
        title: '4BR Terrace - Jahi',
        transaction_type: 'sale',
        price: '145000000',
        city: 'Abuja',
        neighbourhood: 'Jahi',
        bedrooms: '4',
        bathrooms: '4',
        status: 'sold',
        verification_status: 'verified',
        images: ['/images/property-gwarinpa-1.jpg'],
        views: 1880,
        favorites: 39,
        ageDays: 35,
    },
];

const LEADS = [
    { name: 'Aisha Bello', phone: '08031112223', email: 'aisha.bello@example.com', intent: 'BUY', budget: '200M', score: 93, status: 'new', property: 'PB-ABJ-2001', ageHours: 6 },
    { name: 'Ibrahim Sule', phone: '08042223334', email: 'ibrahim.sule@example.com', intent: 'BUY', budget: '450M', score: 96, status: 'contacted', property: 'PB-ABJ-2003', ageHours: 24 },
    { name: 'Ngozi Okafor', phone: '08053334445', email: 'ngozi.okafor@example.com', intent: 'RENT', budget: '7M', score: 88, status: 'viewing_scheduled', property: 'PB-ABJ-2002', ageHours: 48 },
    { name: 'David Eze', phone: '08064445556', email: 'david.eze@example.com', intent: 'BUY', budget: '150M', score: 79, status: 'converted', property: 'PB-ABJ-2005', ageHours: 264 },
    { name: 'Zainab Musa', phone: '08075556667', email: 'zainab.musa@example.com', intent: 'RENT', budget: '5M', score: 74, status: 'dead', property: 'PB-LAG-2004', ageHours: 432 },
];

const INSPECTIONS = [
    { buyer_name: 'Ngozi Okafor', buyer_phone: '08053334445', buyer_email: 'ngozi.okafor@example.com', property_id: 'PB-ABJ-2002', property_title: '3BR Apartment - Maitama', property_address: 'Maitama, Abuja', date: '2026-05-10', time: '10:30', status: 'confirmed', agent_name: 'Adewale Musa', agent_phone: '08010000001', ageHours: 48 },
    { buyer_name: 'Aisha Bello', buyer_phone: '08031112223', buyer_email: 'aisha.bello@example.com', property_id: 'PB-ABJ-2001', property_title: '4BR Detached Duplex - Guzape', property_address: 'Guzape, Abuja', date: '2026-05-12', time: '14:00', status: 'pending', agent_name: 'Grace Eze', agent_phone: '08010000002', ageHours: 24 },
    { buyer_name: 'Ibrahim Sule', buyer_phone: '08042223334', buyer_email: 'ibrahim.sule@example.com', property_id: 'PB-ABJ-2003', property_title: '5BR Villa - Asokoro', property_address: 'Asokoro, Abuja', date: '2026-04-20', time: '11:00', status: 'completed', agent_name: 'Adewale Musa', agent_phone: '08010000001', ageHours: 384 },
];

const COMMISSIONS = [
    { property_id: 'PB-ABJ-2005', property_title: '4BR Terrace - Jahi', buyer_name: 'David Eze', sale_price_ngn: 145000000, commission_rate: 0.05, status: 'paid', closing_date: '2026-04-18', paid_at: '2026-04-25', payout_reference: 'PB-PAYOUT-001', ageHours: 360 },
    { property_id: 'PB-ABJ-2001', property_title: '4BR Detached Duplex - Guzape', buyer_name: 'Aisha Bello', sale_price_ngn: 185000000, commission_rate: 0.05, status: 'in_escrow', closing_date: '2026-05-20', paid_at: null, payout_reference: null, ageHours: 72 },
    { property_id: 'PB-ABJ-2003', property_title: '5BR Villa - Asokoro', buyer_name: 'Ibrahim Sule', sale_price_ngn: 420000000, commission_rate: 0.05, status: 'pending', closing_date: '2026-06-01', paid_at: null, payout_reference: null, ageHours: 24 },
];

async function upsertDemoAgency() {
    const passwordHash = await bcrypt.hash(DEMO.password, 12);
    const existing = await pool.query(
        'SELECT id FROM agencies WHERE LOWER(email) = LOWER($1) LIMIT 1',
        [DEMO.email]
    );
    if (existing.rows.length > 0) {
        const id = existing.rows[0].id;
        await pool.query(
            `UPDATE agencies
             SET name = $1, password_hash = $2, commission_rate = $3, phone = $4, address = $5, status = 'active', updated_at = NOW()
             WHERE id = $6`,
            [DEMO.name, passwordHash, DEMO.commissionRate, DEMO.phone, DEMO.address, id]
        );
        return id;
    }
    const inserted = await pool.query(
        `INSERT INTO agencies (name, email, password_hash, commission_rate, phone, address, onboarded_by, status)
         VALUES ($1, LOWER($2), $3, $4, $5, $6, 'seed_script', 'active')
         RETURNING id`,
        [DEMO.name, DEMO.email, passwordHash, DEMO.commissionRate, DEMO.phone, DEMO.address]
    );
    return inserted.rows[0].id;
}

async function upsertListings(agencyId) {
    for (const l of LISTINGS) {
        const listingType = String(l.transaction_type || '').toLowerCase().includes('rent') ? 'rent' : 'sale';
        const existing = await pool.query(
            `SELECT id FROM properties WHERE agency_id = $1 AND property_id = $2 LIMIT 1`,
            [agencyId, l.property_id]
        );
        if (existing.rows.length > 0) {
            await pool.query(
                `UPDATE properties
                 SET title = $1, listing_type = $2, price = $3, city = $4, neighbourhood = $5,
                     bedrooms = $6, bathrooms = $7, status = $8, verification_status = $9,
                     images = $10::jsonb, views = $11, favorites = $12, updated_at = NOW()
                 WHERE id = $13`,
                [l.title, listingType, l.price, l.city, l.neighbourhood, l.bedrooms, l.bathrooms, l.status, l.verification_status, JSON.stringify(l.images), l.views, l.favorites, existing.rows[0].id]
            );
        } else {
            await pool.query(
                `INSERT INTO properties
                 (agency_id, property_id, title, listing_type, price, city, neighbourhood, bedrooms, bathrooms,
                  status, verification_status, images, views, favorites, created_at, updated_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,NOW() - ($16 * INTERVAL '1 day'),NOW())`,
                [agencyId, l.property_id, l.title, listingType, l.price, l.city, l.neighbourhood, l.bedrooms, l.bathrooms, l.status, l.verification_status, JSON.stringify(l.images), l.views, l.favorites, l.ageDays]
            );
        }
    }
}

async function upsertLeads(agencyId) {
    for (const l of LEADS) {
        const existing = await pool.query(
            `SELECT id FROM leads WHERE agency_id = $1 AND phone = $2 LIMIT 1`,
            [agencyId, l.phone]
        );
        const interest = JSON.stringify([l.property]);
        if (existing.rows.length > 0) {
            await pool.query(
                `UPDATE leads
                 SET name = $1, email = $2, intent = $3, budget = $4, score = $5, status = $6,
                     property_interest = $7::jsonb, updated_at = NOW()
                 WHERE id = $8`,
                [l.name, l.email, l.intent, l.budget, l.score, l.status, interest, existing.rows[0].id]
            );
        } else {
            await pool.query(
                `INSERT INTO leads
                 (id, agency_id, name, phone, email, intent, budget, score, status, property_interest, created_at, updated_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,NOW() - ($11 * INTERVAL '1 hour'),NOW())`,
                [uuidv4(), agencyId, l.name, l.phone, l.email, l.intent, l.budget, l.score, l.status, interest, l.ageHours]
            );
        }
    }
}

async function upsertInspections(agencyId) {
    for (const i of INSPECTIONS) {
        const existing = await pool.query(
            `SELECT id FROM appointments
             WHERE agency_id = $1 AND lead_phone = $2 AND property_id = $3 LIMIT 1`,
            [agencyId, i.buyer_phone, i.property_id]
        );
        if (existing.rows.length > 0) {
            await pool.query(
                `UPDATE appointments
                 SET lead_name = $1, lead_email = $2, property_title = $3, property_address = $4,
                     date = $5, time = $6, status = $7, agent_name = $8, agent_phone = $9
                 WHERE id = $10`,
                [i.buyer_name, i.buyer_email, i.property_title, i.property_address, i.date, i.time, i.status, i.agent_name, i.agent_phone, existing.rows[0].id]
            );
        } else {
            await pool.query(
                `INSERT INTO appointments
                 (id, agency_id, lead_name, lead_phone, lead_email, property_id, property_title, property_address,
                  date, time, status, agent_name, agent_phone, created_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,NOW() - ($14 * INTERVAL '1 hour'))`,
                [uuidv4(), agencyId, i.buyer_name, i.buyer_phone, i.buyer_email, i.property_id, i.property_title, i.property_address, i.date, i.time, i.status, i.agent_name, i.agent_phone, i.ageHours]
            );
        }
    }
}

async function upsertCommissions(agencyId) {
    for (const c of COMMISSIONS) {
        const commissionNgn = Math.round(c.sale_price_ngn * c.commission_rate);
        const existing = await pool.query(
            `SELECT id FROM commissions
             WHERE agency_id = $1 AND property_id = $2 AND buyer_name = $3 LIMIT 1`,
            [agencyId, c.property_id, c.buyer_name]
        );
        if (existing.rows.length > 0) {
            await pool.query(
                `UPDATE commissions
                 SET property_title = $1, sale_price_ngn = $2, commission_rate = $3, commission_ngn = $4,
                     status = $5, closing_date = $6, paid_at = $7, payout_reference = $8, updated_at = NOW()
                 WHERE id = $9`,
                [c.property_title, c.sale_price_ngn, c.commission_rate, commissionNgn, c.status, c.closing_date, c.paid_at, c.payout_reference, existing.rows[0].id]
            );
        } else {
            await pool.query(
                `INSERT INTO commissions
                 (id, agency_id, property_id, property_title, buyer_name, sale_price_ngn, commission_rate, commission_ngn,
                  status, closing_date, paid_at, payout_reference, created_at, updated_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW() - ($13 * INTERVAL '1 hour'),NOW())`,
                [uuidv4(), agencyId, c.property_id, c.property_title, c.buyer_name, c.sale_price_ngn, c.commission_rate, commissionNgn, c.status, c.closing_date, c.paid_at, c.payout_reference, c.ageHours]
            );
        }
    }
}

async function printCounts(agencyId) {
    const [listings, leads, inspections, commissions] = await Promise.all([
        pool.query('SELECT COUNT(*)::int AS count FROM properties WHERE agency_id = $1', [agencyId]),
        pool.query('SELECT COUNT(*)::int AS count FROM leads WHERE agency_id = $1', [agencyId]),
        pool.query('SELECT COUNT(*)::int AS count FROM appointments WHERE agency_id = $1', [agencyId]),
        pool.query('SELECT COUNT(*)::int AS count FROM commissions WHERE agency_id = $1', [agencyId]),
    ]);
    console.log('Seed complete for demo agency:');
    console.log(`- listings:    ${listings.rows[0].count}`);
    console.log(`- leads:       ${leads.rows[0].count}`);
    console.log(`- inspections: ${inspections.rows[0].count}`);
    console.log(`- commissions: ${commissions.rows[0].count}`);
}

async function main() {
    try {
        const agencyId = await upsertDemoAgency();
        await upsertListings(agencyId);
        await upsertLeads(agencyId);
        await upsertInspections(agencyId);
        await upsertCommissions(agencyId);
        await printCounts(agencyId);
        console.log(`Login: ${DEMO.email} / ${DEMO.password}`);
    } catch (err) {
        console.error('Seed failed:', err.message);
        process.exitCode = 1;
    } finally {
        await pool.end();
    }
}

main();
