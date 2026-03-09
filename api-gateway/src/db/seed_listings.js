const fs = require('fs');
const path = require('path');
const { pool } = require('../config/database');

const listingsData = [
    {
        title: "Verified 3-Bedroom Terrace + BQ — The Identity Estate, Karsana North",
        description: "A fully finished terrace and semi-detached development in the heart of Karsana North. Each unit features a generous open-plan ground floor, ensuite bedrooms on the upper level, a dedicated BQ for staff or guests, an outdoor kitchen, and a private generator pad. PB-0089-KN",
        price: 130000000,
        currency: "NGN",
        property_type: "residential",
        bedrooms: 4, // 3 + 1 BQ
        bathrooms: 4,
        area: 280,
        location: { city: "Abuja", neighborhood: "Karsana North", address: "The Identity Estate, Karsana North District, Abuja FCT" },
        status: "approved"
    },
    {
        title: "Verified 4-Bedroom Semi-Detached Duplex — Promenade Estate VI, Lokogoma",
        description: "A 4-bedroom semi-detached duplex in Promenade Estate VI. Offered semi-finished, giving buyers the opportunity to define their own interior finishes. Features 4 bedrooms across 2 floors, 1 covered parking bay per unit, and gated estate security. PB-0092-LK",
        price: 90000000,
        currency: "NGN",
        property_type: "residential",
        bedrooms: 4,
        bathrooms: 4,
        area: 240, // from second file
        location: { city: "Abuja", neighborhood: "Lokogoma", address: "Promenade Estate VI, Lokogoma District, Abuja FCT" },
        status: "approved"
    },
    {
        title: "4-Bedroom Semi-Detached (3-Storey) — Promenade Estate, Lokogoma",
        description: "This is the 3-storey variant of the Promenade Estate semi-detached — more space, more floors, more flexibility. A ground-floor bedroom means you can accommodate elderly family, guests, or a private home office. PB-0092B-LK",
        price: 0,
        currency: "NGN",
        property_type: "residential",
        bedrooms: 4,
        bathrooms: 5,
        area: 240,
        location: { city: "Abuja", neighborhood: "Lokogoma", address: "Promenade Estate, Lokogoma District, Abuja FCT" },
        status: "approved"
    },
    {
        title: "Commercial Shop — The Promenade Mall, Lokogoma, Abuja (From ₦16.8M)",
        description: "The Promenade Mall is a striking courtyard retail development in the heart of Lokogoma. Units start at 12 sqm from ₦16.8M. Ground floor units offer maximum footfall. PB-0093-LK-MALL",
        price: 16800000,
        currency: "NGN",
        property_type: "commercial",
        bedrooms: 0,
        bathrooms: 0,
        area: 12,
        location: { city: "Abuja", neighborhood: "Lokogoma", address: "The Promenade Mall, Lokogoma District, Abuja FCT" },
        status: "approved"
    },
    {
        title: "Commercial Units — Kubwa Mall, Kubwa Express Road, Abuja (From ₦4M)",
        description: "Kubwa Mall is not just a shopping centre — it is the commercial infrastructure an entire city corridor has been waiting for. Sitting on 6.7 hectares along Kubwa Express Road, this multi-zone development brings a 600-bay carpark, duplex retail units, warehouse space, a bazaar, and two plaza blocks. PB-0094-KW-MALL",
        price: 4000000,
        currency: "NGN",
        property_type: "commercial",
        bedrooms: 0,
        bathrooms: 0,
        area: 4,
        location: { city: "Abuja", neighborhood: "Kubwa", address: "Kubwa Mall, Kubwa Express Road (Service Lane), Abuja FCT" },
        status: "approved"
    },
    {
        title: "5-Bedroom Detached House with BQ — Efab Metropolis, Karsana",
        description: "This is a rare resale opportunity in Efab Metropolis — a well-fenced 5-bedroom detached house on 500 sqm with every bedroom ensuite, a steam shower and bathtub in the master suite, a 2-room BQ, and a self-contained gatehouse. Fully finished. PB-0095-KN-EFAB",
        price: 450000000,
        currency: "NGN",
        property_type: "residential",
        bedrooms: 5,
        bathrooms: 6,
        area: 500,
        location: { city: "Abuja", neighborhood: "Karsana", address: "Efab Metropolis, Karsana, Abuja FCT" },
        status: "approved"
    },
    {
        title: "Citrine 4-Bedroom Townhouse (Semi-Finished) — Capri Island, Dape District",
        description: "The Citrine at Capri Island is a 4-bedroom townhouse in one of Dape Districts most carefully planned estates. At 236 sqm net floor area, it gives you the space to design the home you actually want. Semi-finished delivery. PB-0096-DP-CITRINE",
        price: 165000000,
        currency: "NGN",
        property_type: "residential",
        bedrooms: 4,
        bathrooms: 5,
        area: 236,
        location: { city: "Abuja", neighborhood: "Dape", address: "Capri Island, Dape District, Abuja FCT" },
        status: "approved"
    },
    {
        title: "Aquamarine 5-Bedroom Villa (Semi-Finished) — Capri Island, Dape District",
        description: "The Aquamarine at Capri Island is a 5-bedroom villa sitting at 318 sqm — the statement home in one of Dape Districts finest gated estates. Delivered semi-finished, you define the interior. PB-0097-DP-AQUAMARINE",
        price: 275000000,
        currency: "NGN",
        property_type: "residential",
        bedrooms: 5,
        bathrooms: 6,
        area: 318,
        location: { city: "Abuja", neighborhood: "Dape", address: "Capri Island, Dape District, Abuja FCT" },
        status: "approved"
    },
    {
        title: "4-Bedroom Corner-Piece Terrace with BQ — Near NAQ, Lifecamp District",
        description: "A corner-piece gives you what mid-row units never can — two open sides, more light, more space, and more flexibility. This 4-bedroom, 3-floor corner terrace is 320 sqm, well-finished with a BQ. PB-0098-LC-TERRACE",
        price: 200000000,
        currency: "NGN",
        property_type: "residential",
        bedrooms: 4,
        bathrooms: 5,
        area: 320,
        location: { city: "Abuja", neighborhood: "Lifecamp", address: "Near National Assembly Quarters, Lifecamp District, Abuja FCT" },
        status: "approved"
    },
    {
        title: "4-Bedroom Detached Duplex — Promenade Estate Cluster 7, Lokogoma",
        description: "400 sqm. Fully detached. 4 bedrooms. 5 bathrooms. Green spaces. Recreational facilities. The Promenade Mall a short walk away. This is not the average duplex — it is one of the most generously sized standalone homes currently available in Lokogoma. PB-0099-LK-C7",
        price: 230000000,
        currency: "NGN",
        property_type: "residential",
        bedrooms: 4,
        bathrooms: 5,
        area: 400,
        location: { city: "Abuja", neighborhood: "Lokogoma", address: "Promenade Estate Cluster 7, Lokogoma District, Abuja FCT" },
        status: "approved"
    },
    {
        title: "Verified 3-Bedroom Apartment (Finished) — Fountain View Residences, Abuja (Ground Floor)",
        description: "A finished 3-bedroom apartment in Fountain View Residences — 200 sqm, ground floor, fitted kitchen, fitted wardrobes. PB-0100-FV-3BED-GF",
        price: 140000000,
        currency: "NGN",
        property_type: "apartment",
        bedrooms: 3,
        bathrooms: 4,
        area: 200,
        location: { city: "Abuja", neighborhood: "Fountain View", address: "Fountain View Residences, Abuja FCT" },
        status: "approved"
    },
    {
        title: "Verified 3-Bedroom Apartment (Finished) — Fountain View Residences, 1st Floor",
        description: "A finished 3-bedroom apartment in Fountain View Residences — 200 sqm, first floor, fitted kitchen, fitted wardrobes. PB-0101-FV-3BED-FF",
        price: 136000000,
        currency: "NGN",
        property_type: "apartment",
        bedrooms: 3,
        bathrooms: 4,
        area: 200,
        location: { city: "Abuja", neighborhood: "Fountain View", address: "Fountain View Residences, Abuja FCT" },
        status: "approved"
    },
    {
        title: "Verified 3-Bedroom Apartment (Finished) — Fountain View Residences, 2nd Floor",
        description: "A finished 3-bedroom apartment in Fountain View Residences — 200 sqm, second floor, fitted kitchen, fitted wardrobes. PB-0102-FV-3BED-SF",
        price: 130000000,
        currency: "NGN",
        property_type: "apartment",
        bedrooms: 3,
        bathrooms: 4,
        area: 200,
        location: { city: "Abuja", neighborhood: "Fountain View", address: "Fountain View Residences, Abuja FCT" },
        status: "approved"
    },
    {
        title: "Verified 3-Bedroom Apartment (Finished) — Fountain View Residences, 4th Floor",
        description: "A finished 3-bedroom apartment in Fountain View Residences — 200 sqm, fourth floor, fitted kitchen, fitted wardrobes. PB-0103-FV-3BED-4F",
        price: 127000000,
        currency: "NGN",
        property_type: "apartment",
        bedrooms: 3,
        bathrooms: 4,
        area: 200,
        location: { city: "Abuja", neighborhood: "Fountain View", address: "Fountain View Residences, Abuja FCT" },
        status: "approved"
    },
    {
        title: "Verified 4-Bedroom Terrace House — Fountain View Residences, Abuja",
        description: "A 4-bedroom terrace in Fountain View Residences — 290 sqm of clean, modern living in a fully serviced gated estate. This is a house, not an apartment. Your own entrance. PB-0104-FV-4BED-TERRACE",
        price: 167000000,
        currency: "NGN",
        property_type: "residential",
        bedrooms: 4,
        bathrooms: 5,
        area: 290,
        location: { city: "Abuja", neighborhood: "Fountain View", address: "Fountain View Residences, Abuja FCT" },
        status: "approved"
    }
];

