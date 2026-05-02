const { Pool } = require('pg');
const { newDb } = require('pg-mem');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

let pool;
let isMock = false;

// Check for DB host
const hasCredentials = process.env.DB_HOST && process.env.DB_HOST !== 'localhost';

if (hasCredentials) {
    pool = new Pool({
        host: process.env.DB_HOST,
        port: process.env.DB_PORT || 5432,
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        database: process.env.DB_NAME,
        ssl: { rejectUnauthorized: false }
    });
} else {
    console.warn('⚠️  Database credentials missing or set to localhost. Switching to HARDCODED MOCK database.');
    isMock = true;
    
    // Simple mock that returns success for everything
    pool = {
        query: (text, params) => {
            console.log(`[Mock DB Query] ${text}`);
            // Return dummy data based on query type
            if (text.toLowerCase().includes('select')) {
                return Promise.resolve({ rows: [{ id: 'mock-id-123', title: 'Mock Listing', property_id: params ? params[0] : 'P123' }] });
            }
            return Promise.resolve({ rows: [{ id: 'mock-id-123' }], rowCount: 1 });
        },
        connect: () => Promise.resolve({
            query: (text, params) => {
                console.log(`[Mock DB Client Query] ${text}`);
                if (text.toLowerCase().includes('select')) {
                    return Promise.resolve({ rows: [{ id: 'mock-id-123', title: 'Mock Listing', property_id: params ? params[0] : 'P123' }] });
                }
                return Promise.resolve({ rows: [{ id: 'mock-id-123' }], rowCount: 1 });
            },
            release: () => {}
        }),
        on: () => {}
    };
}


const testConnection = async () => {
    if (isMock) return;
    try {
        const client = await pool.connect();
        console.log('Successfully connected to the live PostgreSQL database.');
        client.release();
    } catch (err) {
        console.error('Error connecting to the live database:', err.stack);
        console.warn('Fallback to mock DB might be required.');
    }
};

const closePool = async () => {
    if (isMock || !pool) return;
    try {
        await pool.end();
        console.log('PostgreSQL pool has ended.');
    } catch (err) {
        console.error('Error closing PostgreSQL pool:', err.stack);
    }
};

module.exports = { pool, testConnection, isMock, closePool };

