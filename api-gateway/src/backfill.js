const { pool } = require('./config/database');
const { normalizePropertyType } = require('./utils/normalizePropertyType');

async function backfill() {
    console.log('Starting backfill of previously approved pending listings...');
    
    try {
        const { rows: approvedPending } = await pool.query(
            `SELECT * FROM pending_listings WHERE status = 'approved'`
        );
        
        console.log(`Found ${approvedPending.length} approved pending listings.`);
        
        let inserted = 0;
        let errors = 0;
        
        for (const pending of approvedPending) {
            try {
                const title = `${pending.bedrooms ? pending.bedrooms + ' Bed ' : ''}${pending.property_type || 'Property'} for ${pending.intent === 'sell' ? 'Sale' : 'Rent'}`;
                const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + Date.now().toString(36) + Math.floor(Math.random() * 1000);
                const coverImage = Array.isArray(pending.photos) && pending.photos.length > 0 ? pending.photos[0] : null;
                
                let titleTypeStr = (pending.title_type || '').toLowerCase();
                let normalizedTitle = null;
                if (titleTypeStr.includes('c_of_o') || titleTypeStr.includes('certificate')) normalizedTitle = 'c_of_o';
                else if (titleTypeStr.includes('allocation')) normalizedTitle = 'allocation_letter';
                else if (titleTypeStr.includes('deed')) normalizedTitle = 'deed_of_assignment';
                else if (titleTypeStr.includes('governors') || titleTypeStr.includes('consent')) normalizedTitle = 'governors_consent';
                else if (titleTypeStr.includes('customary')) normalizedTitle = 'customary';
                else if (titleTypeStr.includes('r_of_o') || titleTypeStr.includes('right of')) normalizedTitle = 'r_of_o';
                
                const result = await pool.query(
                    `INSERT INTO properties (
                         title, slug, description, price, property_type, intent, listing_type,
                         bedrooms, bathrooms, location, address, city, neighborhood,
                         status, verification_status, cover_image_url,
                         title_type, created_at, updated_at
                     ) VALUES (
                         $1, $2, $3, $4, $5, $6, $7,
                         $8, $9, $10, $11, $12, $13,
                         'published', 'verified', $14,
                         $15, NOW(), NOW()
                     ) ON CONFLICT DO NOTHING RETURNING id`,
                    [
                        title, 
                        slug, 
                        pending.description || '', 
                        (pending.price || 0).toString(), 
                        normalizePropertyType(pending.property_type), 
                        pending.intent || 'sell', 
                        pending.intent === 'rent' ? 'rent' : 'sale',
                        pending.bedrooms ? pending.bedrooms.toString() : null, 
                        pending.bathrooms ? pending.bathrooms.toString() : null, 
                        pending.location || '', 
                        pending.location || '', 
                        'Abuja', 
                        pending.location || '',
                        coverImage, 
                        normalizedTitle
                    ]
                );
                
                if (result.rowCount > 0) {
                    inserted++;
                }
            } catch (err) {
                console.error(`Error backfilling pending listing ID ${pending.id}:`, err.message);
                errors++;
            }
        }
        
        console.log(`Backfill complete. Inserted: ${inserted}, Errors: ${errors}`);
    } catch (err) {
        console.error('Fatal error during backfill:', err.message);
    } finally {
        process.exit(0);
    }
}

backfill();
