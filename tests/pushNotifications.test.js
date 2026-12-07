const test = require('node:test');
const assert = require('node:assert/strict');

// Expo rejects a push request that mixes tokens of different Expo projects (PUSH_TOO_MANY_EXPERIENCE_IDS).
// These tests check that mixed batches are split per project and that one failure never blocks the rest.
const calls = [];
let handler = () => ({ rows: [] });
const fakeDb = { query: async (sql, params) => { calls.push({ sql, params }); return handler(sql, params) || { rows: [] }; } };
const stub = (rel, exports) => { const p = require.resolve(rel); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
stub('../config/db', fakeDb);

const axios = require('axios');
const push = require('../services/pushNotifications');

const OLD = 'ExponentPushToken[old-1]';
const OLD2 = 'ExponentPushToken[old-2]';
const NEW = 'ExponentPushToken[new-1]';
const NEW2 = 'ExponentPushToken[new-2]';
const project = (t) => (t.includes('old') ? '@adi1604s-team/app' : '@salonox-tech/app');

// Fake Expo: rejects mixed projects like the real API, otherwise one ok ticket per message
// (or DeviceNotRegistered for tokens containing "dead").
let posts = [];
let failProject = null;
const installExpo = () => {
  posts = [];
  axios.post = async (url, body) => {
    if (!url.includes('/send')) return { data: { data: {} } };
    posts.push(body.map((m) => m.to));
    const projects = new Set(body.map((m) => project(m.to)));
    if (projects.size > 1) {
      const details = {};
      for (const m of body) (details[project(m.to)] = details[project(m.to)] || []).push(m.to);
      const err = new Error('Request failed with status code 400');
      err.response = { status: 400, data: { errors: [{ code: 'PUSH_TOO_MANY_EXPERIENCE_IDS', message: 'mixed', details }] } };
      throw err;
    }
    if (failProject && [...projects][0] === failProject) {
      const err = new Error('boom'); err.response = { status: 500, data: { errors: [{ code: 'INTERNAL', message: 'down' }] } };
      throw err;
    }
    return { data: { data: body.map((m, i) => (m.to.includes('dead')
      ? { status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } }
      : { status: 'ok', id: `t-${m.to}-${i}` })) } };
  };
};

const msgs = (...tokens) => tokens.map((to) => ({ to, title: 't', body: 'b' }));

test('mixed-project batch is split into one request per project and every token is delivered', async () => {
  installExpo(); push._projectByToken.clear();
  const tickets = await push.sendGrouped(msgs(OLD, NEW, OLD2, NEW2));
  assert.deepEqual(tickets.map((t) => t.status), ['ok', 'ok', 'ok', 'ok']);
  assert.equal(posts.length, 3); // 1 rejected mixed request + 1 per project
  assert.deepEqual(posts.slice(1).map((p) => p.sort()), [[OLD, OLD2].sort(), [NEW, NEW2].sort()]);
  assert.equal(push._projectByToken.get(OLD), '@adi1604s-team/app');
});

test('once projects are learned, later batches are never sent mixed', async () => {
  installExpo();
  await push.sendGrouped(msgs(OLD, NEW));
  assert.equal(posts.length, 2);
  for (const p of posts) assert.equal(new Set(p.map(project)).size, 1);
});

test('a failing project does not block the other project', async () => {
  installExpo(); failProject = '@adi1604s-team/app';
  const tickets = await push.sendGrouped(msgs(OLD, NEW));
  failProject = null;
  assert.equal(tickets[0].status, 'error'); assert.equal(tickets[0].requestFailed, true);
  assert.equal(tickets[1].status, 'ok');
});

test('an invalid token only fails its own ticket', async () => {
  installExpo();
  const tickets = await push.sendGrouped(msgs(NEW, 'ExponentPushToken[new-dead]', NEW2));
  assert.deepEqual(tickets.map((t) => t.status), ['ok', 'error', 'ok']);
  assert.equal(tickets[1].details.error, 'DeviceNotRegistered');
});

test('dispatchPendingPushes: delivers both projects, retries only undelivered notifications, deletes nothing on request failure', async () => {
  installExpo(); push._projectByToken.clear(); failProject = '@adi1604s-team/app'; calls.length = 0;
  const logs = []; const origErr = console.error; console.error = (...a) => logs.push(a.join(' '));
  handler = (sql) => {
    if (sql.startsWith('UPDATE notifications SET pushed_at = NOW()')) return { rows: [
      { id: 'n1', user_id: 'u1', title: 'a', message: 'm', type: 'new_lead', reference_type: null, reference_id: null },
      { id: 'n2', user_id: 'u2', title: 'b', message: 'm', type: 'new_lead', reference_type: null, reference_id: null }] };
    if (sql.includes('FROM users')) return { rows: [{ id: 'u1', settings: {} }, { id: 'u2', settings: {} }] };
    if (sql.includes('COUNT(*)')) return { rows: [] };
    if (sql.includes('FROM push_tokens')) return { rows: [{ token: OLD, user_id: 'u1' }, { token: NEW, user_id: 'u2' }] };
    return { rows: [] };
  };
  let sent;
  try { sent = await push.dispatchPendingPushes(); } finally { console.error = origErr; failProject = null; }
  assert.equal(sent, 1); // the new-project phone got it
  const retry = calls.find((c) => c.sql.includes('pushed_at = NULL'));
  assert.deepEqual(retry.params, [['n1']]); // only the old-project notification goes back in the queue
  assert.equal(calls.some((c) => c.sql.includes('DELETE FROM push_tokens')), false);
  assert.ok(logs.some((l) => l.includes('HTTP 500') && l.includes('INTERNAL')));
});

test('dispatchPendingPushes: a user with no push token yet keeps the notification queued for retry', async () => {
  installExpo(); push._projectByToken.clear(); calls.length = 0;
  const warns = []; const origWarn = console.warn; console.warn = (...a) => warns.push(a.join(' '));
  handler = (sql) => {
    if (sql.startsWith('UPDATE notifications SET pushed_at = NOW()')) return { rows: [
      { id: 'n1', user_id: 'u1', title: 'a', message: 'm', type: 'assignment', reference_type: null, reference_id: null },
      { id: 'n2', user_id: 'u2', title: 'b', message: 'm', type: 'assignment', reference_type: null, reference_id: null }] };
    if (sql.includes('FROM users')) return { rows: [{ id: 'u1', settings: {} }, { id: 'u2', settings: { notification_prefs: { assigned_to_me: false } } }] };
    if (sql.includes('COUNT(*)')) return { rows: [] };
    if (sql.includes('FROM push_tokens')) return { rows: [] };
    return { rows: [] };
  };
  let sent;
  try { sent = await push.dispatchPendingPushes(); } finally { console.warn = origWarn; }
  assert.equal(sent, 0);
  const retry = calls.find((c) => c.sql.includes('pushed_at = NULL'));
  assert.deepEqual(retry.params, [['n1']]); // u1 is waiting for a token; u2 switched the group off, so it is not retried
  assert.ok(warns.some((w) => w.includes('Push waiting')));
});
