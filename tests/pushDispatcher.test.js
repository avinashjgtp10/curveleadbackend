const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

// Loads services/pushNotifications.js with a fake database and a fake Expo API.
const load = ({ notifications, tokens, settings = {}, ticket = () => ({ status: 'ok' }) }) => {
  const sent = [];
  const queries = [];
  const released = [];
  const fakeDb = {
    query: async (sql, params) => {
      queries.push(sql);
      if (/SET pushed_at = NULL/.test(sql)) { released.push(...params[0]); return { rows: [] }; }
      if (/UPDATE notifications SET pushed_at = NOW\(\)/.test(sql)) return { rows: notifications };
      if (/FROM users WHERE id = ANY/.test(sql)) return { rows: Object.entries(settings).map(([id, s]) => ({ id, settings: s })) };
      if (/COUNT\(\*\)::int AS unread/.test(sql)) return { rows: [] };
      if (/FROM push_tokens WHERE user_id = ANY/.test(sql)) return { rows: tokens };
      if (/FROM leads l WHERE/.test(sql)) return { rows: [] };
      return { rows: [] };
    },
  };
  const fakeAxios = { post: async (url, body) => { sent.push(...body); return { data: { data: body.map((m, i) => ({ id: `t${i}`, ...ticket(m) })) } }; } };
  const original = Module._load;
  Module._load = function (request, ...rest) {
    if (request === '../config/db') return fakeDb;
    if (request === 'axios') return fakeAxios;
    return original.call(this, request, ...rest);
  };
  delete require.cache[require.resolve('../services/pushNotifications')];
  const service = require('../services/pushNotifications');
  Module._load = original;
  return { service, sent, released };
};

const row = (id, user_id, type) => ({ id, user_id, title: 'New lead assigned to you', message: 'Anita', type, reference_type: null, reference_id: null });

test('staff and admin each get a high-priority push on the lead-alerts channel', async () => {
  const { service, sent } = load({
    notifications: [row('n1', 'staff-1', 'assignment'), row('n2', 'admin-1', 'new_lead')],
    tokens: [{ token: 'ExponentPushToken[staff]', user_id: 'staff-1' }, { token: 'ExponentPushToken[admin]', user_id: 'admin-1' }],
  });
  assert.strictEqual(await service.dispatchPendingPushes(), 2);
  const byToken = Object.fromEntries(sent.map((m) => [m.to, m]));
  assert.strictEqual(byToken['ExponentPushToken[staff]'].priority, 'high');
  assert.strictEqual(byToken['ExponentPushToken[staff]'].channelId, 'lead-alerts');
  assert.strictEqual(byToken['ExponentPushToken[admin]'].data.type, 'new_lead');
  assert.ok(byToken['ExponentPushToken[staff]'].title, 'a title is what makes Android show it while the app is closed');
});

test('a user who switched the group off gets no push', async () => {
  const { service, sent } = load({
    notifications: [row('n1', 'staff-1', 'assignment')],
    tokens: [{ token: 'ExponentPushToken[staff]', user_id: 'staff-1' }],
    settings: { 'staff-1': { notification_prefs: { assigned_to_me: false } } },
  });
  assert.strictEqual(await service.dispatchPendingPushes(), 0);
  assert.strictEqual(sent.length, 0);
});

test('a user without a saved token keeps the notification queued for retry', async () => {
  const { service, sent, released } = load({ notifications: [row('n1', 'staff-1', 'assignment')], tokens: [] });
  assert.strictEqual(await service.dispatchPendingPushes(), 0);
  assert.strictEqual(sent.length, 0);
  assert.deepStrictEqual(released, ['n1']);
});

test('a temporary Expo rejection is released for retry, a delivered one is not', async () => {
  const { service, released } = load({
    notifications: [row('n1', 'staff-1', 'assignment'), row('n2', 'admin-1', 'new_lead')],
    tokens: [{ token: 'ExponentPushToken[staff]', user_id: 'staff-1' }, { token: 'ExponentPushToken[admin]', user_id: 'admin-1' }],
    ticket: (m) => (m.to.includes('staff') ? { status: 'error', message: 'throttled', details: { error: 'MessageRateExceeded' } } : { status: 'ok' }),
  });
  assert.strictEqual(await service.dispatchPendingPushes(), 1);
  assert.deepStrictEqual(released, ['n1']);
});

test('with two phones, one delivery keeps the notification marked (no duplicate on retry)', async () => {
  const { service, released } = load({
    notifications: [row('n1', 'staff-1', 'assignment')],
    tokens: [{ token: 'ExponentPushToken[a]', user_id: 'staff-1' }, { token: 'ExponentPushToken[b]', user_id: 'staff-1' }],
    ticket: (m) => (m.to.includes('[a]') ? { status: 'ok' } : { status: 'error', message: 'x', details: { error: 'MessageRateExceeded' } }),
  });
  await service.dispatchPendingPushes();
  assert.deepStrictEqual(released, []);
});
