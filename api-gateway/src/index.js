const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const xss = require('xss-clean');
const hpp = require('hpp');
require('dotenv').config();

const { errorHandler } = require('./middleware/error');
const { pruneExpiredSessions } = require('./services/db');
const healthRoutes = require('./routes/health');
const logger = require('./utils/logger');

const swaggerUi = require('swagger-ui-express');
const YAML = require('yamljs');
const path = require('path');

const app = express();

// Trust Cloud Run / GCP load balancer proxy — required for express-rate-limit
// and accurate IP detection behind Google's front-end infrastructure.
app.set('trust proxy', true);
const PORT = process.env.PORT || 3000;

// Swagger UI Documentation
try {
  const swaggerDocument = YAML.load(path.join(__dirname, '../../propabridge-openapi.yaml'));
  app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));
} catch (e) {
  console.warn('⚠️ Swagger documentation not found or failed to load. /api-docs will be unavailable.');
}

// Security Middleware
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors());
app.use(express.json());

// Prevent XSS attacks (Temporarily disabled for Node 18+ compatibility with body-parser)
// app.use(xss());

// Prevent HTTP Param Pollution
app.use(hpp());

// Enforce HTTPS
app.use((req, res, next) => {
  if (process.env.NODE_ENV === 'production' && req.headers['x-forwarded-proto'] !== 'https') {
    return res.redirect(`https://${req.get('host')}${req.url}`);
  }
  next();
});

// Rate Limiting
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // limit each IP to 100 requests per windowMs
  validate: { xForwardedForHeader: false, default: true } // Avoid errors on Cloud Run
});
app.use(limiter);

// Request Logger
app.use((req, res, next) => {
  logger.info(`${req.method} ${req.path}`, {
    method: req.method,
    path: req.path,
    ip: req.ip,
    userAgent: req.get('user-agent')
  });
  next();
});

// Routes
app.use('/health', healthRoutes);

app.use('/auth', require('./routes/auth'));
app.use('/ai', require('./routes/ai'));
app.use('/leads', require('./routes/leads'));
app.use('/api', require('./routes/api'));
app.use('/scheduler', require('./routes/scheduler'));
app.use('/notifications', require('./routes/notifications'));
app.use('/admin', require('./routes/admin'));
app.use('/listings', require('./routes/listings'));
app.use('/upload', require('./routes/upload'));


// Serve static frontend for testing
app.use(express.static(path.join(__dirname, '../public')));

// API Status endpoint
app.get('/api-status', (req, res) => {
  res.json({
    name: '🏠 Propabridge AI Agent API',
    version: '2.0.0',
    status: 'running',
    ai: process.env.GEMINI_API_KEY ? 'Gemini connected' : 'Gemini key not set',
    whatsapp: process.env.TWILIO_ACCOUNT_SID ? 'Twilio connected' : 'Twilio not configured',
    endpoints: {
      chat: 'POST /ai/chat',
      session: 'GET /ai/session/:id',
      listings: 'GET /listings',
      leads: 'GET /leads',
      scheduler: 'POST /scheduler/book',
      notifications: 'POST /notifications/whatsapp',
      docs: 'GET /api-docs',
    },
  });
});

const http = require('http');
const { initSocket } = require('./utils/socket');

// Create HTTP server & bind Socket.io
const server = http.createServer(app);
initSocket(server);

// Global Error Handler
app.use(errorHandler);

server.listen(PORT, () => {
  logger.info(`API Gateway with WebSockets running on port ${PORT}`, { port: PORT });

  // Hourly session pruning — removes sessions inactive beyond SESSION_TTL_HOURS (default: 72h)
  const PRUNE_INTERVAL_MS = 60 * 60 * 1000; // every 1 hour
  setInterval(async () => {
    try {
      await pruneExpiredSessions();
    } catch (e) {
      logger.error(`[Scheduler] Session pruning failed: ${e.message}`, { error: e.stack });
    }
  }, PRUNE_INTERVAL_MS);
  logger.info(`[Scheduler] Session TTL pruning active (every 1h, TTL: ${process.env.SESSION_TTL_HOURS || 72}h)`);
});

// Graceful Shutdown
const gracefulShutdown = async (signal) => {
  logger.warn(`${signal} received. Starting graceful shutdown...`);
  
  // Close HTTP server
  server.close(() => {
    logger.info('HTTP server closed.');
    
    // Close Database pool
    const { closePool } = require('./config/database');
    closePool().then(() => {
      logger.info('Graceful shutdown complete.');
      process.exit(0);
    });
  });

  // Force shutdown after 10 seconds if graceful shutdown fails
  setTimeout(() => {
    logger.error('Could not close connections in time, forcefully shutting down');
    process.exit(1);
  }, 10000);
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
