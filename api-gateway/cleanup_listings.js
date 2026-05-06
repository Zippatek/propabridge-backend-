const { pool } = require('./src/config/database');

async function cleanupListings() {
    console.log("Starting cleanup: dropping 'listings' table and fixing foreign keys...");
    
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // 1. Remove foreign key constraints pointing to listings
        console.log("Updating foreign keys...");
        await client.query(`
            DO $$ BEGIN
                IF EXISTS (SELECT 1 FROM information_schema.table_constraints WHERE constraint_name = 'listing_verifications_listing_id_fkey') THEN
                    ALTER TABLE listing_verifications DROP CONSTRAINT listing_verifications_listing_id_fkey;
                END IF;
                IF EXISTS (SELECT 1 FROM information_schema.table_constraints WHERE constraint_name = 'admin_fraud_alerts_listing_id_fkey') THEN
                    ALTER TABLE admin_fraud_alerts DROP CONSTRAINT admin_fraud_alerts_listing_id_fkey;
                END IF;
            END $$;
        `);

        // 2. Point foreign keys to properties(id) instead
        // NOTE: This assumes the IDs in listing_verifications already match properties.id 
        // or that we are okay with them being unlinked for now until they are re-associated.
        await client.query(`
            ALTER TABLE listing_verifications 
            ADD CONSTRAINT listing_verifications_listing_id_fkey 
            FOREIGN KEY (listing_id) REFERENCES properties(id) ON DELETE CASCADE;
            
            ALTER TABLE admin_fraud_alerts 
            ADD CONSTRAINT admin_fraud_alerts_listing_id_fkey 
            FOREIGN KEY (listing_id) REFERENCES properties(id) ON DELETE CASCADE;
        `);

        // 3. Drop the table
        console.log("Dropping 'listings' table...");
        await client.query('DROP TABLE IF EXISTS listings CASCADE');

        await client.query('COMMIT');
        console.log("Cleanup complete! 'listings' table removed.");
    } catch (err) {
        await client.query('ROLLBACK');
        console.error("Cleanup failed:", err.message);
    } finally {
        client.release();
        process.exit();
    }
}

cleanupListings();
