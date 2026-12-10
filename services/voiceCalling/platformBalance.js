// Watches the PLATFORM's own Telnyx account balance (what Telnyx bills CurveLead), which is separate from the
// organization calling wallets. When it runs out, Telnyx restricts the account and the browser only sees a failed
// connection, so this service:
//   - checks the balance on a schedule (jobs/voiceCalling.js) and on demand from the super-admin console,
//   - emails super admins when it drops below the warning level, again if it gets worse or stays low, and once it recovers,
//   - tells the call endpoints to refuse new calls once it is below the blocking level.
// Telnyx has no public payment API: recharging happens in Telnyx Mission Control (turn on auto-recharge there).
// State lives in memory: the API runs as a single PM2 process, and after a restart a still-low balance is re-alerted.
const { query: defaultQuery } = require('../../config/db');

const num = (v, fallback) => { const n = Number(v); return v === undefined || v === '' || !Number.isFinite(n) ? fallback : n; };
const settingsFrom = (env) => ({
  warn: num(env.VOICE_PLATFORM_BALANCE_WARN, 20),           // account currency (USD), major units
  block: num(env.VOICE_PLATFORM_BALANCE_BLOCK, 1),
  includeCredit: env.VOICE_PLATFORM_BALANCE_INCLUDE_CREDIT === 'true', // judge by available_credit (balance + credit limit)
  maxAgeMs: num(env.VOICE_PLATFORM_BALANCE_MAX_AGE_SECONDS, 600) * 1000,
  realertMs: num(env.VOICE_PLATFORM_BALANCE_REALERT_HOURS, 6) * 3600 * 1000,
  extraRecipients: String(env.VOICE_PLATFORM_BALANCE_ALERT_EMAILS || '').split(',').map((s) => s.trim()).filter(Boolean),
  rechargeUrl: env.VOICE_PLATFORM_RECHARGE_URL || 'https://portal.telnyx.com/#/app/account/payment',
});
const SEVERITY = { unknown: 0, ok: 0, low: 1, blocked: 2 };
const money = (n, cur) => `${cur} ${Number(n).toFixed(2)}`;

