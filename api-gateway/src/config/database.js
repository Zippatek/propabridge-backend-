// Simple mock for Postgres Pool to test logic locally without DB setup
class MockPool {
    async query(queryText, params) {
        console.log('[MOCK DB Query]:', queryText, params);

        // Return dummy data based on the query type
        if (queryText.includes("SELECT id, name FROM clients")) {
            // Fake a user exists
            return { rows: [{ id: 'mock-client-id-123', name: 'John Doe' }] };
        }

        if (queryText.includes("INSERT INTO clients") || queryText.includes("INSERT INTO chat_sessions") || queryText.includes("UPDATE chat_sessions")) {
            return { rows: [{ id: 'mock-session-id-456' }] };
        }

        if (queryText.includes("SELECT title, price, location FROM listings")) {
            return {
                rows: [
                    { title: 'Test Apartment', price: 2000000, location: 'Gombe' },
                    { title: 'Luxury Villa', price: 5000000, location: 'Abuja' }
                ]
            };
        }

        if (queryText.includes("SELECT sender, message FROM chat_history")) {
            return { rows: [] }; // Empty history
        }

        if (queryText.includes("SELECT client_id FROM chat_sessions")) {
            return { rows: [{ client_id: 'mock-client-id-123' }] };
        }

        return { rows: [] };
    }
}

const pool = new MockPool();

const testConnection = async () => {
    console.log('Mock Database logic initialized successfully.');
};

module.exports = { pool, testConnection };
