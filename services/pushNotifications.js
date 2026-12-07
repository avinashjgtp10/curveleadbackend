const axios = require('axios');
const { query } = require('../config/db');
const { isNotificationEnabled, shouldSkipForLostLead } = require('../utils/notificationTypes');

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const EXPO_RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';
// Expo only knows the real outcome (FCM/APNs accepted it or not) in the receipt, a few minutes after the ticket.
const RECEIPT_MIN_AGE_MS = 2 * 60 * 1000;
const RECEIPT_MAX_AGE_MS = 30 * 60 * 1000; // give up on receipts Expo never returns (they are only kept 24h anyway)
const RECEIPT_CHUNK = 1000;
const MAX_PENDING_RECEIPTS = 20000;
const EXPO_CHUNK = 100;
// Notifications older than this are never pushed (e.g. created while the server was down) - a "new lead" alert an hour late is noise.
const MAX_AGE_MINUTES = 15;
const BATCH_SIZE = 100;

const isExpoToken = (token) => typeof token === 'string' && /^Expo(nent)?PushToken\[[^\]]+\]$/.test(token);

const expoHeaders = () => {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (process.env.EXPO_ACCESS_TOKEN) headers.Authorization = `Bearer ${process.env.EXPO_ACCESS_TOKEN}`;
  return headers;
};

const sendToExpo = async (messages) => {
  const response = await axios.post(EXPO_PUSH_URL, messages, { timeout: 30000, headers: expoHeaders() });
  return response.data?.data || [];
};

// Tickets Expo accepted, waiting for their receipt. Kept in memory: after a server restart the pending ones are
// simply not checked (the push itself is unaffected).
const pendingReceipts = []; // { id, token, notificationId, at }

// What each receipt error means and what to do about it - logged so it is obvious why a phone got nothing.
const RECEIPT_ERROR_HINTS = {
  InvalidCredentials: 'FCM/APNs credentials are missing or wrong for this app. Upload the FCM V1 service-account key (Android) / push key (iOS) to Expo: run `eas credentials`.',
  MismatchSenderId: 'The app was built with a different Firebase project than the FCM key uploaded to Expo. Upload the key of the Firebase project whose google-services.json is in the build.',
  MessageRateExceeded: 'Sending too fast to this device; Expo/FCM throttled it.',
  MessageTooBig: 'Payload over 4KB; shorten the notification data.',
  DeviceNotRegistered: 'The phone no longer accepts pushes (app uninstalled or token expired); the token was removed.',
};

/**
 * Asks Expo for the receipts of tickets sent a few minutes ago. A ticket only says "Expo accepted it" - the receipt says
 * whether Google/Apple accepted it. Never throws: a failure here must not affect sending.
 */
const checkPendingReceipts = async () => {
  const now = Date.now();
  const due = pendingReceipts.filter((entry) => now - entry.at >= RECEIPT_MIN_AGE_MS);
  if (!due.length) return { checked: 0, failed: 0 };

  let failed = 0;
  const finished = new Set();
  const deadTokens = [];
  for (let start = 0; start < due.length; start += RECEIPT_CHUNK) {
    const chunk = due.slice(start, start + RECEIPT_CHUNK);
    try {
      const response = await axios.post(EXPO_RECEIPTS_URL, { ids: chunk.map((entry) => entry.id) }, { timeout: 30000, headers: expoHeaders() });
      const receipts = response.data?.data || {};
      for (const entry of chunk) {
        const receipt = receipts[entry.id];
        if (!receipt) continue; // not ready yet - asked again next time, until RECEIPT_MAX_AGE_MS
        finished.add(entry.id);
        if (receipt.status === 'ok') continue;
        failed += 1;
        const code = receipt.details?.error || 'unknown';
        console.error(`Push delivery failed (${code}) for notification ${entry.notificationId}, token ${entry.token.slice(0, 24)}...: ${receipt.message || ''} ${RECEIPT_ERROR_HINTS[code] ? `-> ${RECEIPT_ERROR_HINTS[code]}` : ''}`.trim());
        if (code === 'DeviceNotRegistered') deadTokens.push(entry.token);
      }
    } catch (error) {
      console.error('Push receipt check failed (will retry):', error.response?.data?.errors?.[0]?.message || error.message);
    }
  }
  // Drop the finished ones and the ones Expo never answered for.
  for (let i = pendingReceipts.length - 1; i >= 0; i -= 1) {
    if (finished.has(pendingReceipts[i].id) || now - pendingReceipts[i].at > RECEIPT_MAX_AGE_MS) pendingReceipts.splice(i, 1);
  }
  if (deadTokens.length) await query('DELETE FROM push_tokens WHERE token = ANY($1::text[])', [deadTokens]).catch(() => {});
  return { checked: finished.size, failed };
};

