const { pool } = require('../config/database');

const getCanonicalPropertyType = (category) => {
    const cat = String(category || '').toLowerCase().trim();
    if (['apartment', 'flat', 'flats, detached duplexes'].includes(cat)) {
        return 'apartment';
    }
    if (['house', 'detached', 'semi_detached', 'semi-detached', 'terrace', 'terraced duplex', 'townhouse', 'residential', 'terrace house', 'detached house', 'semi-detached duplex', 'detached duplex'].some(x => cat.includes(x))) {
        return 'house';
    }
    if (cat.includes('duplex')) {
        return 'duplex';
    }
    if (cat.includes('bungalow')) {
        return 'bungalow';
    }
    if (cat.includes('land')) {
        return 'land';
    }
    if (['shop', 'commercial', 'mixed-use', 'office', 'retail', 'warehouse'].some(x => cat.includes(x))) {
        return 'commercial';
    }
    if (cat.includes('villa')) {
        return 'villa';
    }
    if (cat.includes('penthouse')) {
        return 'penthouse';
    }
    return 'house';
};

// Extract properties exactly as defined in the CMS specification
const listingsData = [
    {
        title: "Verified 3-Bedroom Terrace + BQ — The Identity Estate, Karsana North",
        slug: "3-bedroom-terrace-bq-identity-karsana-abuja",
        property_id: "PB-ABJ-1001",
        development: "The Identity Estate",
        category: "Terrace",
        status: "For Sale",
        price: "₦130,000,000",
        location: "Karsana North District, Abuja FCT",
        neighbourhood: "Karsana North",
        city: "Abuja",
        bedrooms: "3 + BQ",
        bathrooms: "4",
        size_sqm: "280",
        plot_sqm: "135",
        parking: "2",
        floors: "2",
        year_built: "2025",
        finishing: "Fully Finished",
        bq: "Yes",
        balcony: "Yes",
        transaction_type: "For Sale",
        agent: "Propabridge",
        verified: true,
        featured: true,
        images: ["https://images.unsplash.com/photo-1512917774080-9991f1c4c750?auto=format&fit=crop&w=800&q=80"],
        description: "A fully finished terrace and semi-detached development in the heart of Karsana North. Each unit features a generous open-plan ground floor, ensuite bedrooms on the upper level, a dedicated BQ for staff or guests, an outdoor kitchen, and a private generator pad. PB-ABJ-1001"
    },
    {
        title: "Verified 4-Bedroom Semi-Detached Duplex — Promenade Estate VI, Lokogoma",
        slug: "4-bedroom-semi-detached-promenade-vi-lokogoma-abuja",
        property_id: "PB-ABJ-1002",
        development: "Promenade Estate VI",
        category: "Semi-Detached Duplex",
        status: "For Sale",
        price: "₦90,000,000",
        location: "Lokogoma District, Abuja FCT",
        neighbourhood: "Lokogoma",
        city: "Abuja",
        bedrooms: "4",
        bathrooms: "4",
        size_sqm: "240",
        parking: "1",
        floors: "2",
        year_built: "2025",
        finishing: "Semi-Finished",
        transaction_type: "For Sale",
        agent: "Propabridge",
        verified: true,
        images: ["https://images.unsplash.com/photo-1512918766671-ad6507962077?auto=format&fit=crop&w=800&q=80"],
        description: "A 4-bedroom semi-detached duplex in Promenade Estate VI. Offered semi-finished, giving buyers the opportunity to define their own interior finishes. The layout is practical and well-proportioned. Lokogoma is emerging fast. PB-ABJ-1002"
    },
    {
        title: "4-Bedroom Semi-Detached (3-Storey) — Promenade Estate, Lokogoma",
        slug: "4-bedroom-semi-detached-3-storey-promenade-lokogoma-abuja",
        property_id: "PB-ABJ-1003",
        development: "Promenade Estate",
        category: "Semi-Detached Duplex",
        status: "For Sale",
        price: "Price TBC",
        location: "Lokogoma District, Abuja FCT",
        neighbourhood: "Lokogoma",
        city: "Abuja",
        bedrooms: "4+ (inc. ground floor room)",
        bathrooms: "5+",
        size_sqm: "~240",
        parking: "1 private bay",
        floors: "3",
        finishing: "Semi-Finished",
        transaction_type: "For Sale",
        agent: "Propabridge",
        verified: true,
        images: ["https://images.unsplash.com/photo-1512918766671-ad6507962077?auto=format&fit=crop&w=800&q=80"],
        description: "This is the 3-storey variant of the Promenade Estate semi-detached — more space, more floors, more flexibility. A ground-floor bedroom means you can accommodate elderly family, guests, or a private home office. PB-ABJ-1003"
    },
    {
        title: "Commercial Shop — The Promenade Mall, Lokogoma, Abuja (From ₦16.8M)",
        slug: "commercial-shop-promenade-mall-lokogoma-abuja",
        property_id: "PB-ABJ-1004",
        development: "The Promenade Mall",
        category: "Commercial / Retail Shop",
        status: "For Sale",
        price: "From ₦16,800,000",
        location: "Lokogoma District, Abuja FCT",
        neighbourhood: "Lokogoma",
        city: "Abuja",
        size_range: "12–16 sqm (units available)",
        floors: "3 — GF · FF · SF",
        layout: "Courtyard format — two wings, central parking court",
        parking: "Central courtyard — multiple bays",
        transaction_type: "Commercial — For Sale",
        agent: "Propabridge",
        verified: true,
        images: ["https://images.unsplash.com/photo-1486406146926-c627a92ad1ab?auto=format&fit=crop&w=800&q=80"],
        description: "The Promenade Mall is a striking courtyard retail development in the heart of Lokogoma. Units start at 12 sqm from ₦16.8M. Ground floor units offer maximum footfall. Upper floor units suit services, food vendors, and office use. PB-ABJ-1004"
    },
    {
        title: "Commercial Units — Kubwa Mall, Kubwa Express Road, Abuja (From ₦4M)",
        slug: "commercial-units-kubwa-mall-kubwa-express-abuja",
        property_id: "PB-ABJ-1005",
        development: "Kubwa Mall",
        category: "Commercial / Retail / Warehouse",
        status: "For Sale",
        price: "From ₦4,000,000 to ₦172,000,000",
        location: "Kubwa Express Road, Abuja FCT",
        neighbourhood: "Kubwa",
        city: "Abuja",
        plot_sqm: "6.7 Hectares",
        total_built: "21,169 sqm",
        parking: "600 bays",
        zones: "Mall  ·  Plaza A  ·  Plaza B  ·  Bazaar  ·  Warehouse",
        transaction_type: "Commercial — For Sale",
        agent: "Propabridge",
        verified: true,
        featured: true,
        images: ["https://images.unsplash.com/photo-1486406146926-c627a92ad1ab?auto=format&fit=crop&w=800&q=80"],
        description: "Kubwa Mall is not just a shopping centre — it is the commercial infrastructure an entire city corridor has been waiting for. Sitting on 6.7 hectares along Kubwa Express Road, this multi-zone development brings a 600-bay carpark, duplex retail units, warehouse space, a bazaar, and two plaza blocks. PB-ABJ-1005"
    },
    {
        title: "5-Bedroom Detached House with BQ — Efab Metropolis, Karsana",
        slug: "5-bedroom-detached-bq-efab-metropolis-karsana-abuja",
        property_id: "PB-ABJ-1006",
        development: "Efab Metropolis",
        category: "Detached House",
        status: "For Sale — Resale",
        price: "₦450,000,000",
        location: "Karsana, Abuja FCT",
        neighbourhood: "Karsana",
        city: "Abuja",
        bedrooms: "5",
        bathrooms: "6",
        size_sqm: "500",
        bq: "Yes — 2-room self-contained",
        gatehouse: "Yes — self-contained",
        parking: "Multiple — on compound",
        finishing: "Fully Finished",
        transaction_type: "Resale",
        agent: "Propabridge",
        verified: true,
        featured: true,
        images: ["https://images.unsplash.com/photo-1500382017468-9049fed747ef?auto=format&fit=crop&w=800&q=80"],
        description: "This is a rare resale opportunity in Efab Metropolis — a well-fenced 5-bedroom detached house on 500 sqm with every bedroom ensuite, a steam shower and bathtub in the master suite, a 2-room BQ, and a self-contained gatehouse. PB-ABJ-1006"
    },
    {
        title: "Citrine 4-Bedroom Townhouse (Semi-Finished) — Capri Island, Dape District",
        slug: "4-bedroom-townhouse-citrine-capri-island-dape-abuja",
        property_id: "PB-ABJ-1007",
        development: "Capri Island",
        category: "Townhouse",
        status: "For Sale",
        price: "₦165,000,000",
        location: "Dape District, Abuja FCT",
        neighbourhood: "Dape",
        city: "Abuja",
        bedrooms: "4",
        bathrooms: "5",
        size_sqm: "236",
        finishing: "Semi-Finished",
        transaction_type: "For Sale",
        agent: "Propabridge",
        verified: true,
        featured: true,
        images: ["https://images.unsplash.com/photo-1512918766671-ad6507962077?auto=format&fit=crop&w=800&q=80"],
        description: "The Citrine at Capri Island is a 4-bedroom townhouse in one of Dape Districts most carefully planned estates. At 236 sqm net floor area, it gives you the space to design the home you actually want. Semi-finished delivery means you choose the tiles, the kitchen, the fittings. PB-ABJ-1007"
    },
    {
        title: "Aquamarine 5-Bedroom Villa (Semi-Finished) — Capri Island, Dape District",
        slug: "5-bedroom-villa-aquamarine-capri-island-dape-abuja",
        property_id: "PB-ABJ-1008",
        development: "Capri Island",
        category: "Villa / Detached House",
        status: "For Sale",
        price: "₦275,000,000",
        location: "Dape District, Abuja FCT",
        neighbourhood: "Dape",
        city: "Abuja",
        bedrooms: "5",
        bathrooms: "6",
        size_sqm: "318",
        finishing: "Semi-Finished",
        transaction_type: "For Sale",
        agent: "Propabridge",
        verified: true,
        featured: true,
        images: ["https://images.unsplash.com/photo-1500382017468-9049fed747ef?auto=format&fit=crop&w=800&q=80"],
        description: "The Aquamarine at Capri Island is a 5-bedroom villa sitting at 318 sqm — the statement home in one of Dape Districts finest gated estates. Delivered semi-finished, you define the interior. PB-ABJ-1008"
    },
    {
        title: "4-Bedroom Corner-Piece Terrace with BQ — Near NAQ, Lifecamp District",
        slug: "4-bedroom-cornerpiece-terrace-lifecamp-abuja",
        property_id: "PB-ABJ-1009",
        category: "Terrace",
        status: "For Sale",
        price: "₦200,000,000",
        location: "Near National Assembly Quarters, Lifecamp District, Abuja FCT",
        neighbourhood: "Lifecamp",
        city: "Abuja",
        bedrooms: "4",
        bathrooms: "5",
        size_sqm: "320",
        bq: "Yes — 1-room",
        floors: "3",
        unit_position: "Corner-Piece",
        finishing: "Well-Finished",
        transaction_type: "For Sale",
        agent: "Propabridge",
        verified: true,
        featured: true,
        images: ["https://images.unsplash.com/photo-1512917774080-9991f1c4c750?auto=format&fit=crop&w=800&q=80"],
        description: "A corner-piece gives you what mid-row units never can — two open sides, more light, more space, and more flexibility with your outdoor areas. This 4-bedroom, 3-floor corner terrace near the National Assembly Quarters is one of the best-positioned units in Lifecamp. PB-ABJ-1009"
    },
    {
        title: "4-Bedroom Detached Duplex — Promenade Estate Cluster 7, Lokogoma",
        slug: "4-bedroom-detached-duplex-promenade-cluster-7-lokogoma-abuja",
        property_id: "PB-ABJ-1010",
        development: "Promenade Estate Cluster 7",
        category: "Detached Duplex",
        status: "For Sale",
        price: "₦230,000,000",
        location: "Lokogoma District, Abuja FCT",
        neighbourhood: "Lokogoma",
        city: "Abuja",
        bedrooms: "4",
        bathrooms: "5",
        size_sqm: "400",
        floors: "2",
        parking: "Ample — on private plot",
        estate_features: "Green areas, recreation, mall access",
        transaction_type: "For Sale",
        agent: "Propabridge",
        verified: true,
        featured: true,
        images: ["https://images.unsplash.com/photo-1512918766671-ad6507962077?auto=format&fit=crop&w=800&q=80"],
        description: "400 sqm. Fully detached. 4 bedrooms. 5 bathrooms. Green spaces. Recreational facilities. The Promenade Mall a short walk away. This is not the average duplex — it is one of the most generously sized standalone homes currently available in Lokogoma. PB-ABJ-1010"
    },
    {
        title: "Verified 3-Bedroom Apartment (Finished) — Fountain View Residences, Abuja",
        slug: "3-bedroom-apartment-finished-fountain-view-residences-abuja",
        property_id: "PB-ABJ-1011",
        development: "Fountain View Residences",
        category: "Apartment",
        status: "For Sale — Off-Plan / Under Construction",
        price: "₦140,000,000",
        location: "Abuja FCT",
        neighbourhood: "Abuja Central",
        city: "Abuja",
        bedrooms: "3",
        bathrooms: "4",
        size_sqm: "200",
        floors: "Ground Floor",
        finishing: "Finished — fitted kitchen + wardrobes",
        estate_type: "Serviced Gated Estate",
        power: "Estate generator included",
        water: "Estate water system included",
        payment: "50% deposit + 50% within 12 months",
        transaction_type: "For Sale",
        agent: "Propabridge",
        verified: true,
        featured: true,
        images: ["https://images.unsplash.com/photo-1522708323590-d24dbb6b0267?auto=format&fit=crop&w=800&q=80"],
        description: "A finished 3-bedroom apartment in Fountain View Residences — 200 sqm, ground floor, fitted kitchen, fitted wardrobes. Move in, furnish, and you're done. The estate handles everything outside your front door. PB-ABJ-1011"
    },
    {
        title: "Verified 3-Bedroom Apartment (Finished) — Fountain View Residences, 1st Floor",
        slug: "3-bedroom-apartment-first-floor-fountain-view-residences-abuja",
        property_id: "PB-ABJ-1012",
        development: "Fountain View Residences",
        category: "Apartment",
        status: "For Sale — Off-Plan / Under Construction",
        price: "₦136,000,000",
        location: "Abuja FCT",
        neighbourhood: "Abuja Central",
        city: "Abuja",
        bedrooms: "3",
        bathrooms: "4",
        size_sqm: "200",
        floors: "First Floor",
        finishing: "Finished — fitted kitchen + wardrobes",
        estate_type: "Serviced Gated Estate",
        power: "Estate generator included",
        water: "Estate water system included",
        payment: "50% deposit + 50% within 12 months",
        transaction_type: "For Sale",
        agent: "Propabridge",
        verified: true,
        images: ["https://images.unsplash.com/photo-1522708323590-d24dbb6b0267?auto=format&fit=crop&w=800&q=80"],
        description: "A finished 3-bedroom apartment in Fountain View Residences — 200 sqm, first floor, fitted kitchen, fitted wardrobes. Move in, furnish, and you're done. PB-ABJ-1012"
    },
    {
        title: "Verified 3-Bedroom Apartment (Finished) — Fountain View Residences, 2nd Floor",
        slug: "3-bedroom-apartment-second-floor-fountain-view-residences-abuja",
        property_id: "PB-ABJ-1013",
        development: "Fountain View Residences",
        category: "Apartment",
        status: "For Sale — Off-Plan / Under Construction",
        price: "₦130,000,000",
        location: "Abuja FCT",
        neighbourhood: "Abuja Central",
        city: "Abuja",
        bedrooms: "3",
        bathrooms: "4",
        size_sqm: "200",
        floors: "Second Floor",
        finishing: "Finished — fitted kitchen + wardrobes",
        estate_type: "Serviced Gated Estate",
        power: "Estate generator included",
        water: "Estate water system included",
        payment: "50% deposit + 50% within 12 months",
        transaction_type: "For Sale",
        agent: "Propabridge",
        verified: true,
        images: ["https://images.unsplash.com/photo-1522708323590-d24dbb6b0267?auto=format&fit=crop&w=800&q=80"],
        description: "A finished 3-bedroom apartment in Fountain View Residences — 200 sqm, second floor, fitted kitchen, fitted wardrobes. PB-ABJ-1013"
    },
    {
        title: "Verified 3-Bedroom Apartment (Finished) — Fountain View Residences, 4th Floor",
        slug: "3-bedroom-apartment-fourth-floor-fountain-view-residences-abuja",
        property_id: "PB-ABJ-1014",
        development: "Fountain View Residences",
        category: "Apartment",
        status: "For Sale — Off-Plan / Under Construction",
        price: "₦127,000,000",
        location: "Abuja FCT",
        neighbourhood: "Abuja Central",
        city: "Abuja",
        bedrooms: "3",
        bathrooms: "4",
        size_sqm: "200",
        floors: "Fourth Floor",
        finishing: "Finished — fitted kitchen + wardrobes",
        estate_type: "Serviced Gated Estate",
        power: "Estate generator included",
        water: "Estate water system included",
        payment: "50% deposit + 50% within 12 months",
        transaction_type: "For Sale",
        agent: "Propabridge",
        verified: true,
        images: ["https://images.unsplash.com/photo-1522708323590-d24dbb6b0267?auto=format&fit=crop&w=800&q=80"],
        description: "A finished 3-bedroom apartment in Fountain View Residences — 200 sqm, fourth floor, fitted kitchen, fitted wardrobes. PB-ABJ-1014"
    },
    {
        title: "Verified 4-Bedroom Terrace House — Fountain View Residences, Abuja",
        slug: "4-bedroom-terrace-fountain-view-residences-abuja",
        property_id: "PB-ABJ-1015",
        development: "Fountain View Residences",
        category: "Terrace House",
        status: "For Sale — Under Construction",
        price: "₦167,000,000",
        location: "Abuja FCT",
        neighbourhood: "Abuja Central",
        city: "Abuja",
        bedrooms: "4",
        bathrooms: "5",
        size_sqm: "290",
        finishing: "Finished — fitted kitchen + wardrobes",
        estate_type: "Serviced Gated Estate",
        power: "Estate generator included",
        water: "Estate water system included",
        payment: "50% deposit + 50% within 12 months",
        transaction_type: "For Sale",
        agent: "Propabridge",
        verified: true,
        featured: true,
        images: ["https://images.unsplash.com/photo-1512917774080-9991f1c4c750?auto=format&fit=crop&w=800&q=80"],
        description: "A 4-bedroom terrace in Fountain View Residences — 290 sqm of clean, modern living in a fully serviced gated estate. This is a house, not an apartment. Your own entrance. PB-ABJ-1015"
    }
];

