const { pool } = require('./config/database');
async function run() {
    try {
        const result = await pool.query(
            `INSERT INTO properties (
                title, slug, description, price, property_type, intent, listing_type,
                bedrooms, bathrooms, location, address, city, neighborhood,
                status, verification_status, cover_image_url,
                title_type, created_at, updated_at
            ) VALUES (
                'Test', 'test-slug', 'Test desc', 1000, 'house', 'sell', 'sale',
                1, 1, 'Abuja', 'Abuja', 'Abuja', 'Abuja',
                'published', 'verified', null,
                'c_of_o', NOW(), NOW()
            ) RETURNING *`
        );
        console.log('Success:', result.rowCount);
    } catch (e) {
        console.error('Error:', e.message);
    } finally {
        process.exit();
    }
}
run();