/**
 * Sends every in-app notification that hasn't been pushed yet to the phones of the user it belongs to.
 * Rows are claimed with UPDATE ... SKIP LOCKED, so two server processes never send the same notification twice.
 * Returns how many pushes were handed to Expo.
 */
const dispatchPendingPushes = async () => {
  const claimed = await query(
    `UPDATE notifications SET pushed_at = NOW()
     WHERE id IN (
       SELECT id FROM notifications
       WHERE pushed_at IS NULL AND created_at > NOW() - ($1 || ' minutes')::interval
       ORDER BY created_at ASC LIMIT $2
       FOR UPDATE SKIP LOCKED
     )
     RETURNING id, user_id, title, message, type, reference_type, reference_id`,
    [String(MAX_AGE_MINUTES), BATCH_SIZE]
  );
  if (!claimed.rows.length) return 0;

  const userIds = [...new Set(claimed.rows.map((row) => row.user_id))];
  // Some code paths write notifications straight to the table and skip the user's Notification Settings, so the
  // switches are applied here too - whatever created the notification, a switched-off group never reaches the phone.
  const settingsRows = (await query('SELECT id, settings FROM users WHERE id = ANY($1::uuid[])', [userIds])).rows;
  const settingsByUser = new Map(settingsRows.map((row) => [row.id, row.settings]));
  // iPhone shows this number on the app icon. It counts everything still unread, including the notifications being sent now.
  const unreadRows = (await query(
    'SELECT user_id, COUNT(*)::int AS unread FROM notifications WHERE user_id = ANY($1::uuid[]) AND is_read = false GROUP BY user_id',
    [userIds]
  )).rows;
  const unreadByUser = new Map(unreadRows.map((row) => [row.user_id, row.unread]));
  const tokenRows = (await query('SELECT token, user_id FROM push_tokens WHERE user_id = ANY($1::uuid[])', [userIds])).rows;
  const tokensByUser = new Map();
  for (const row of tokenRows) {
    if (!isExpoToken(row.token)) continue;
    if (!tokensByUser.has(row.user_id)) tokensByUser.set(row.user_id, []);
    tokensByUser.get(row.user_id).push(row.token);
  }

  const leadIds = [...new Set(claimed.rows.filter((row) => row.reference_type === 'lead' && row.reference_id).map((row) => row.reference_id))];
  const leads = new Map();
  if (leadIds.length) {
    const leadRows = await query(
      `SELECT l.id, l.name, l.phone, l.stage,
              EXISTS (SELECT 1 FROM lead_stages s WHERE s.tenant_id = l.tenant_id AND LOWER(s.name) = LOWER(l.stage) AND s.is_lost = true) AS is_lost
       FROM leads l WHERE l.id = ANY($1::uuid[])`,
      [leadIds]
    );
    for (const lead of leadRows.rows) leads.set(lead.id, lead);
  }

  const messages = [];
  const messageNotificationIds = []; // same order as `messages`, so a failed batch can be put back in the queue
  // A notification stays "pushed" only once Expo accepted it for at least one phone. Everything else (no token yet,
  // Expo unreachable, ticket rejected for a temporary reason) is released below and retried on the next tick, until
  // it is older than MAX_AGE_MINUTES.
  const deliveredIds = new Set();
  const attemptedIds = new Set();
  const noTokenIds = new Set();
  for (const row of claimed.rows) {
    const lead = row.reference_type === 'lead' ? leads.get(row.reference_id) : null;
    const userSettings = settingsByUser.get(row.user_id);
    if (!isNotificationEnabled(userSettings, row.type)) continue;
    if (lead && lead.is_lost && shouldSkipForLostLead(userSettings, row.type)) continue;
    if (!(tokensByUser.get(row.user_id) || []).length) { noTokenIds.add(row.id); continue; }
    attemptedIds.add(row.id);
    const data = {
      notification_id: row.id,
      type: row.type,
      ...(lead ? { lead_id: lead.id, lead_name: lead.name, lead_phone: lead.phone, lead_stage: lead.stage } : {}),
    };
    for (const token of tokensByUser.get(row.user_id) || []) {
      messageNotificationIds.push(row.id);
      messages.push({
        to: token,
        title: row.title,
        body: row.message || '',
        data,
        sound: 'default',
        badge: unreadByUser.get(row.user_id) || 1,
        priority: 'high',
        channelId: 'lead-alerts',
      });
    }
  }
  let sent = 0;
  const deadTokens = [];
  for (let start = 0; start < messages.length; start += EXPO_CHUNK) {
    const batch = messages.slice(start, start + EXPO_CHUNK);
    try {
      const tickets = await sendToExpo(batch);
      batch.forEach((message, index) => {
        const ticket = tickets[index];
        const notificationId = messageNotificationIds[start + index];
        if (ticket?.status === 'ok') {
          sent += 1;
          deliveredIds.add(notificationId);
          if (ticket.id && pendingReceipts.length < MAX_PENDING_RECEIPTS) {
            pendingReceipts.push({ id: ticket.id, token: message.to, notificationId, at: Date.now() });
          }
        } else if (ticket?.details?.error === 'DeviceNotRegistered') {
          deadTokens.push(message.to);
          console.error(`Push not sent (DeviceNotRegistered) for notification ${notificationId}, token ${message.to.slice(0, 24)}... removed.`);
        } else {
          console.error(`Push rejected for notification ${notificationId}, token ${message.to.slice(0, 24)}...: ${ticket?.details?.error || ticket?.message || 'no ticket returned'} (will retry)`);
        }
      });
    } catch (error) {
      // Expo couldn't be reached at all: the notifications are released below so the next tick tries again.
      console.error('Push send failed (will retry):', error.response?.data?.errors?.[0]?.message || error.message);
    }
  }
  // Release what was not delivered to any phone. A notification already accepted for another of the user's phones
  // stays marked, so a retry never sends a duplicate to the phone that already got it.
  const retryIds = [...attemptedIds].filter((id) => !deliveredIds.has(id)).concat([...noTokenIds]);
  if (retryIds.length) await query('UPDATE notifications SET pushed_at = NULL WHERE id = ANY($1::uuid[])', [retryIds]).catch((error) => console.error('Could not release notifications for retry:', error.message));

  // The phone uninstalled the app or turned notifications off for good - stop sending to that token.
  if (deadTokens.length) await query('DELETE FROM push_tokens WHERE token = ANY($1::text[])', [deadTokens]).catch(() => {});
  return sent;
};

