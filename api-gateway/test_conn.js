const { Client } = require('pg');
require('dotenv').config();

async function test() {
    console.log('--- Database Connection Debug ---');
    console.log('Host:', process.env.DB_HOST);
    console.log('Port:', process.env.DB_PORT || 5432);
    console.log('User:', process.env.DB_USER);
    console.log('DB Name:', process.env.DB_NAME);
    console.log('SSL Config: { rejectUnauthorized: false }');
    console.log('---------------------------------');

    const config = {
        host: process.env.DB_HOST,
        port: parseInt(process.env.DB_PORT || 5432),
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        database: process.env.DB_NAME,
        ssl: { rejectUnauthorized: false },
        connectionTimeoutMillis: 15000, // Increased to 15s
    };

    const client = new Client(config);

    try {
        console.log('Attempting to connect (with SSL)...');
        await client.connect();
        console.log('✅ SUCCESS: Connected with SSL!');
        const res = await client.query('SELECT version()');
        console.log('Server version:', res.rows[0].version);
        await client.end();
    } catch (sslErr) {
        console.error('❌ SSL Connection failed:', sslErr.message);
        
        console.log('\nRetrying WITHOUT SSL...');
        const noSslClient = new Client({ ...config, ssl: false });
        try {
            await noSslClient.connect();
            console.log('✅ SUCCESS: Connected WITHOUT SSL!');
            const res = await noSslClient.query('SELECT version()');
            console.log('Server version:', res.rows[0].version);
            await noSslClient.end();
        } catch (noSslErr) {
            console.error('❌ Non-SSL Connection failed:', noSslErr.message);
            console.log('\nPossible issues:');
            console.log('1. The password in .env might have special characters needing double checks.');
            console.log('2. The server might be rejecting the user "'+process.env.DB_USER+'".');
            console.log('3. Firewall might be allowing TCP but dropping the Postgres protocol packets.');
            process.exit(1);
        }
    }
}

test();