const seedDatabase = async () => {
    const client = await pool.connect();

    try {
        console.log('Starting seed...');
        await client.query('BEGIN');

        // Check if there is a 'Propabridge Team' user
        let userResult = await client.query("SELECT id FROM users WHERE email = 'team@propabridge.com'");
        let userId;

        if (userResult.rows.length === 0) {
            console.log('Creating Propabridge Team user...');
            const insertUserResult = await client.query(`
                INSERT INTO users (firebase_uid, email, first_name, last_name, role)
                VALUES ($1, $2, $3, $4, $5)
                RETURNING id
            `, ['propabridge_system_uid', 'team@propabridge.com', 'Propabridge', 'Team', 'admin']);
            userId = insertUserResult.rows[0].id;
        } else {
            userId = userResult.rows[0].id;
        }

        console.log(`Using owner_id: ${userId}`);

        for (const data of listingsData) {
            console.log(`Inserting listing: ${data.title}`);
            await client.query(`
                INSERT INTO listings (
                    title, description, price, currency, property_type, bedrooms, bathrooms, area, location, status, owner_id
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            `, [
                data.title,
                data.description,
                data.price,
                data.currency,
                data.property_type,
                data.bedrooms,
                data.bathrooms,
                data.area,
                JSON.stringify(data.location),
                data.status,
                userId
            ]);
        }

        await client.query('COMMIT');
        console.log('Database seating completed successfully with 15 listings.');

    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Database seeding failed:', error);
    } finally {
        client.release();
        await pool.end();
    }
};

seedDatabase();