let running = false;
// While the migration is missing the dispatcher pauses, then tries again on its own, so running the migration
// is enough - no server restart needed.
const RETRY_AFTER_MIGRATION_MS = 5 * 60 * 1000;
let pausedUntil = 0;
/** Safe to call on a timer: skips a tick if the previous one is still running and never throws. */
const runPushDispatcher = async () => {
  if (running || Date.now() < pausedUntil) return;
  running = true;
  try { await dispatchPendingPushes(); }
  catch (error) {
    // 42703 / 42P01 = the migration hasn't been run yet. Say so once per pause instead of failing every few seconds.
    if (error.code === '42703' || error.code === '42P01') {
      pausedUntil = Date.now() + RETRY_AFTER_MIGRATION_MS;
      console.error('Push notifications are off: run models/migration_push_notifications.sql (checking again in 5 minutes).');
    } else console.error('Push dispatcher error:', error.message);
  }
  finally { running = false; }
  // After sending, so a slow or failing receipt check can never hold up or break the dispatcher.
  await checkPendingReceipts().catch((error) => console.error('Push receipt error:', error.message));
};

// ---------------------------------------------------------------------------------------------------------------
// Push test: sends ONE real push (server -> Expo -> FCM/APNs -> phone) to the signed-in user's saved tokens, after a
// short delay so the person can swipe the app away first. Each stage (token saved, Expo ticket, Google receipt) is
// reported separately so a failure names the exact step. Kept in memory for an hour; the dispatcher is untouched.
// ---------------------------------------------------------------------------------------------------------------
const TEST_TTL_MS = 60 * 60 * 1000;
const MAX_TEST_DELAY_SECONDS = 120;
const MAX_TESTS_KEPT = 200;
const pushTests = new Map(); // id -> { id, userId, devices, delaySeconds, startedAt, sentAt }

