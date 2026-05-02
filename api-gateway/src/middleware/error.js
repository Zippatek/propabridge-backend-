const logger = require('../utils/logger');

const errorHandler = (err, req, res, next) => {
    logger.error(err.message || 'Internal Server Error', {
        stack: err.stack,
        statusCode: err.statusCode || 500,
        path: req.path,
        method: req.method
    });

    const statusCode = err.statusCode || 500;
    const message = err.message || 'Internal Server Error';

    res.status(statusCode).json({
        status: 'error',
        statusCode,
        message,
    });
};

module.exports = { errorHandler };
