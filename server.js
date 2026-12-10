// SSM already populated process.env for any deployed environment (bootstrap.js
// runs before this file is required); override:true here would let a stale
// on-box .env clobber those values. Plain local dev (unset/'development')
// still wants override:true so an edited .env always wins.
if (!process.env.NODE_ENV || process.env.NODE_ENV === 'development') {
  require('dotenv').config({ override: true });
}

// Without these, one missed .catch() anywhere (a background job tick, a
// fire-and-forget call) kills the entire pm2 process — every in-flight
// request gets a Cloudflare 502 until pm2 restarts it. Log and keep running
// for unhandled rejections (matches this codebase's existing fire-and-forget
// style); a true uncaughtException still exits, but only after logging so the
// cause is visible in pm2 logs instead of a silent restart.
process.on('unhandledRejection', (reason) => {
  console.error('❌ Unhandled promise rejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('❌ Uncaught exception:', err);
  process.exit(1);
});

// Meta App ID is not secret (it's embedded in client-side Facebook SDK calls),
// so it's safe to log in full. This makes prod/env drift on the Facebook
// integration ("Invalid Client ID" from Graph API) visible in pm2 logs at boot.
console.log(
  `[startup] META_APP_ID=${process.env.META_APP_ID || '(not set)'} ` +
  `META_APP_SECRET=${process.env.META_APP_SECRET ? 'set (' + process.env.META_APP_SECRET.length + ' chars)' : '(not set)'}`
);

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const morgan = require('morgan');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3002;

// ============================================
// Create upload directories
// ============================================
['public/uploads/leads', 'public/uploads/brochures'].forEach(dir => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// Trust Nginx reverse proxy (fixes express-rate-limit X-Forwarded-For warning)
app.set('trust proxy', 1);

// ============================================
// Security middleware
// ============================================
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));

// CORS - parse from env
const allowedOrigins = (process.env.CORS_ALLOWED_ORIGINS || 'http://localhost:5173,http://localhost:5174,http://localhost:8081,http://localhost:8082,http://localhost:19006,https://www.curvelead.com,https://curvelead.com')
  .split(',').map(o => o.trim()).filter(Boolean);

// Endpoints meant to be embedded on arbitrary third-party business websites
// (e.g. the lead-capture widget from /api/integrations/embed-script) must accept
// any origin — they're authenticated by API key in a header, not by cookies.
const PUBLIC_CORS_PATHS = ['/api/integrations/ingest'];

app.use(cors((req, callback) => {
  if (PUBLIC_CORS_PATHS.includes(req.path)) {
    return callback(null, { origin: true, credentials: false });
  }
  callback(null, {
    exposedHeaders: ['Retry-After', 'RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset'],
    origin: (origin, cb) => {
      if (!origin) return cb(null, true);
      if (allowedOrigins.includes(origin)) {
        cb(null, true);
      } else {
        console.warn(`CORS blocked: ${origin}`);
        cb(new Error('Not allowed by CORS'));
      }
    },
    credentials: true,
  });
}));

// Body parsing
// `verify` stashes the raw bytes on req.rawBody — needed to check the
// Razorpay webhook signature, which is computed over the exact request body.
app.use(express.json({ limit: '10mb', verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true }));

// Logging
if (process.env.NODE_ENV !== 'production') {
  app.use(morgan('dev'));
}

// Serve uploaded files
app.use('/uploads', require('express').static(require('path').join(__dirname, 'public/uploads')));
app.use('/uploads', require('express').static(require('path').join(__dirname, 'uploads')));


// ============================================
// Rate limiting
// ============================================
// Logged-in users get their own bucket. Keyed by IP, a whole office shared 500 requests,
// and the inbox's background polling alone uses ~200 per open tab — once spent, new
// WhatsApp messages silently stopped appearing until the window reset.
// Two budgets (foreground vs polling), per-user keys, Retry-After and one log line per limited key:
// see middleware/apiRateLimit.js. Tunables: RATE_LIMIT_USER_MAX, RATE_LIMIT_IP_MAX, RATE_LIMIT_BACKGROUND_USER_MAX.
const apiLimiter = require('./middleware/apiRateLimit').createApiLimiter();

// ============================================
// Health check (no rate limit)
// ============================================
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    app: 'CurveLead API',
    version: '2.0.0',
    timestamp: new Date().toISOString(),
  });
});

