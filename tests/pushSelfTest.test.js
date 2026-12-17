const test = require('node:test');
const assert = require('node:assert/strict');

// The push self-test: a signed-in person sends one real push to their own phone and sees each stage
// (token saved -> Expo ticket -> Google/Apple receipt). It must never delete a token, never write notifications,
// never show another person's test and never return a whole push token.
const calls = [];
let tokenRows = [];
const fakeDb = {
  query: async (sql, params) => {
    calls.push({ sql, params });
    if (sql.includes('FROM push_tokens WHERE user_id')) return { rows: tokenRows };
    return { rows: [] };
  },
};
const stub = (rel, exports) => { const p = require.resolve(rel); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
stub('../config/db', fakeDb);

const axios = require('axios');
const push = require('../services/pushNotifications');

const TOKEN = 'ExponentPushToken[SECRET-abcdefghijklmnop]';
let ticket = { status: 'ok', id: 'ticket-1' };
let receipt = { status: 'ok' };
let expoSends = 0;
const installExpo = () => {
  expoSends = 0;
  axios.post = async (url) => {
    if (url.includes('/send')) { expoSends += 1; return { data: { data: [ticket] } }; }
    return { data: { data: { 'ticket-1': receipt } } };
  };
};

let userCounter = 0;
const freshUser = () => `user-${++userCounter}`;
const sentTest = async (userId) => {
  const { test: started } = await push.startPushTest(userId, { delaySeconds: 0 });
  await new Promise((resolve) => setTimeout(resolve, 20)); // the 0 s timer fires
  return started.id;
};

test('no saved token: says so plainly and sends nothing to Expo', async () => {
  installExpo(); tokenRows = []; calls.length = 0;
  const user = freshUser();
  const { test: started } = await push.startPushTest(user);
  const view = await push.getPushTest(started.id, user);
  assert.equal(view.state, 'no_token');
  assert.match(view.summary, /NO push token/);
  assert.equal(expoSends, 0);
});

test('accepted by Expo, receipt ok: reported as delivered, and the whole token is never returned', async () => {
  installExpo(); ticket = { status: 'ok', id: 'ticket-1' }; receipt = { status: 'ok' };
  tokenRows = [{ token: TOKEN, platform: 'android', updated_at: new Date() }];
  const user = freshUser();
  const id = await sentTest(user);
  const view = await push.getPushTest(id, user);
  assert.equal(view.devices[0].ticket, 'ok');
  assert.equal(view.devices[0].ticket_id, 'ticket-1');
  assert.deepEqual(view.devices[0].ticket_response, ticket);
  assert.equal(view.devices[0].receipt, 'ok');
  assert.deepEqual(view.devices[0].receipt_response, receipt);
  assert.match(view.summary, /DELIVERED/);
  assert.equal(JSON.stringify(view).includes('SECRET'), false);
  assert.equal(view.devices[0].token_hint, '...' + TOKEN.slice(-6));
});

test('Google refuses (MismatchSenderId): the summary names the code and the fix', async () => {
  installExpo(); ticket = { status: 'ok', id: 'ticket-1' };
  receipt = { status: 'error', message: 'wrong sender', details: { error: 'MismatchSenderId' } };
  tokenRows = [{ token: TOKEN, platform: 'android', updated_at: new Date() }];
  const user = freshUser();
  const view = await push.getPushTest(await sentTest(user), user);
  assert.equal(view.devices[0].receipt_error, 'MismatchSenderId');
  assert.deepEqual(view.devices[0].receipt_response, receipt);
  assert.match(view.summary, /MismatchSenderId/);
  assert.match(view.summary, /Firebase project/);
});

test('receipt not ready yet: stays pending instead of claiming success or failure', async () => {
  installExpo(); ticket = { status: 'ok', id: 'ticket-1' }; receipt = undefined;
  tokenRows = [{ token: TOKEN, platform: 'android', updated_at: new Date() }];
  const user = freshUser();
  const view = await push.getPushTest(await sentTest(user), user);
  assert.equal(view.devices[0].receipt, 'pending');
  assert.match(view.summary, /Waiting for Google/);
});

test('Expo rejects the token (DeviceNotRegistered): reported, and the token is NOT deleted by the test', async () => {
  installExpo(); calls.length = 0;
  ticket = { status: 'error', message: `"${TOKEN}" is not a valid Expo push token`, details: { error: 'DeviceNotRegistered' } };
  tokenRows = [{ token: TOKEN, platform: 'android', updated_at: new Date() }];
  const user = freshUser();
  const view = await push.getPushTest(await sentTest(user), user);
  assert.equal(view.devices[0].ticket, 'error');
  assert.equal(view.devices[0].ticket_error, 'DeviceNotRegistered');
  assert.equal(view.devices[0].ticket_response.details.error, 'DeviceNotRegistered');
  assert.match(view.summary, /Re-register/);
  assert.equal(JSON.stringify(view).includes('SECRET'), false);
  assert.equal(JSON.stringify(view).includes(TOKEN), false);
  assert.equal(calls.some((c) => /^\s*(DELETE|INSERT|UPDATE)\b/i.test(c.sql)), false);
});

test('another user cannot read a test, and a second test within seconds is refused', async () => {
  installExpo(); ticket = { status: 'ok', id: 'ticket-1' }; receipt = { status: 'ok' };
  tokenRows = [{ token: TOKEN, platform: 'android', updated_at: new Date() }];
  const user = freshUser();
  const id = await sentTest(user);
  assert.equal(await push.getPushTest(id, 'someone-else'), null);
  assert.equal((await push.startPushTest(user)).error, 'TOO_SOON');
});
