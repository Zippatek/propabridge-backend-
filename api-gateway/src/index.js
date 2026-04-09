const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const xss = require('xss-clean');
const hpp = require('hpp');
require('dotenv').config();

const { errorHandler } = require('./middleware/error');
const healthRoutes = require('./routes/health');

const app = express();
const PORT = process.env.PORT || 3000;

// Security Middleware
app.use(helmet());
app.use(cors());
app.use(express.json());

// Prevent XSS attacks
app.use(xss());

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
app.use('/test', require('./routes/test'));
app.use('/auth', require('./routes/auth'));
app.use('/admin', require('./routes/admin'));
app.use('/listings', require('./routes/listings'));
app.use('/upload', require('./routes/upload'));

// Root endpoint
app.get('/', (req, res) => {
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
