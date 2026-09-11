const express = require('express');
const router = express.Router();
const db = require('../config/database');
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
        if (db.isMock) {
            healthcheck.checks.database = 'MOCK';
        } else {
            const result = await db.healthCheck(2000);
            if (result.ok) {
                healthcheck.checks.database = 'CONNECTED';
                healthcheck.checks.database_ms = result.ms;
            } else {
                healthcheck.checks.database = 'DISCONNECTED';
                healthcheck.checks.database_error = result.error;
                healthcheck.status = 'DEGRADED';
            }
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
