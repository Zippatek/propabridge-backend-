const { Client } = require('pg');
const { v4: uuidv4 } = require('uuid');

const config = {
    user: 'propabridge_user',
    password: 'm4o.q-J%C1t-2`vM',
    host: '127.0.0.1',
    port: 5432,
    database: 'propabridge_staging',
    ssl: false
};

async function main() {
    const client = new Client(config);
    await client.connect();
    console.log('Connected to staging database.');

    try {
        await client.query('BEGIN');

        // 1. Get the user ID (recoverytest_12345@example.com)
        const userRes = await client.query("SELECT id, email FROM users WHERE email = 'recoverytest_12345@example.com'");
        if (userRes.rows.length === 0) {
            throw new Error("User recoverytest_12345@example.com not found.");
        }
        const user = userRes.rows[0];
        console.log(`Using user ID: ${user.id} (${user.email})`);

        // 2. Get property PB-ABJ-1001
        const propRes = await client.query("SELECT id, property_id, title FROM properties WHERE property_id = 'PB-ABJ-1001'");
        if (propRes.rows.length === 0) {
            throw new Error("Property PB-ABJ-1001 not found. Please run seed_listings.js first.");
        }
        const prop = propRes.rows[0];
        console.log(`Using property ID: ${prop.id} (${prop.property_id})`);

        // 3. Delete existing seed data to allow re-runs
        console.log('Cleaning up previous seed data...');
        await client.query("DELETE FROM payment_schedule WHERE reservation_id IN (SELECT id FROM plot_reservations WHERE user_id = $1)", [user.id]);
        await client.query("DELETE FROM plot_reservations WHERE user_id = $1", [user.id]);
        await client.query("DELETE FROM plots WHERE listing_id = 'PB-ABJ-1001'");
        await client.query("DELETE FROM appointments WHERE lead_id = $1", [user.id]);
        await client.query("DELETE FROM verification_documents WHERE verification_id IN (SELECT id FROM listing_verifications WHERE listing_id::text = $1)", [prop.property_id]);
        await client.query("DELETE FROM listing_verifications WHERE listing_id::text = $1", [prop.property_id]);

        // 4. Insert 1 Plot
        const plotId = uuidv4();
        console.log(`Inserting plot: ${plotId}`);
        await client.query(`
            INSERT INTO plots (
                id, listing_id, plot_number, label, geom, geojson, centroid_lat, centroid_lng, area_sqm, price, status, sort_order, created_at, updated_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW(), NOW())
        `, [
            plotId,
            prop.property_id,
            'Plot 42',
            'Plot 42 - Phase 1',
            null,
            null,
            9.05785,
            7.48928,
            500.0,
            130000000.0,
            'reserved',
            0
        ]);

        // 5. Insert 1 Plot Reservation
        const reservationId = uuidv4();
        console.log(`Inserting plot reservation: ${reservationId}`);
        await client.query(`
            INSERT INTO plot_reservations (
                id, plot_id, deposit_amount, amount_paid, balance, installments, expires_at, created_at, updated_at, total_price, listing_id, user_id, user_email, user_name, status, payment_plan
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW(), $8, $9, $10, $11, $12, $13, $14)
        `, [
            reservationId,
            plotId,
            26000000.0, // 20% deposit
            26000000.0,
            104000000.0,
            4,
            new Date(Date.now() + 90 * 24 * 60 * 60 * 1000), // expires in 90 days
            130000000.0,
            prop.property_id,
            user.id,
            user.email,
            'Recovery Test User',
            'active',
            'installments'
        ]);

        // 6. Insert Payment Schedule (4 installments)
        console.log('Inserting payment schedule...');
        const installmentAmount = 26000000.0;
        for (let seq = 1; seq <= 4; seq++) {
            const dueDate = new Date();
            dueDate.setMonth(dueDate.getMonth() + seq);
            await client.query(`
                INSERT INTO payment_schedule (
                    id, reservation_id, seq, due_date, amount, status, created_at
                ) VALUES ($1, $2, $3, $4, $5, $6, NOW())
            `, [
                uuidv4(),
                reservationId,
                seq,
                dueDate,
                installmentAmount,
                seq === 1 ? 'paid' : 'due' // mark first installment as paid, rest as due
            ]);
        }

        // 7. Insert Appointment (to link verification documents)
        console.log('Inserting appointment...');
        await client.query(`
            INSERT INTO appointments (
                id, property_id, property_title, lead_id, lead_name, lead_email, lead_phone, status, scheduled_at, created_at, updated_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW(), NOW())
        `, [
            uuidv4(),
            prop.property_id,
            prop.title,
            user.id,
            'Recovery Test User',
            user.email,
            '+234800000000',
            'completed'
        ]);

        // 8. Insert Listing Verification
        const verificationId = uuidv4();
        console.log(`Inserting listing verification: ${verificationId}`);
        await client.query(`
            INSERT INTO listing_verifications (
                id, listing_id, submission_channel, intent, property_type, asking_price_ngn, address_line, city, created_at, updated_at, trust_score, trust_score_band
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW(), $9, $10)
        `, [
            verificationId,
            prop.property_id,   // must match appointment.property_id for Documents JOIN
            'portal',
            'for_sale',
            'terrace',
            130000000.0,
            'The Identity Estate, Karsana North',
            'Abuja',
            85,
            'high'
        ]);

        // 9. Insert Verification Documents (Deed of Assignment, Certificate of Occupancy)
        console.log('Inserting verification documents...');
        const doc1Id = uuidv4();
        await client.query(`
            INSERT INTO verification_documents (
                id, verification_id, section, field, kind, url, sha256, note, created_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
        `, [
            doc1Id,
            verificationId,
            1,
            'deed_of_assignment',
            'deed_of_assignment',
            'https://storage.googleapis.com/propabridge-staging-docs/test_deed.pdf',
            'sha256hash12345',
            'Deed of Assignment - Registered'
        ]);

        const doc2Id = uuidv4();
        await client.query(`
            INSERT INTO verification_documents (
                id, verification_id, section, field, kind, url, sha256, note, created_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
        `, [
            doc2Id,
            verificationId,
            1,
            'c_of_o',
            'c_of_o',
            'https://storage.googleapis.com/propabridge-staging-docs/test_c_of_o.pdf',
            'sha256hash67890',
            'Certificate of Occupancy - Issued 2021'
        ]);

        await client.query('COMMIT');
        console.log('✅ Staging database seeding completed successfully!');
    } catch (e) {
        await client.query('ROLLBACK');
        console.error('Error during seeding:', e.message);
    } finally {
        await client.end();
    }
}

main().catch(console.error);
