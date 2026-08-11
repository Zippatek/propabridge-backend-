const { Client } = require('pg');
const client = new Client({ 
    host: '34.172.235.60',
    port: 5432,
    database: 'propabridge_db',
    user: 'propabridge_user',
    password: 'm4o.q-J%C1t-2`vM',
    ssl: { rejectUnauthorized: false } 
});

async function run() {
    await client.connect();
    
    // 1. Check all affiliate-related tables exist
    const tables = await client.query(`
        SELECT table_name FROM information_schema.tables 
        WHERE table_schema = 'public' 
        AND table_name IN ('affiliates', 'affiliate_sessions', 'attribution_locks', 'attribution_events', 'affiliate_rewards', 'affiliate_deals')
        ORDER BY table_name
    `);
    console.log('=== AFFILIATE TABLES IN CLOUD SQL ===');
    console.log(tables.rows.map(r => r.table_name));

    // 2. Check affiliates table columns
    const affiliateCols = await client.query(`
        SELECT column_name, data_type FROM information_schema.columns 
        WHERE table_name = 'affiliates' ORDER BY ordinal_position
    `);
    console.log('\n=== AFFILIATES TABLE COLUMNS ===');
    affiliateCols.rows.forEach(r => console.log(`  ${r.column_name} (${r.data_type})`));

    // 3. Check affiliate_deals table columns
    const dealCols = await client.query(`
        SELECT column_name, data_type FROM information_schema.columns 
        WHERE table_name = 'affiliate_deals' ORDER BY ordinal_position
    `);
    console.log('\n=== AFFILIATE_DEALS TABLE COLUMNS ===');
    dealCols.rows.forEach(r => console.log(`  ${r.column_name} (${r.data_type})`));

    // 4. Check affiliate_rewards table columns
    const rewardCols = await client.query(`
        SELECT column_name, data_type FROM information_schema.columns 
        WHERE table_name = 'affiliate_rewards' ORDER BY ordinal_position
    `);
    console.log('\n=== AFFILIATE_REWARDS TABLE COLUMNS ===');
    rewardCols.rows.forEach(r => console.log(`  ${r.column_name} (${r.data_type})`));

    // 5. Check attribution_events table columns
    const eventCols = await client.query(`
        SELECT column_name, data_type FROM information_schema.columns 
        WHERE table_name = 'attribution_events' ORDER BY ordinal_position
    `);
    console.log('\n=== ATTRIBUTION_EVENTS TABLE COLUMNS ===');
    eventCols.rows.forEach(r => console.log(`  ${r.column_name} (${r.data_type})`));

    // 6. Check schema_migrations for affiliate migration
    const migrations = await client.query(`
        SELECT filename, applied_at FROM schema_migrations 
        WHERE filename LIKE '%affiliate%' OR filename LIKE '%affiliate%'
        ORDER BY filename
    `);
    console.log('\n=== APPLIED AFFILIATE/AFFILIATE MIGRATIONS ===');
    migrations.rows.forEach(r => console.log(`  ${r.filename} (applied: ${r.applied_at})`));

    // 7. Try the actual query that the dashboard uses
    console.log('\n=== TESTING DASHBOARD QUERY ===');
    try {
        const result = await client.query(`
            SELECT p.id, p.code, p.name, p.phone, p.email, p.tier, p.status, p.notes, p.previous_codes, p.paystack_recipient_code, p.created_at,
            (SELECT COUNT(*)::int FROM attribution_events e WHERE e.affiliate_id = p.id) AS events_count,
            (SELECT COALESCE(SUM(amount_ngn),0)::int FROM affiliate_rewards r WHERE r.affiliate_id = p.id AND r.status = 'pending') AS pending_ngn,
            (SELECT COALESCE(SUM(amount_ngn),0)::int FROM affiliate_rewards r WHERE r.affiliate_id = p.id AND r.status = 'paid') AS paid_ngn
            FROM affiliates p ORDER BY p.created_at DESC LIMIT 5
        `);
        console.log(`SUCCESS! Got ${result.rows.length} affiliate rows`);
        if (result.rows.length > 0) {
            console.log('Sample row:', JSON.stringify(result.rows[0], null, 2));
        }
    } catch (err) {
        console.log('QUERY FAILED:', err.message);
    }

    await client.end();
}

run().catch(err => { console.error('FATAL:', err.message); process.exit(1); });
