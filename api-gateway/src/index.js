const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const xss = require('xss-clean');
const hpp = require('hpp');
require('dotenv').config();

const { errorHandler } = require('./middleware/error');
const healthRoutes = require('./routes/health');

const swaggerUi = require('swagger-ui-express');
const YAML = require('yamljs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

// Swagger UI Documentation
const swaggerDocument = YAML.load(path.join(__dirname, '../../propabridge-openapi.yaml'));
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));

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
  max: 100 // limit each IP to 100 requests per windowMs
});
app.use(limiter);

// Routes
app.use('/health', healthRoutes);

app.use('/ai', require('./routes/ai'));
app.use('/admin', require('./routes/admin'));
app.use('/listings', require('./routes/listings'));
app.use('/upload', require('./routes/upload'));

// Serve static frontend for testing
app.use(express.static(path.join(__dirname, '../public')));

// API Status endpoint
app.get('/api-status', (req, res) => {
  res.json({ message: 'PropaBridge API Gateway is running' });
});

const http = require('http');
const { initSocket } = require('./utils/socket');

// Create HTTP server & bind Socket.io
const server = http.createServer(app);
initSocket(server);

// Global Error Handler
app.use(errorHandler);

server.listen(PORT, () => {
  console.log(`API Gateway with WebSockets running on port ${PORT}`);
});
