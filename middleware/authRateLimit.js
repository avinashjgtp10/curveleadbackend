// Brute-force protection for sign-in, keyed by IP + email so one person's mistakes (or a busy shared IP) can't lock
// other people out, while guessing a password for one account is still throttled.
//   loginLimiter  - login / verify-otp: only FAILED attempts count (a successful login never uses up the budget)
//   sendLimiter   - request-otp / forgot-password: every request counts (stops email spam)
const rateLimit = require('express-rate-limit');

const WINDOW_MS = 15 * 60 * 1000;
const envInt = (name, fallback) => { const n = parseInt(process.env[name], 10); return n > 0 ? n : fallback; };

const keyOf = (req) => {
  const email = String((req.body && req.body.email) || '').trim().toLowerCase().slice(0, 254);
  return `${req.ip}|${email}`;
};

const handler = (req, res) => {
  const resetAt = req.rateLimit?.resetTime ? new Date(req.rateLimit.resetTime).getTime() : Date.now() + WINDOW_MS;
  const retryAfterSeconds = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
  const wait = retryAfterSeconds < 90 ? `${retryAfterSeconds} seconds` : `${Math.ceil(retryAfterSeconds / 60)} minutes`;
  res.set('Retry-After', String(retryAfterSeconds));
  res.status(429).json({ error: `Too many attempts. Please try again in ${wait}.`, code: 'RATE_LIMITED', retryAfterSeconds });
};

const make = (limit, extra = {}) => rateLimit({
  windowMs: WINDOW_MS, limit, keyGenerator: keyOf, standardHeaders: true, legacyHeaders: false, handler, ...extra,
});

const loginLimiter = make(() => envInt('RATE_LIMIT_LOGIN_FAILS', 10), { skipSuccessfulRequests: true });
const sendLimiter = make(() => envInt('RATE_LIMIT_AUTH_SEND', 10));

module.exports = { loginLimiter, sendLimiter };