const pruneTests = () => {
  const now = Date.now();
  for (const [id, test] of pushTests) if (now - test.startedAt > TEST_TTL_MS) pushTests.delete(id);
  while (pushTests.size > MAX_TESTS_KEPT) pushTests.delete(pushTests.keys().next().value);
};

const tokenHint = (token) => `${token.slice(0, 18)}...${token.slice(-4)}`;

const runPushTest = async (test) => {
  const targets = test.devices.filter((device) => device.valid);
  try {
    if (targets.length) {
      const tickets = await sendToExpo(targets.map((device) => ({
        to: device.token,
        title: 'CurveLead push test',
        body: 'If you can read this with the app closed, push notifications work.',
        data: { type: 'push_test', test_id: test.id },
        sound: 'default',
        priority: 'high',
        channelId: 'lead-alerts',
      })));
      targets.forEach((device, index) => {
        const ticket = tickets[index];
        if (ticket?.status === 'ok') { device.ticket = 'ok'; device.ticketId = ticket.id || null; device.receipt = 'pending'; }
        else { device.ticket = 'error'; device.ticketError = ticket?.details?.error || ticket?.message || 'unknown'; }
      });
    }
  } catch (error) {
    const reason = error.response?.data?.errors?.[0]?.message || error.message;
    console.error('Push test send failed:', reason);
    targets.forEach((device) => { device.ticket = 'error'; device.ticketError = `Could not reach Expo: ${reason}`; });
  }
  test.sentAt = Date.now();
};

/** Starts a test for this user and returns its public view (see describePushTest). */
const startPushTest = async (userId, delaySeconds) => {
  pruneTests();
  const delay = Math.min(Math.max(Math.round(Number(delaySeconds) || 0), 0), MAX_TEST_DELAY_SECONDS);
  const rows = (await query('SELECT token, platform, updated_at FROM push_tokens WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 10', [userId])).rows;
  const test = {
    id: require('crypto').randomUUID(),
    userId,
    delaySeconds: delay,
    startedAt: Date.now(),
    sentAt: null,
    devices: rows.map((row) => {
      const valid = isExpoToken(row.token);
      return {
        token: row.token, platform: row.platform, registeredAt: row.updated_at, valid,
        ticket: valid ? null : 'error', ticketError: valid ? null : 'Not a valid Expo push token', ticketId: null, receipt: null, receiptError: null,
      };
    }),
  };
  pushTests.set(test.id, test);
  if (test.devices.length) {
    const timer = setTimeout(() => {
      runPushTest(test).catch((error) => console.error('Push test error:', error.message));
    }, delay * 1000);
    if (timer.unref) timer.unref();
  }
  return describePushTest(test);
};

