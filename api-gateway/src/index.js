const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const xss = require('xss-clean');
const hpp = require('hpp');
require('dotenv').config();

const { errorHandler } = require('./middleware/error');
const { pruneExpiredSessions } = require('./services/db');
const { pruneExpiredSessions: pruneAgencySessions } = require('./services/agency-auth');
const healthRoutes = require('./routes/health');
const logger = require('./utils/logger');

const swaggerUi = require('swagger-ui-express');
const YAML = require('yamljs');
const path = require('path');

const app = express();

// Trust ONE hop of proxy (Cloud Run's frontend). 'true' would let any
// caller spoof X-Forwarded-For and bypass the rate limiter. A specific
// numeric value (1 = first hop only) is the safe form on Cloud Run.
app.set('trust proxy', 1);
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
app.use(express.json({
  limit: '15mb',
  // Stash the raw body so the Paystack webhook can verify its HMAC signature.
  verify: (req, _res, buf) => { req.rawBody = buf; },
}));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

// Prevent XSS attacks (Temporarily disabled for Node 18+ compatibility with body-parser)
// app.use(xss());

// Prevent HTTP Param Pollution
app.use(hpp());

// Enforce HTTPS (Cloud Run terminates TLS). Behind AWS ALB :80 the load balancer
// overwrites X-Forwarded-Proto to "http" even when CloudFront viewers use HTTPS,
// so skip this redirect when DISABLE_HTTPS_REDIRECT=true (ECS dual-run).
app.use((req, res, next) => {
  if (
    process.env.NODE_ENV === 'production' &&
    process.env.DISABLE_HTTPS_REDIRECT !== 'true' &&
    req.headers['x-forwarded-proto'] !== 'https'
  ) {
    return res.redirect(`https://${req.get('host')}${req.url}`);
  }
  next();
});

// Rate Limiting
//
// Cloud Run dashboard Route Handlers share one egress IP. The old global
// 100/15min IP bucket returned 429 across ALL proxied traffic at once
// (admin pages, /api/account/capabilities, upgrade/partner|agency, settings).
//
// Trusted dashboard hops (valid x-admin-token or x-proxy-secret) SKIP the
// IP limiter entirely — auth already gates those routes. Public anonymous
// traffic stays IP-keyed.
const ADMIN_RATE_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';
const PROXY_RATE_SECRET = process.env.PROXY_SECRET || '';

function safeEqualStr(a, b) {
  if (!a || !b) return false;
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function isTrustedDashboardRequest(req) {
  if (safeEqualStr(req.headers['x-admin-token'], ADMIN_RATE_TOKEN)) return true;
  if (PROXY_RATE_SECRET && safeEqualStr(req.headers['x-proxy-secret'], PROXY_RATE_SECRET)) {
    return true;
  }
  return false;
}

const publicLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200, // anonymous / unauthenticated callers — still IP-keyed
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' },
  // Cloud Run / Express 5: disable IPv6 keyGenerator validation that aborts boot
  // on express-rate-limit ≥8.2 when using a custom req.ip key.
  validate: { xForwardedForHeader: false, trustProxy: false, keyGeneratorIpFallback: false },
  keyGenerator: (req) => req.ip || 'anonymous',
});

app.use((req, res, next) => {
  const p = req.path || '';
  // Skip health + public partner attribution so Cloud Run SSR (shared egress)
  // cannot silently drop /r/{code} click events.
  if (
    p === '/health' ||
    p.startsWith('/health/') ||
    p.startsWith('/partners/public/') ||
    p.startsWith('/affiliates/public/') ||
    p.startsWith('/verification-orders')
  ) {
    return next();
  }
  // Dashboard → gateway server-side proxies: never share the public IP bucket.
  if (isTrustedDashboardRequest(req)) {
    return next();
  }
  return publicLimiter(req, res, next);
});

// Healthcheck endpoint (Bypasses logging)
app.use('/health', healthRoutes);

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

// ──────────────────────────────────────────────────────────────────────────────
const { verifyTrustedProxy } = require('./middleware/auth');

// ──────────────────────────────────────────────────────────────────────────────
// PHASE 1 — OBSERVER MODE
// Routes below are split into PUBLIC and PRIVATE.
//
// PUBLIC  — no proxy secret required. Accessible to anonymous callers,
//           the ADK (direct DB), Framer forms, and search crawlers.
//
// PRIVATE — verifyTrustedProxy is prepended. In OBSERVE mode it logs
//           missing secrets but does not block. Set PROXY_ENFORCE=true
//           in both environments after reviewing Cloud Logs to enable
//           full 403 enforcement.
// ──────────────────────────────────────────────────────────────────────────────