// ============================================
// API Routes
// ============================================
app.use('/api/app', apiLimiter, require('./routes/app')); // public: mobile version check
require('./routes/authMounts')(app, apiLimiter); // /api/auth + /api/v1/auth, limiter applied once each
app.use('/api/leads', apiLimiter, require('./routes/leads'));
app.use('/api/followups', apiLimiter, require('./routes/followups'));
app.use('/api/staff', apiLimiter, require('./routes/staff'));
app.use('/api/campaigns', apiLimiter, require('./routes/campaigns'));
app.use('/api/whatsapp', apiLimiter, require('./routes/whatsapp'));
app.use('/api/ai', apiLimiter, require('./routes/ai'));
app.use('/api/reports', apiLimiter, require('./routes/reports'));
app.use('/api/settings', apiLimiter, require('./routes/settings'));
app.use('/api/payments', apiLimiter, require('./routes/payments'));
app.use('/api/super-admin', apiLimiter, require('./routes/superAdmin'));
app.use('/api/support', apiLimiter, require('./routes/support'));
app.use('/api/webhook', require('./routes/webhook')); // No rate limit - external service
app.use('/api/voice/webhooks', require('./routes/voiceWebhooks')); // signed provider callbacks; no login, no user rate limit
app.use('/api/voice/admin', apiLimiter, require('./routes/voiceAdmin')); // platform super-admin setup (must precede /api/voice)
app.use('/api/voice', apiLimiter, require('./routes/voice')); // CurveLead Voice (human-agent calling)
app.use('/api/integrations', apiLimiter, require('./routes/integrations'));

app.use('/api/lead-stages',    apiLimiter, require('./routes/leadStages'));
app.use('/api/lead-statuses', apiLimiter, require('./routes/leadStatuses'));
app.use('/api/notes', apiLimiter, require('./routes/notes'));
app.use('/api/attachments', apiLimiter, require('./routes/attachments'));
app.use('/api/brochures', apiLimiter, require('./routes/brochures'));
app.use('/api/quotations', apiLimiter, require('./routes/quotations'));
app.use('/api/templates', apiLimiter, require('./routes/templates'));
app.use('/api/notifications', apiLimiter, require('./routes/notifications'));
app.use('/api/recordings', apiLimiter, require('./routes/recordings'));
app.use('/api/ai-calling', apiLimiter, require('./routes/aiCalling'));
app.use('/api/playbook', apiLimiter, require('./routes/playbook'));
app.use('/api/automations', apiLimiter, require('./routes/automations'));
app.use('/api/teams', apiLimiter, require('./routes/teams'));
app.use('/api/attendance', apiLimiter, require('./routes/attendance'));
app.use('/api/features', apiLimiter, require('./routes/features'));
app.use('/api/gmb', apiLimiter, require('./routes/gmb'));
// Google redirects the browser here after consent, so it can't require our login.
app.get('/api/ads/google/callback', apiLimiter, require('./controllers/googleAdsController').callback);
app.use('/api/ads', apiLimiter, require('./routes/ads'));
app.use('/api/social', apiLimiter, require('./routes/social'));
app.use('/api/attribution', apiLimiter, require('./routes/attribution'));
app.use('/api/cohort', apiLimiter, require('./routes/cohort')); // cohort reporting: 404 feature_off until a workspace sets reporting_cohort
app.use('/api/finance', apiLimiter, require('./routes/finance')); // payment ledger: 404 feature_off until a workspace turns it on

// ============================================
// 404 handler
// ============================================
app.use((req, res) => {
  res.status(404).json({ error: 'Route not found', path: req.path });
});

// Global error handler
app.use(require('./middleware/errorHandler'));