/** Fetches any receipts that are ready for this test's accepted tickets (never throws). */
const refreshTestReceipts = async (test) => {
  const waiting = test.devices.filter((device) => device.ticket === 'ok' && device.ticketId && device.receipt === 'pending');
  if (!waiting.length) return;
  try {
    const response = await axios.post(EXPO_RECEIPTS_URL, { ids: waiting.map((device) => device.ticketId) }, { timeout: 15000, headers: expoHeaders() });
    const receipts = response.data?.data || {};
    for (const device of waiting) {
      const receipt = receipts[device.ticketId];
      if (!receipt) continue;
      if (receipt.status === 'ok') { device.receipt = 'ok'; continue; }
      const code = receipt.details?.error || 'unknown';
      device.receipt = 'error';
      device.receiptError = code;
      console.error(`Push test delivery failed (${code}) for token ${tokenHint(device.token)}: ${receipt.message || ''}`.trim());
      if (code === 'DeviceNotRegistered') await query('DELETE FROM push_tokens WHERE token = $1', [device.token]).catch(() => {});
    }
  } catch (error) {
    console.error('Push test receipt check failed:', error.response?.data?.errors?.[0]?.message || error.message);
  }
};

const describePushTest = (test) => {
  const devices = test.devices.map((device) => ({
    token_hint: tokenHint(device.token),
    platform: device.platform || null,
    registered_at: device.registeredAt ? new Date(device.registeredAt).toISOString() : null,
    valid_token: device.valid,
    expo_project: null,
    ticket: device.ticket,
    ticket_error: device.ticketError,
    receipt: device.receipt,
    receipt_error: device.receiptError,
  }));

  if (!test.devices.length) {
    return {
      id: test.id, state: 'no_token', devices,
      summary: 'The server has no push token saved for your account, so it has nothing to send to. Open the app, wait about 15 seconds on Notification Settings until it says "registered", then try again. If it says registered but this still appears, the app is probably talking to a different server than this one.',
    };
  }
  if (!test.sentAt) {
    const left = Math.max(0, Math.ceil((test.startedAt + test.delaySeconds * 1000 - Date.now()) / 1000));
    return { id: test.id, state: 'waiting', devices, summary: left > 0 ? `The push will be sent in about ${left} seconds.` : 'Sending the push now.' };
  }
  const rejected = test.devices.find((device) => device.ticket === 'error' || device.receipt === 'error');
  if (rejected) {
    const code = rejected.receiptError || rejected.ticketError;
    return { id: test.id, state: 'failed', devices, summary: `The push was not delivered (${code}). ${RECEIPT_ERROR_HINTS[code] || 'See the server log lines starting with "Push" for details.'}` };
  }
  if (test.devices.some((device) => device.receipt === 'pending')) {
    return { id: test.id, state: 'sent', devices, summary: "Expo accepted the push. Google has not confirmed delivery yet - check again in a minute. If it never shows on the phone, check the phone's notification and battery settings." };
  }
  return {
    id: test.id, state: 'sent', devices,
    summary: 'Expo and Google both accepted the push, so the server side works. If the phone showed nothing, the phone is blocking it: Settings > Apps > CurveLead > Notifications (turn on "Lead alerts") and set Battery to Unrestricted.',
  };
};

/** The stored test for this user (null if unknown, expired or not theirs), with fresh receipts. */
const getPushTest = async (userId, id) => {
  pruneTests();
  const test = pushTests.get(id);
  if (!test || test.userId !== userId) return null;
  await refreshTestReceipts(test);
  return describePushTest(test);
};

module.exports = { dispatchPendingPushes, runPushDispatcher, checkPendingReceipts, isExpoToken, startPushTest, getPushTest, _pendingReceipts: pendingReceipts };