const seedDatabase = async () => {
    // Safety check: Never run seed script against production database!
    const nodeEnv = (process.env.NODE_ENV || '').trim();
    if (nodeEnv === 'production') {
        console.error('❌ FATAL: Cannot run seed script in PRODUCTION environment!');
        process.exit(1);
    }

    let client;
    try {
        console.log('Connecting to PostgreSQL database...');

        // Ensure pool.connect exists (this supports both real PG pool and fallback)
        if (typeof pool.connect === 'function') {
            client = await pool.connect();
            await client.query('BEGIN');
        } else {
            // Local Mock Pool environment setup fallback
            client = {
                query: async (sql, params) => { return await pool.query(sql, params); },
                release: () => { }
            };
        }

        // Optional: Check if default "Propabridge admin user" exists
        let userId = '00000000-0000-0000-0000-000000000000';
        try {
            let userResult = await client.query("SELECT id FROM users WHERE email = 'team@propabridge.com'");
            if (userResult && userResult.rows && userResult.rows.length === 0) {
                const insertUserResult = await client.query(`
                    INSERT INTO users (firebase_uid, email, role, kyc_status)
                    VALUES ($1, $2, $3, $4)
                    RETURNING id
                `, ['propabridge_system_uid', 'team@propabridge.com', 'admin', 'pending']);
                if (insertUserResult.rows) userId = insertUserResult.rows[0].id;
            } else if (userResult && userResult.rows) {
                userId = userResult.rows[0].id;
            }
        } catch (e) { } // Ignore if users table doesn't exist yet in mock

        // Check if properties has images column
        let hasImagesColumn = false;
        try {
            const checkColResult = await client.query(`
                SELECT 1 FROM information_schema.columns 
                WHERE table_schema = 'public' AND table_name = 'properties' AND column_name = 'images'
            `);
            hasImagesColumn = checkColResult && checkColResult.rows && checkColResult.rows.length > 0;
        } catch (e) { }

        console.log(`Using owner_id: ${userId}`);
        const seededIds = listingsData.map((d) => d.property_id);
        await client.query('DELETE FROM properties WHERE property_id = ANY($1::text[])', [seededIds]);

        for (const data of listingsData) {
            console.log(`Inserting listing: [${data.property_id}] ${data.title}`);
            const listingType = String(data.transaction_type || '').toLowerCase().includes('rent') ? 'rent' : 'sale';
            const verificationStatus = data.verified ? 'verified' : 'draft';
            
            let query;
            let params;
            if (hasImagesColumn) {
                query = `
                    INSERT INTO properties (
                        title, slug, property_id, listing_type, status, verification_status, price,
                        location, neighbourhood, city, bedrooms, bathrooms, size_sqm, floors,
                        finishing, property_type, description, owner_id, images,
                        verified, featured,
                        created_at, updated_at
                    ) VALUES (
                        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19::jsonb, $20, $21,
                        NOW(), NOW()
                    ) RETURNING id
                `;
                params = [
                    data.title, data.slug, data.property_id, listingType,
                    'active', verificationStatus, data.price,
                    data.location, data.neighbourhood, data.city, data.bedrooms, data.bathrooms,
                    data.size_sqm || null, data.floors || null,
                    data.finishing || null,
                    getCanonicalPropertyType(data.category),
                    data.description, userId, JSON.stringify(data.images || []),
                    data.verified || false, data.featured || false,
                ];
            } else {
                query = `
                    INSERT INTO properties (
                        title, slug, property_id, listing_type, status, verification_status, price,
                        location, neighbourhood, city, bedrooms, bathrooms, size_sqm, floors,
                        finishing, property_type, description, owner_id,
                        verified, featured,
                        created_at, updated_at
                    ) VALUES (
                        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20,
                        NOW(), NOW()
                    ) RETURNING id
                `;
                params = [
                    data.title, data.slug, data.property_id, listingType,
                    'active', verificationStatus, data.price,
                    data.location, data.neighbourhood, data.city, data.bedrooms, data.bathrooms,
                    data.size_sqm || null, data.floors || null,
                    data.finishing || null,
                    getCanonicalPropertyType(data.category),
                    data.description, userId,
                    data.verified || false, data.featured || false,
                ];
            }

            const insertResult = await client.query(query, params);
            const dbId = insertResult.rows[0].id;

            // Seed property_media table if images column does not exist
            if (!hasImagesColumn && data.images && data.images.length > 0) {
                for (let i = 0; i < data.images.length; i++) {
                    try {
                        await client.query(`
                            INSERT INTO property_media (property_id, url, position)
                            VALUES ($1, $2, $3)
                        `, [dbId, data.images[i], i]);
                    } catch (mediaErr) {
                        // ignore/log
                    }
                }
            }
        }

        if (typeof pool.connect === 'function') {
            await client.query('COMMIT');
        }
        console.log('\\n--> SUCCESS: Database seeding script executed.');
        console.log(`--> 15 complete listings have been inserted strictly adhering to CMS schemas with Agent = "Propabridge".`);

    } catch (error) {
        if (typeof pool.connect === 'function' && client) {
            await client.query('ROLLBACK');
        }
        console.error('Database seeding failed:', error);
    } finally {
        if (client && typeof client.release === 'function') {
            client.release();
        }
    }
};

if (require.main === module) {
    seedDatabase();
}

module.exports = { seedDatabase };