function createPlatformBalanceService(deps = {}) {
  const db = deps.query || defaultQuery;
  const env = deps.env || process.env;
  const now = deps.now || (() => Date.now());
  const getProvider = deps.getProvider || require('./providers/factory').getVoiceProvider;
  const sendEmail = deps.sendEmail || ((m) => require('../../utils/email').sendEmail(m));
  const log = deps.log || console;

  const state = { snapshot: null, level: 'unknown', checkedAt: null, lastError: null, lastErrorAt: null, alertedLevel: 'ok', alertedAt: null };
  let inFlight = null;

  const spendable = (snap, s) => (s.includeCredit ? snap.availableCredit : snap.balance);
  const levelOf = (snap, s) => { const v = spendable(snap, s); return v < s.block ? 'blocked' : v < s.warn ? 'low' : 'ok'; };

  const recipients = async (s) => {
    const rows = (await db(`SELECT email FROM users WHERE role='super_admin' AND COALESCE(is_active, true) AND email IS NOT NULL`)).rows;
    return [...new Set([...rows.map((r) => r.email), ...s.extraRecipients])];
  };

  const notify = async (level, snap, s) => {
    const to = await recipients(s);
    if (!to.length) { log.error('[voice] Platform balance alert has no recipients (no active super admin, VOICE_PLATFORM_BALANCE_ALERT_EMAILS empty).'); return false; }
    const amount = money(spendable(snap, s), snap.currency);
    const subject = level === 'ok' ? `Telnyx balance recovered (${amount})`
      : level === 'blocked' ? `ACTION NEEDED: Telnyx balance ${amount}, calling is paused` : `Telnyx balance is low (${amount})`;
    const lines = level === 'ok'
      ? [`The Telnyx account balance is back to ${amount}. Calling is available again.`]
      : [
        `The Telnyx account balance is ${amount} (warning below ${money(s.warn, snap.currency)}, calls paused below ${money(s.block, snap.currency)}).`,
        level === 'blocked' ? 'New calls are refused for every organization until the account is recharged.' : 'Calls still work, but will be paused if the balance keeps falling.',
        `Recharge: ${s.rechargeUrl}. Turning on auto-recharge in Telnyx prevents this.`,
      ];
    const results = await Promise.all(to.map((addr) => sendEmail({ to: addr, subject, text: lines.join('\n\n'), html: lines.map((l) => `<p>${l}</p>`).join('') })));
    return results.some((r) => r?.success);
  };

  // Emails only on a change worth hearing about: getting worse, staying bad for `realertMs`, or recovering.
  const maybeAlert = async (level, snap, s) => {
    const t = now();
    const worse = SEVERITY[level] > SEVERITY[state.alertedLevel];
    const due = level !== 'ok' && state.alertedAt !== null && t - state.alertedAt >= s.realertMs;
    const recovered = level === 'ok' && state.alertedLevel !== 'ok';
    if (!worse && !due && !recovered) return;
    try {
      if (await notify(level, snap, s)) { state.alertedLevel = level; state.alertedAt = t; }
    } catch (e) { log.error('[voice] Platform balance alert failed:', e.message); }
  };

  const doRefresh = async () => {
    const s = settingsFrom(env);
    const provider = getProvider(env.VOICE_DEFAULT_PROVIDER || 'telnyx');
    if (!provider.capabilities?.balance || typeof provider.getBalance !== 'function') return publicState(s);
    try {
      const snap = await provider.getBalance();
      const level = levelOf(snap, s);
      if (level !== state.level && state.level !== 'unknown') log.log(JSON.stringify({ evt: 'voice.platform_balance', from: state.level, to: level, balance: snap.balance, currency: snap.currency }));
      Object.assign(state, { snapshot: snap, level, checkedAt: now(), lastError: null, lastErrorAt: null });
      await maybeAlert(level, snap, s);
    } catch (e) {
      // Keep the last good reading: a failed check must not by itself pause calling.
      Object.assign(state, { lastError: e.message, lastErrorAt: now() });
      log.error('[voice] Platform balance check failed:', e.message);
    }
    return publicState(s);
  };

  const publicState = (s = settingsFrom(env)) => ({
    level: state.level,
    balance: state.snapshot?.balance ?? null,
    availableCredit: state.snapshot?.availableCredit ?? null,
    creditLimit: state.snapshot?.creditLimit ?? null,
    currency: state.snapshot?.currency ?? null,
    checkedAt: state.checkedAt ? new Date(state.checkedAt) : null,
    lastError: state.lastError,
    lastErrorAt: state.lastErrorAt ? new Date(state.lastErrorAt) : null,
    thresholds: { warn: s.warn, block: s.block, includeCredit: s.includeCredit },
    rechargeUrl: s.rechargeUrl,
  });

  return {
    // One request at a time; concurrent callers share it.
    refresh() { return inFlight || (inFlight = doRefresh().finally(() => { inFlight = null; })); },
    status() { return publicState(); },
    // True only when a recent reading says the account is below the blocking level. A missing or failed check
    // never blocks (fail open): Telnyx itself still refuses calls the account cannot pay for.
    async isCallingPaused() {
      const s = settingsFrom(env);
      if (!state.checkedAt || now() - state.checkedAt > s.maxAgeMs) await this.refresh();
      return state.level === 'blocked' && !!state.checkedAt && now() - state.checkedAt <= s.maxAgeMs;
    },
  };
}

const platformPaused = () => Object.assign(new Error('Calling is temporarily unavailable. Please try again later.'), { status: 503, code: 'PROVIDER_PAUSED' });

module.exports = { createPlatformBalanceService, platformPaused, settingsFrom };
