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

test('dispatch retries failed devices and skips devices with an accepted ticket', async () => {
  installExpo(); push._projectByToken.clear(); failProject = '@adi1604s-team/app'; calls.length = 0;
  const logs = []; const origErr = console.error; console.error = (...a) => logs.push(a.join(' '));
  const ledger = [];
  const notifications = [{ id: 'n1', user_id: 'u1', title: 'a', message: 'm', type: 'new_lead', reference_type: null, reference_id: null }];
  const deviceRows = [{ token: OLD, user_id: 'u1', platform: 'android' }, { token: NEW, user_id: 'u1', platform: 'ios' }];
  handler = (sql, params) => {
    if (sql.includes('UPDATE notifications SET push_claimed_at')) return { rows: notifications };
    if (sql.includes('FROM users')) return { rows: [{ id: 'u1', settings: {} }] };
    if (sql.includes('COUNT(*)')) return { rows: [] };
    if (sql.includes('SELECT token, user_id, platform FROM push_tokens')) return { rows: deviceRows };
    if (sql.includes('SELECT notification_id, token, status, next_retry_at FROM push_notification_deliveries')) return { rows: ledger.map((d) => ({ notification_id: d.notification_id, token: d.token, status: d.status, next_retry_at: d.next_retry_at })) };
    if (sql.includes('INSERT INTO push_notification_deliveries')) {
      const [notification_id, token, platform, ticket_id, status, ticket_error] = params;
      const old = ledger.find((d) => d.notification_id === notification_id && d.token === token);
      const next_retry_at = status === 'retryable' ? new Date(Date.now() + 60_000) : null;
      if (old) Object.assign(old, { platform, ticket_id, status, ticket_error, next_retry_at });
      else ledger.push({ notification_id, token, platform, ticket_id, status, ticket_error, next_retry_at });
      return { rows: [] };
    }
    if (sql.includes('UPDATE notifications n SET') || sql.includes('DELETE FROM push_tokens')) return { rows: [] };
    return { rows: [] };
  };
  let sent;
  try {
    sent = await push.dispatchPendingPushes();
    assert.equal(sent, 1);
    assert.equal(ledger.find((d) => d.token === OLD).status, 'retryable');
    assert.equal(ledger.find((d) => d.token === NEW).status, 'receipt_pending');
    failProject = null; calls.length = 0; posts = [];
    sent = await push.dispatchPendingPushes();
    assert.equal(sent, 0, 'retry backoff prevents an immediate repeat');
    assert.deepEqual(posts, []);
    ledger.find((d) => d.token === OLD).next_retry_at = new Date(Date.now() - 1000);
    calls.length = 0;
    sent = await push.dispatchPendingPushes();
  } finally { console.error = origErr; failProject = null; }
  assert.equal(sent, 1);
  assert.equal(ledger.find((d) => d.token === OLD).status, 'receipt_pending');
  assert.equal(ledger.find((d) => d.token === NEW).status, 'receipt_pending');
  assert.ok(posts.every((batch) => !batch.includes(NEW)), 'the accepted device is not sent again');
  assert.equal(calls.some((c) => c.sql.includes('DELETE FROM push_tokens')), false);
  assert.ok(logs.some((l) => l.includes('ticket_error=INTERNAL')));
  assert.equal(JSON.stringify(logs).includes(OLD), false, 'device tokens are not logged');
});

test('receipt errors survive a service restart and retry only that device', async () => {
  const ledger = [{ id: 'd1', notification_id: 'n1', token: OLD, platform: 'android', ticket_id: 'ticket-old', status: 'receipt_pending' }];
  const notification = { id: 'n1', user_id: 'u1', title: 'a', message: 'm', type: 'new_lead', reference_type: null, reference_id: null };
  calls.length = 0; posts = [];
  axios.post = async (url, body) => {
    if (url.includes('/getReceipts')) return { data: { data: { 'ticket-old': { status: 'error', message: 'FCM unavailable', details: { error: 'InvalidCredentials' } } } } };
    posts.push(body.map((m) => m.to));
    return { data: { data: [{ status: 'ok', id: 'ticket-retry' }] } };
  };
  handler = (sql, params) => {
    if (sql.includes("WHERE status = 'receipt_pending'")) return { rows: ledger.filter((d) => d.status === 'receipt_pending') };
    if (sql.includes('UPDATE push_notification_deliveries SET status')) {
      const row = ledger.find((d) => d.id === params[0]);
      Object.assign(row, { status: params[1], receipt_error: params[2], receipt_response: params[3] });
      return { rows: [] };
    }
    if (sql.includes('UPDATE notifications n SET')) return { rows: [] };
    if (sql.includes('UPDATE notifications SET push_claimed_at')) return { rows: [notification] };
    if (sql.includes('FROM users')) return { rows: [{ id: 'u1', settings: {} }] };
    if (sql.includes('COUNT(*)')) return { rows: [] };
    if (sql.includes('SELECT token, user_id, platform FROM push_tokens')) return { rows: [{ token: OLD, user_id: 'u1', platform: 'android' }] };
    if (sql.includes('SELECT notification_id, token, status FROM push_notification_deliveries')) return { rows: ledger.map(({ notification_id, token, status }) => ({ notification_id, token, status })) };
    if (sql.includes('INSERT INTO push_notification_deliveries')) {
      Object.assign(ledger[0], { ticket_id: params[3], status: params[4], ticket_error: params[5] });
      return { rows: [] };
    }
    return { rows: [] };
  };

  // Simulate a new process: receipt recovery reads persisted rows, not module memory.
  delete require.cache[require.resolve('../services/pushNotifications')];
  const restartedPush = require('../services/pushNotifications');
  const origErr = console.error; console.error = () => {};
  try {
    const receiptResult = await restartedPush.checkPendingReceipts();
    assert.equal(receiptResult.failed, 1);
    assert.equal(ledger[0].status, 'retryable');
    await restartedPush.dispatchPendingPushes();
  } finally { console.error = origErr; }
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0], [OLD]);
  assert.equal(ledger[0].ticket_id, 'ticket-retry');
  assert.equal(ledger[0].status, 'receipt_pending');
});

test('successful receipt finalizes the notification as pushed', async () => {
  const ledger = [{ id: 'd-ok', notification_id: 'n-ok', token: NEW, platform: 'ios', ticket_id: 'ticket-ok', status: 'receipt_pending' }];
  let finalized = false;
  axios.post = async () => ({ data: { data: { 'ticket-ok': { status: 'ok' } } } });
  handler = (sql, params) => {
    if (sql.includes("WHERE status = 'receipt_pending'")) return { rows: ledger };
    if (sql.includes('UPDATE push_notification_deliveries SET status')) {
      Object.assign(ledger[0], { status: params[1], receipt_response: params[3] });
      return { rows: [] };
    }
    if (sql.includes('UPDATE notifications n SET')) { finalized = true; return { rows: [] }; }
    return { rows: [] };
  };
  const result = await push.checkPendingReceipts();
  assert.equal(result.checked, 1);
  assert.equal(ledger[0].status, 'delivered');
  assert.equal(finalized, true);
});
