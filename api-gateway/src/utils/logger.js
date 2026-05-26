/**
 * Simple structured logger for Cloud Run.
 * Outputs JSON to stdout/stderr which GCP picks up as structured logs.
 */

const LOG_LEVELS = {
    debug: 0,
    info: 1,
    warn: 2,
    error: 3
};

const log = (level, message, meta = {}) => {
    const minLevel = (process.env.LOG_LEVEL || 'info').toLowerCase();
    const currentPriority = LOG_LEVELS[level.toLowerCase()] ?? 1;
    const minPriority = LOG_LEVELS[minLevel] ?? 1;

    if (currentPriority < minPriority) {
        return;
    }

    const payload = {
        severity: level.toUpperCase(),
        message: message,
        timestamp: new Date().toISOString(),
        ...meta
    };
    
    if (level === 'error') {
        console.error(JSON.stringify(payload));
    } else {
        console.log(JSON.stringify(payload));
    }
};

module.exports = {
    info: (msg, meta) => log('info', msg, meta),
    error: (msg, meta) => log('error', msg, meta),
    warn: (msg, meta) => log('warn', msg, meta),
    debug: (msg, meta) => log('debug', msg, meta),
};