// —— PUBLIC routes ——
app.use('/auth', require('./routes/auth'));          // mixed: login/register public; profile private (handled inside)
app.use('/ai', require('./routes/ai'));              // WhatsApp agent — public by design
app.use('/scheduler', require('./routes/scheduler'));// public booking
app.use('/listings', require('./routes/listings')); // public marketplace
app.use('/properties', require('./routes/properties'));
app.use('/neighborhoods', require('./routes/neighborhoods'));
app.use('/blogs', require('./routes/blogs'));
app.use('/newsletter', require('./routes/newsletter'));
app.use('/contact-messages', require('./routes/contact-messages'));
app.use('/events', require('./routes/events'));
app.use('/pending-listings', require('./routes/pending-listings'));
app.use('/internal/wa-inbound-receipt', require('./routes/wa-inbound-receipt'));
app.use('/internal/seller-pin', require('./routes/seller-pin'));
app.use('/feedbacks', require('./routes/feedback'));

// —— ADMIN / AGENCY routes —— (own separate token schemes, unaffected by proxy secret)
app.use('/admin', require('./routes/admin'));
app.use('/admin/property-audit', require('./routes/property-audit'));
{
  const { adminRouter: fieldJobsAdmin, publicRouter: fieldJobsPublic } = require('./routes/field-jobs');
  app.use('/admin/field-jobs', fieldJobsAdmin);
  app.use('/field-jobs/public', fieldJobsPublic);
}
{
  const {
    adminRouter: authCapturesAdmin,
    publicRouter: authCapturesPublic,
  } = require('./routes/authenticated-captures');
  app.use('/admin/authenticated-captures', authCapturesAdmin);
  app.use('/authenticated-captures/public', authCapturesPublic);
}
app.use('/admin/intake', require('./routes/intake-seller-ops'));
{
  // Dashboard bridge expects /admin/pending-listings/:id/enqueue-verification
  const pendingListings = require('./routes/pending-listings');
  const enqueueRouter = require('express').Router();
  const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';
  enqueueRouter.post('/:id/enqueue-verification', (req, res, next) => {
    if (req.headers['x-admin-token'] !== ADMIN_TOKEN) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    return pendingListings.enqueueVerificationHandler(req, res, next);
  });
  app.use('/admin/pending-listings', enqueueRouter);
}
// Realtor Affiliate Program (primary) + legacy /partners alias for older clients
app.use('/affiliates', require('./routes/affiliates'));
app.use('/partners', (req, _res, next) => {
  // Legacy partner token header → affiliate token
  if (req.headers['x-partner-token'] && !req.headers['x-affiliate-token']) {
    req.headers['x-affiliate-token'] = req.headers['x-partner-token'];
  }
  next();
}, require('./routes/affiliates'));
{
  const demandDesk = require('./routes/demand-desk');
  app.use('/demand-desk', demandDesk);
  app.use('/agency/demand-desk', demandDesk.agencyRouter);
}
app.use('/agency', require('./routes/agency'));

// —— PRIVATE routes —— (buyer dashboard proxy; require trusted Next.js origin)
app.use('/api',           verifyTrustedProxy, require('./routes/api'));
app.use('/leads',         require('./routes/leads'));
app.use('/landmap',       require('./routes/landmap'));
app.use('/payments',      require('./routes/payments'));
{
  const verificationOrders = require('./routes/verification-orders');
  app.use('/verification-orders', verificationOrders.publicRouter);
  app.use('/admin/verification-orders', verificationOrders.adminRouter);
}
app.use('/upload',        verifyTrustedProxy, require('./routes/upload'));
app.use('/notifications', verifyTrustedProxy, require('./routes/notifications'));
app.use('/call-recordings', verifyTrustedProxy, require('./routes/call-recordings'));


// Serve static frontend for testing
app.use(express.static(path.join(__dirname, '../public')));