// ============================================
// Start server
// ============================================
app.listen(PORT, () => {
  require('./services/voiceCalling/config').logVoiceConfig(); // validates Telnyx keys; never throws, never prints values
  console.log(`
  ╔═══════════════════════════════════════════╗
  ║   🚀 CurveLead API V2                    ║
  ║   Running on port ${PORT}                    ║
  ║   Environment: ${process.env.NODE_ENV || 'development'}             ║
  ║   Features: Notes, Files, Brochures,      ║
  ║             Quotations + AI + WhatsApp    ║
  ╚═══════════════════════════════════════════╝
  `);

  // Follow-up reminder job — runs every 15 minutes
  const { runFollowupReminder } = require('./jobs/followupReminder');
  setTimeout(runFollowupReminder, 15 * 1000);          // first run 15s after boot
  setInterval(runFollowupReminder, 15 * 60 * 1000);    // then every 15 min

  // Sales playbook generation — batch job, run daily (not time-sensitive)
  const { runPlaybookGeneration } = require('./jobs/playbookGenerator');
  setTimeout(runPlaybookGeneration, 60 * 1000);            // first run 60s after boot
  setInterval(runPlaybookGeneration, 24 * 60 * 60 * 1000); // then every 24h

  // Lead Response SLA monitor — runs every 1 minute (5-min target requires tight polling)
  const { runLeadSlaMonitor } = require('./jobs/leadSlaMonitor');
  setTimeout(runLeadSlaMonitor, 20 * 1000);
  setInterval(runLeadSlaMonitor, 60 * 1000);

  // Automation sequence runner — sends due WhatsApp/email steps, runs every 5 minutes
  const { runAutomationSequences } = require('./jobs/automationSequenceRunner');
  setTimeout(runAutomationSequences, 30 * 1000);
  setInterval(runAutomationSequences, 5 * 60 * 1000);

  // Scheduled WhatsApp broadcasts — sends any that have come due, checks every minute
  const { runScheduledBroadcasts } = require('./jobs/scheduledBroadcasts');
  setTimeout(runScheduledBroadcasts, 35 * 1000);
  setInterval(runScheduledBroadcasts, 60 * 1000);

  // Demo/visit reminders to the lead on WhatsApp — checks every 5 minutes
  const { runBookingReminders } = require('./jobs/bookingReminders');
  setTimeout(runBookingReminders, 55 * 1000);
  setInterval(runBookingReminders, 5 * 60 * 1000);

  // Meta ad spend/performance sync — runs every 6 hours
  const { runMetaAdInsightsSync } = require('./jobs/metaAdInsightsSync');
  setTimeout(runMetaAdInsightsSync, 45 * 1000);
  setInterval(runMetaAdInsightsSync, 6 * 60 * 60 * 1000);

  // Meta lead sync — safety net for the real-time webhook (which queues leads:ingest-meta
  // jobs): every 30 minutes, re-checks leads created in the last 24 hours
  const { runMetaLeadSync } = require('./jobs/metaLeadSync');
  setTimeout(runMetaLeadSync, 50 * 1000);
  setInterval(runMetaLeadSync, 30 * 60 * 1000);

  // Daily report email — polls every 15 min, only actually sends once per
  // tenant per day (inside the target UTC hour, guarded by last-sent date)
  const { runDailyReportEmail } = require('./jobs/dailyReportEmail');
  setTimeout(runDailyReportEmail, 40 * 1000);
  setInterval(() => require('./jobs/featureJobs').runFeatureJobs().catch(e => console.error('Feature jobs:', e.message)), 60 * 1000);
  setInterval(runDailyReportEmail, 15 * 60 * 1000);

  // CurveLead Voice: release expired call authorizations, flag calls with no end event
  const { runVoiceCallingSweep } = require('./jobs/voiceCalling');
  setTimeout(runVoiceCallingSweep, 25 * 1000);
  setInterval(runVoiceCallingSweep, 60 * 1000);
  // CurveLead Voice: platform Telnyx balance (low-balance emails to super admins, pause calls before Telnyx suspends)
  const { runPlatformBalanceCheck } = require('./jobs/voiceCalling');
  setTimeout(runPlatformBalanceCheck, 30 * 1000);
  setInterval(runPlatformBalanceCheck, 5 * 60 * 1000);

  // Ads module jobs (insights sync every 4h, daily token checks) — BullMQ when
  // REDIS_URL is set, otherwise in-process timers.
  require('./jobs/adsJobs').registerAdsJobs();
  require('./jobs/metaLeadJobs').registerMetaLeadJobs();
  require('./jobs/socialJobs').registerSocialJobs();
  require('./jobs/queues').start().catch(e => console.error('Job queues failed to start:', e.message));

  // Push notifications: every few seconds, send new in-app notifications to the users' phones.
  const { runPushDispatcher } = require('./services/pushNotifications');
  setTimeout(runPushDispatcher, 20 * 1000);
  setInterval(runPushDispatcher, 10 * 1000);
});

// Graceful shutdown
process.on('SIGTERM', () => {
  console.log('SIGTERM received, shutting down gracefully');
  process.exit(0);
});

module.exports = app;
