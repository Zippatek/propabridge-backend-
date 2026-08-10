const logger = require('../utils/logger');

const errorHandler = (err, req, res, next) => {
    const statusCode = err.statusCode || err.status || 500;
    const message = err.message || 'Internal Server Error';
    const payloadTooLarge =
        statusCode === 413 ||
        err.type === 'entity.too.large' ||
        err.name === 'PayloadTooLargeError';

    // Avoid ERROR + full stack spam for routine oversized JSON bodies (client fixable).
    if (payloadTooLarge) {
        logger.warn(message || 'request entity too large', {
            statusCode: 413,
            path: req.path,
            method: req.method,
        });
    } else {
        logger.error(message, {
            stack: err.stack,
            statusCode,
            path: req.path,
            method: req.method,
        });
    }

    res.status(statusCode).json({
        status: 'error',
        statusCode,
        message,
    });
};

module.exports = { errorHandler };