// API Status endpoint
app.get('/api-status', async (req, res) => {
  const dbConfig = require('./config/database');
  let dbVersion = 'unknown';
  try {
    const { rows } = await dbConfig.pool.query('SELECT version()');
    dbVersion = rows[0].version;
  } catch (err) {
    dbVersion = `error: ${err.message}`;
  }

  res.json({
    name: '🏠 Propabridge AI Agent API',
    version: '2.0.0',
    status: 'running',
    databaseMode: dbConfig.isMock ? 'pg-mem (mock)' : 'postgres (real)',
    databaseVersion: dbVersion,
    ai: process.env.AWS_BEARER_TOKEN_BEDROCK ? 'Propa AI connected' : 'Propa AI not configured',
    whatsapp: (() => {
      try {
        const { getWhatsAppStatus } = require('./services/twilio');
        const status = getWhatsAppStatus();
        if (status.ready) return 'Twilio ready';
        if (status.will_mock) return 'Twilio mock mode';
        return status.moduleError
          ? `Twilio unavailable: ${status.moduleError}`
          : 'Twilio not configured';
      } catch (err) {
        return `Twilio status error: ${err.message}`;
      }
    })(),
    whatsappDetail: (() => {
      try {
        return require('./services/twilio').getWhatsAppStatus();
      } catch (err) {
        return { error: err.message };
      }
    })(),
    paystack: (() => {
      const key = process.env.PAYSTACK_SECRET_KEY || '';
      if (key && !key.includes('mock')) return 'configured';
      return 'missing — PAYSTACK_SECRET_KEY required for Verify and plot payments';
    })(),
    calendar: (() => {
      const hasRefresh = Boolean(process.env.GOOGLE_CALENDAR_REFRESH_TOKEN);
      const hasKeyFile = Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS);
      if (hasRefresh) return 'OAuth refresh token present';
      if (hasKeyFile) return 'service account key file configured';
      if (process.env.K_SERVICE) return 'ADC available on Cloud Run (lazy-init)';
      return 'not configured';
    })(),
    email: (() => {
      if (process.env.RESEND_API_KEY) return 'Resend configured';
      if (process.env.SENDGRID_API_KEY) return 'SendGrid configured';
      if (process.env.SMTP_HOST) return 'SMTP configured';
      return 'not configured';
    })(),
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

server.listen(PORT, async () => {
  logger.info(`API Gateway with WebSockets running on port ${PORT}`, { port: PORT });

  const dbConfig = require('./config/database');
  console.log(`[Startup] Database mode: ${dbConfig.isMock ? 'pg-mem (in-memory mock)' : 'postgres (real database)'}`);

  try {
    await dbConfig.pool.query('SELECT 1');
    console.log('[Startup] Database connection ready.');
  } catch (e) {
    console.error('[Startup] Database connection failed:', e.message);
  }
  try {
    const { runStartupMigrations, ensurePropertiesPropertyIdColumn, ensureAgencyIdentityColumns, ensureDeveloperConsolidation, ensureAppointmentsUpdatedAtColumn, ensureAppointmentSchedulingColumns, ensurePropertyTextMetadataAndAuditTables, ensureOpenBuildingsInfra, ensureLandMapInfra, ensurePaymentInfra, ensurePropertyMediaUrlConstraint, ensurePropertyTypeTaxonomy, ensureListingVerificationPropertyType, ensureListingVerificationImagerySource, ensureListingVerificationConstructionStatus, ensureNeighborhoodVerification, ensureListingPublishLog, ensureFieldJobsInfra, ensureAuthenticatedCapturesInfra, ensureIntakeOutreachInfra, ensurePartnerDemandOs, ensureAffiliateCloserLedger, ensureLocationIntelColumn, ensureSatelliteVisionCacheColumns, ensurePlatformSettingsTable, ensureUsersStatusColumn, ensureUnifiedAccountLinks, ensureListingPricingDetails, ensurePageEventsTable, healAppointmentLeadPhones, ensurePinProvenance, ensureFieldJobQaGate, ensureVerificationOutcomes, ensureAppointmentNoShowStatus, ensureMediaProvenanceAndGallery, verificationCoverageSnapshot } = require('./db/auto-migrate');
    try {
      const r = await runStartupMigrations();
      if (r.applied > 0) {
        console.log(`[Startup] Applied ${r.applied} migration(s), ${r.skipped} already applied.`);
      } else {
        console.log(`[Startup] All ${r.skipped} migration(s) already applied.`);
      }
    } catch (e) {
      console.error('[Startup] Migration failed (non-fatal, continuing):', e.message);
    }
    await ensurePropertiesPropertyIdColumn().catch(e =>
      console.error('[Startup] properties.property_id column safeguard failed (non-fatal):', e.message)
    );
    await ensureAgencyIdentityColumns().catch(e =>
      console.error('[Startup] Agency identity column safeguard failed (non-fatal):', e.message)
    );
    await ensureDeveloperConsolidation().catch(e =>
      console.error('[Startup] Developer→agency consolidation safeguard failed (non-fatal):', e.message)
    );
    await ensureAppointmentsUpdatedAtColumn();
    await ensureAppointmentSchedulingColumns();
    await ensurePropertyTextMetadataAndAuditTables();
    await ensureOpenBuildingsInfra().catch(e =>
      console.error('[Startup] Open Buildings infra safeguard failed (non-fatal):', e.message)
    );
    await ensureLandMapInfra().catch(e =>
      console.error('[Startup] LandMap infra safeguard failed (non-fatal):', e.message)
    );
    await ensurePaymentInfra().catch(e =>
      console.error('[Startup] Payment infra safeguard failed (non-fatal):', e.message)
    );
    await ensurePropertyMediaUrlConstraint().catch(e =>
      console.error('[Startup] property_media url constraint safeguard failed (non-fatal):', e.message)
    );
    await ensurePropertyTypeTaxonomy().catch(e =>
      console.error('[Startup] property_type taxonomy safeguard failed (non-fatal):', e.message)
    );
    await ensureListingVerificationPropertyType().catch(e =>
      console.error('[Startup] listing_verifications property_type safeguard failed (non-fatal):', e.message)
    );
    await ensureListingVerificationImagerySource().catch(e =>
      console.error('[Startup] listing_verifications imagery_source safeguard failed (non-fatal):', e.message)
    );
    await ensureListingVerificationConstructionStatus().catch(e =>
      console.error('[Startup] listing_verifications construction_status safeguard failed (non-fatal):', e.message)
    );
    await ensureNeighborhoodVerification().catch(e =>
      console.error('[Startup] neighborhood verification safeguard failed (non-fatal):', e.message)
    );
    await ensureListingPublishLog().catch(e =>
      console.error('[Startup] listing_publish_log safeguard failed (non-fatal):', e.message)
    );
    await ensureFieldJobsInfra().catch(e =>
      console.error('[Startup] field_jobs infra safeguard failed (non-fatal):', e.message)
    );
    await ensureAuthenticatedCapturesInfra().catch(e =>
      console.error('[Startup] authenticated_captures infra safeguard failed (non-fatal):', e.message)
    );
    await ensureIntakeOutreachInfra().catch(e =>
      console.error('[Startup] intake_outreach infra safeguard failed (non-fatal):', e.message)
    );
    await ensurePartnerDemandOs().catch(e =>
      console.error('[Startup] partner/demand OS safeguard failed (non-fatal):', e.message)
    );
    await ensureAffiliateCloserLedger().catch(e =>
      console.error('[Startup] affiliate closer ledger safeguard failed (non-fatal):', e.message)
    );
    await ensureLocationIntelColumn().catch(e =>
      console.error('[Startup] location_intel column safeguard failed (non-fatal):', e.message)
    );
    await ensureSatelliteVisionCacheColumns().catch(e =>
      console.error('[Startup] satellite vision cache columns safeguard failed (non-fatal):', e.message)
    );
    await ensurePlatformSettingsTable().catch(e =>
      console.error('[Startup] platform_settings table safeguard failed (non-fatal):', e.message)
    );
    await ensureUsersStatusColumn().catch(e =>
      console.error('[Startup] users.status column safeguard failed (non-fatal):', e.message)
    );
    await ensureUnifiedAccountLinks().catch(e =>
      console.error('[Startup] unified account links safeguard failed (non-fatal):', e.message)
    );
    await ensureListingPricingDetails().catch(e =>
      console.error('[Startup] listing pricing details safeguard failed (non-fatal):', e.message)
    );
    await ensurePageEventsTable().catch(e => console.error("[Startup] ensurePageEventsTable failed:", e.message));
    await healAppointmentLeadPhones().catch(e =>
      console.error('[Startup] Appointment lead_phone heal failed (non-fatal):', e.message)
    );

    // Verification data moat: pin provenance + backfill, field-job QA evidence
    // gate, outcome label table. The coverage snapshot is logged either side of
    // the backfill because it is the KPI for whether the fix worked.
    const coverageBefore = await verificationCoverageSnapshot();
    console.log('[Coverage] verification coverage BEFORE pin backfill:', JSON.stringify(coverageBefore));

    const pinResult = await ensurePinProvenance();
    console.log('[Coverage] pin provenance safeguard:', JSON.stringify(pinResult));

    await ensureFieldJobQaGate().catch(e =>
      console.error('[Startup] field-job QA gate safeguard failed (non-fatal):', e.message)
    );
    await ensureVerificationOutcomes().catch(e =>
      console.error('[Startup] verification_outcomes safeguard failed (non-fatal):', e.message)
    );
    await ensureAppointmentNoShowStatus().catch(e =>
      console.error('[Startup] appointment no_show safeguard failed (non-fatal):', e.message)
    );
    await ensureMediaProvenanceAndGallery().catch(e =>
      console.error('[Startup] media provenance safeguard failed (non-fatal):', e.message)
    );

    // Capture evidence → public gallery. Idempotent; runs after the provenance
    // columns exist so `source` is always writable.
    try {
      const { backfillCaptureMedia } = require('./db/backfill-capture-media');
      const capMedia = await backfillCaptureMedia();
      console.log('[CaptureMedia] backfill:', JSON.stringify(capMedia));
    } catch (e) {
      console.error('[Startup] capture media backfill failed (non-fatal):', e.message);
    }

    const coverageAfter = await verificationCoverageSnapshot();
    console.log('[Coverage] verification coverage AFTER pin backfill:', JSON.stringify(coverageAfter));

    // Catch-up sweep for outcome labels from events that already happened. New
    // events are labelled live at their source; this backfills history once the
    // table exists. Idempotent, so it is safe on every boot.
    try {
      const { sweepOutcomeLabels } = require('./services/verificationOutcomes');
      const swept = await sweepOutcomeLabels(dbConfig.pool);
      console.log('[Outcomes] label sweep:', JSON.stringify(swept));
    } catch (e) {
      console.error('[Startup] outcome label sweep failed (non-fatal):', e.message);
    }

    // Heal polluted properties.city (full address → city token) for comps.
    try {
      const { healPropertyCities } = require('./services/normalizeLocation');
      const healed = await healPropertyCities(dbConfig.pool, { limit: 400 });
      console.log('[Location] city heal:', JSON.stringify(healed));
    } catch (e) {
      console.error('[Startup] city heal failed (non-fatal):', e.message);
    }
  } catch (e) {
    console.error('[Startup] Database safeguard failed:', e.message);
  }

  // Auto-seed in-memory database if running in local memory mode and empty
  if (dbConfig.isMock) {
    console.log('ℹ️  In-memory DB fallback detected. Checking for properties to seed...');
    try {
      const { rows } = await dbConfig.pool.query('SELECT COUNT(*) FROM properties');
      const count = parseInt(rows[0].count);
      if (count === 0) {
        console.log('🌱 No properties found in memory DB. Seeding initial properties...');
        const { seedDatabase } = require('./db/seed_listings');
        await seedDatabase();
        console.log('✅ In-memory DB seeded successfully.');
      } else {
        console.log(`ℹ️  Memory DB already has ${count} properties. Skipping seeding.`);
      }

      await dbConfig.pool.query(`
        INSERT INTO users (id, firebase_uid, email, first_name, last_name, role, kyc_status, created_at, updated_at)
        VALUES 
          ('00000000-0000-0000-0000-000000000001', 'demo-buyer-123', 'demo@propabridge.com', 'Demo', 'Buyer', 'buyer', 'pending', NOW(), NOW()),
          ('00000000-0000-0000-0000-000000000002', 'demo-agency-123', 'agency@propabridge.com', 'Demo', 'Agency', 'agent', 'verified', NOW(), NOW()),
          ('00000000-0000-0000-0000-000000000003', 'demo-admin-123', 'admin@propabridge.com', 'Demo', 'Admin', 'admin', 'verified', NOW(), NOW())
        ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email;
      `);
      console.log('✅ Demo users seeded successfully.');
    } catch (seedErr) {
      console.error('❌ Failed to check/seed memory database:', seedErr.message);
    }
  }

  // Hourly session pruning — removes sessions inactive beyond SESSION_TTL_HOURS (default: 72h)
  const PRUNE_INTERVAL_MS = 60 * 60 * 1000; // every 1 hour
  setInterval(async () => {
    try {
      await pruneExpiredSessions();
    } catch (e) {
      logger.error(`[Scheduler] Session pruning failed: ${e.message}`, { error: e.stack });
    }
    try {
      const n = await pruneAgencySessions();
      if (n > 0) console.log(`[Scheduler] Pruned ${n} expired agency sessions`);
    } catch (e) {
      console.error('[Scheduler] Agency session pruning failed:', e.message);
    }
    try {
      const { sweepExpiredHolds } = require('./routes/landmap');
      const released = await sweepExpiredHolds();
      if (released > 0) console.log(`[Scheduler] Released ${released} expired plot holds`);
    } catch (e) {
      console.error('[Scheduler] Plot hold sweep failed:', e.message);
    }
  }, PRUNE_INTERVAL_MS);
  logger.info(`[Scheduler] Session TTL pruning active (every 1h, TTL: ${process.env.SESSION_TTL_HOURS || 72}h)`);

  // Frequent sweep so expired plot soft-locks free up promptly (holds are minutes, not hours).
  setInterval(async () => {
    try {
      const { sweepExpiredHolds } = require('./routes/landmap');
      const released = await sweepExpiredHolds();
      if (released > 0) console.log(`[Scheduler] Released ${released} expired plot holds`);
    } catch (e) {
      console.error('[Scheduler] Plot hold sweep failed:', e.message);
    }
  }, 2 * 60 * 1000);

  // Capture nudge: one WhatsApp reminder if L2 still has 0 shots after 48h.
  const NUDGE_INTERVAL_MS = Number(process.env.CAPTURE_NUDGE_INTERVAL_MS || 60 * 60 * 1000);
  const runNudgeSweep = async () => {
    try {
      const { runCaptureNudges } = require('./services/intakeSellerOps');
      const publicBase =
        process.env.FIELD_JOBS_PUBLIC_BASE ||
        process.env.DASHBOARD_PUBLIC_URL ||
        process.env.NEXT_PUBLIC_APP_URL ||
        'https://app.propabridge.com';
      const result = await runCaptureNudges({
        olderThanHours: Number(process.env.CAPTURE_NUDGE_HOURS || 48),
        limit: 30,
        publicBaseUrl: publicBase,
      });
      if (result.nudged > 0) {
        console.log(`[Scheduler] Capture nudges sent: ${result.nudged}/${result.candidates}`);
      }
    } catch (e) {
      console.error('[Scheduler] Capture nudge sweep failed:', e.message);
    }
  };
  setTimeout(runNudgeSweep, 5 * 60 * 1000); // first pass 5m after boot

  // Provisional geo batch: pinned listings missing spatial coverage.
  // Rate-limited; skips if a batch is already running on this instance.
  const GEO_BATCH_INTERVAL_MS = Number(process.env.GEO_BATCH_INTERVAL_MS || 60 * 60 * 1000);
  const runGeoBatch = async (reason = 'scheduled') => {
    try {
      if (process.env.GEO_BATCH_DISABLED === '1') return;
      const { runProvisionalGeoBatch } = require('./services/geoRecheckBatch');
      const result = await runProvisionalGeoBatch(dbConfig.pool, {
        limit: Number(process.env.GEO_BATCH_LIMIT) || 8,
        concurrency: 1,
        gapMs: Number(process.env.GEO_BATCH_GAP_MS) || 2000,
      });
      console.log(`[Scheduler] geo batch (${reason}):`, JSON.stringify({
        status: result.status,
        candidates: result.candidates,
        processed: result.processed,
        scored: result.scored,
        elapsed_ms: result.elapsed_ms,
      }));
    } catch (e) {
      console.error('[Scheduler] geo batch failed:', e.message);
    }
  };
  // First batch ~8m after boot (after pin backfill + EE warmup), then hourly.
  setTimeout(() => runGeoBatch('boot'), 8 * 60 * 1000);
  setInterval(() => runGeoBatch('hourly'), GEO_BATCH_INTERVAL_MS);
  logger.info(`[Scheduler] Provisional geo batch active (every ${Math.round(GEO_BATCH_INTERVAL_MS / 60000)}m)`);
  setInterval(async () => {
    try {
      const { pool } = require('./config/database');
      const { sweepExpiredGooglePins } = require('./services/googlePinCache');
      const swept = await sweepExpiredGooglePins(pool);
      if (swept && (swept.expired || swept.cleared || swept.processed)) {
        console.log('[Scheduler] Google pin cache sweep', swept);
      }
    } catch (e) {
      console.error('[Scheduler] Google pin cache sweep failed:', e.message);
    }
  }, GEO_BATCH_INTERVAL_MS);
  logger.info('[Scheduler] Google pin 30-day cache sweep active (hourly)');
  setInterval(runNudgeSweep, NUDGE_INTERVAL_MS);
  logger.info(`[Scheduler] Capture nudge sweep active (every ${Math.round(NUDGE_INTERVAL_MS / 60000)}m, ${process.env.CAPTURE_NUDGE_HOURS || 48}h delay)`);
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
