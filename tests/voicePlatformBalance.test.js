// Platform Telnyx balance monitor. Telnyx and email are MOCKED: no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPlatformBalanceService } = require('../services/voiceCalling/platformBalance');
const { createTelnyxProvider } = require('../services/voiceCalling/providers/telnyx');
const { ProviderError } = require('../services/voiceCalling/providers/contract');

const quiet = { log() {}, error() {} };
const setup = ({ balances, env = {}, admins = ['root@example.com'] }) => {
  let t = 1_800_000_000_000; let i = 0; const sent = [];
  const provider = { capabilities: { balance: true }, getBalance: async () => {
    const b = balances[Math.min(i++, balances.length - 1)];
    if (b instanceof Error) throw b;
    return { balance: b, creditLimit: 0, availableCredit: b, currency: 'USD' };
  } };
  const svc = createPlatformBalanceService({
    env: { VOICE_PLATFORM_BALANCE_WARN: '20', VOICE_PLATFORM_BALANCE_BLOCK: '1', ...env },
    now: () => t, getProvider: () => provider, log: quiet,
    query: async () => ({ rows: admins.map((email) => ({ email })) }),
    sendEmail: async (m) => { sent.push(m); return { success: true }; },
  });
  return { svc, sent, advance: (ms) => { t += ms; } };
};

test('getBalance parses Telnyx decimal strings, including a negative balance', async () => {
  const p = createTelnyxProvider({ apiKey: 'KEYfake', http: { request: async (r) => {
    assert.equal(r.method, 'get'); assert.equal(r.url, '/balance');
    return { data: { data: { balance: '-0.61', credit_limit: '0.00', available_credit: '-0.61', currency: 'USD' } } };
  } } });
  assert.deepEqual(await p.getBalance(), { balance: -0.61, creditLimit: 0, availableCredit: -0.61, currency: 'USD' });
  const bad = createTelnyxProvider({ apiKey: 'KEYfake', http: { request: async () => ({ data: { data: {} } }) } });
  await assert.rejects(bad.getBalance(), ProviderError);
});

test('levels: ok above warn, low between, blocked below block; negative balance pauses calling', async () => {
  for (const [b, level] of [[50, 'ok'], [10, 'low'], [0.5, 'blocked'], [-0.61, 'blocked']]) {
    const { svc } = setup({ balances: [b] });
    assert.equal((await svc.refresh()).level, level, String(b));
    assert.equal(await svc.isCallingPaused(), level === 'blocked');
  }
});

test('alerts once per worsening, re-alerts after the interval, and sends one recovery email', async () => {
  const { svc, sent, advance } = setup({ balances: [50, 10, 10, 0, 0, 0, 30, 30] });
  await svc.refresh(); assert.equal(sent.length, 0);                       // ok: nothing
  await svc.refresh(); assert.equal(sent.length, 1); assert.match(sent[0].subject, /low/);
  await svc.refresh(); assert.equal(sent.length, 1);                       // still low: no repeat
  await svc.refresh(); assert.equal(sent.length, 2); assert.match(sent[1].subject, /paused/);
  advance(60 * 60 * 1000); await svc.refresh(); assert.equal(sent.length, 2); // 1h later: quiet
  advance(6 * 60 * 60 * 1000); await svc.refresh(); assert.equal(sent.length, 3); // 6h later: reminder
  await svc.refresh(); assert.equal(sent.length, 4); assert.match(sent[3].subject, /recovered/);
  await svc.refresh(); assert.equal(sent.length, 4);
});

test('a failed check keeps the last reading and never pauses calling on its own', async () => {
  const { svc, advance } = setup({ balances: [new ProviderError('down')] });
  const s = await svc.refresh();
  assert.equal(s.level, 'unknown'); assert.equal(s.lastError, 'down');
  assert.equal(await svc.isCallingPaused(), false);

  const b = setup({ balances: [0, new ProviderError('down')] });
  await b.svc.refresh(); assert.equal(await b.svc.isCallingPaused(), true);
  b.advance(11 * 60 * 1000);                                               // reading is stale and the re-check fails
  assert.equal(await b.svc.isCallingPaused(), false);
  advance(0);
});

test('INCLUDE_CREDIT judges by available credit; extra recipients are added and de-duplicated', async () => {
  const { svc, sent } = setup({ balances: [-5], env: { VOICE_PLATFORM_BALANCE_INCLUDE_CREDIT: 'true', VOICE_PLATFORM_BALANCE_ALERT_EMAILS: 'ops@example.com, root@example.com' } });
  // availableCredit equals balance in this mock, so still blocked; recipients: root + ops once each
  await svc.refresh();
  assert.deepEqual(sent.map((m) => m.to).sort(), ['ops@example.com', 'root@example.com']);
});

test('concurrent refreshes share one provider request', async () => {
  let calls = 0;
  const svc = createPlatformBalanceService({ env: {}, log: quiet, query: async () => ({ rows: [] }), sendEmail: async () => ({}),
    getProvider: () => ({ capabilities: { balance: true }, getBalance: async () => { calls++; await new Promise((r) => setTimeout(r, 5)); return { balance: 100, creditLimit: 0, availableCredit: 100, currency: 'USD' }; } }) });
  await Promise.all([svc.refresh(), svc.refresh(), svc.isCallingPaused()]);
  assert.equal(calls, 1);
});
