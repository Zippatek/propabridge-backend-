const express = require('express');
const router = express.Router();
const { pool, isMock } = require('../config/database');
const { auth } = require('../config/firebase');

router.get('/', async (req, res) => {
    const healthcheck = {
        status: 'UP',
        timestamp: new Date().toISOString(),
        service: 'api-gateway',
        uptime: process.uptime(),
        checks: {
            database: 'UNKNOWN',
            firebase: auth ? 'CONNECTED' : 'DISCONNECTED'
        }
    };

    try {
        if (isMock) {
            healthcheck.checks.database = 'MOCK';
        } else {
            const client = await pool.connect();
            await client.query('SELECT 1');
            client.release();
            healthcheck.checks.database = 'CONNECTED';
        }
    } catch (e) {
        healthcheck.checks.database = 'DISCONNECTED';
        healthcheck.status = 'DEGRADED';
    }

    if (healthcheck.status === 'DEGRADED') {
        res.status(503).json(healthcheck);
    } else {
        res.json(healthcheck);
    }
});

module.exports = router;
