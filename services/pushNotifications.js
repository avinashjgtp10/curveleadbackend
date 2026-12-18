const axios = require('axios');
const { query } = require('../config/db');
const { isNotificationEnabled, shouldSkipForLostLead } = require('../utils/notificationTypes');

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const EXPO_RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';
// Expo only knows the real outcome (FCM/APNs accepted it or not) in the receipt, a few minutes after the ticket.
const RECEIPT_MIN_AGE_MS = 2 * 60 * 1000;
const RECEIPT_CHUNK = 1000;
const EXPO_CHUNK = 100;
// Notifications older than this are never pushed (e.g. created while the server was down) - a "new lead" alert an hour late is noise.
const MAX_AGE_MINUTES = 15;
const BATCH_SIZE = 100;
// A failed device is retried with backoff (2, 4, 8, 16 min...) at most this many sends in total, and only while the
// notification is younger than the retry window - otherwise a broken FCM key would re-send forever and, once fixed,
// flood phones with hours-old alerts.
const MAX_DELIVERY_ATTEMPTS = 5;
const RETRY_WINDOW_MINUTES = 60;
// Tells FCM/APNs to drop a push the phone could not receive in time (phone off / offline) instead of delivering it weeks later.
const MESSAGE_TTL_SECONDS = RETRY_WINDOW_MINUTES * 60;
// Expo keeps receipts for 24 hours; a ticket still without a receipt after that will never get one.
const RECEIPT_EXPIRY_HOURS = 24;
// Errors a retry can never fix. DeviceNotRegistered additionally removes the token.
const PERMANENT_ERRORS = new Set(['DeviceNotRegistered', 'MessageTooBig']);
const failureStatus = (errorCode, attemptsMade) => (PERMANENT_ERRORS.has(errorCode) || attemptsMade >= MAX_DELIVERY_ATTEMPTS ? 'permanent_failure' : 'retryable');

const isExpoToken = (token) => typeof token === 'string' && /^Expo(nent)?PushToken\[[^\]]+\]$/.test(token);

// Expo's messages often quote the whole push token ("ExponentPushToken[...]" is not a valid...). A token is a delivery address, so it never goes in the logs.
const redact = (text) => String(text || '').replace(/Expo(nent)?PushToken\[[^\]]*\]/g, '[token]');
const tokenFingerprint = (token) => require('crypto').createHash('sha256').update(String(token)).digest('hex').slice(0, 12);
const redactObject = (value) => {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(redactObject);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactObject(item)]));
  return value;
};
const safeJson = (value) => JSON.stringify(redactObject(value));

const expoHeaders = () => {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (process.env.EXPO_ACCESS_TOKEN) headers.Authorization = `Bearer ${process.env.EXPO_ACCESS_TOKEN}`;
  return headers;
};

// Expo refuses a request whose tokens belong to different Expo projects (e.g. an old and a new project) with
// PUSH_TOO_MANY_EXPERIENCE_IDS and lists the tokens per project. A token does not say which project it belongs to,
// so the project is learned from that answer and remembered here (in memory only - nothing is stored or deleted).
const projectByToken = new Map(); // token -> Expo project id
const MAX_REMEMBERED_TOKENS = 50000;
const UNKNOWN_PROJECT = '(unknown)';

const expoErrorOf = (error) => {
  const first = error.response?.data?.errors?.[0] || {};
  return { status: error.response?.status, code: first.code, message: first.message || error.message, details: first.details };
};

const requestFailedTicket = (info, projects) => ({
  status: 'error',
  requestFailed: true,
  message: info.message,
  details: { error: info.code || 'RequestFailed', httpStatus: info.status, projects },
});

const postToExpo = async (messages) => {
  const response = await axios.post(EXPO_PUSH_URL, messages, { timeout: 30000, headers: expoHeaders() });
  return response.data?.data || [];
};

/**
 * Sends one batch and returns one ticket per message, in order. Never throws and never lets one project's failure
 * affect another: a request-level failure becomes an error ticket (requestFailed: true) for just those messages.
 */
const sendBatch = async (messages, { split = true } = {}) => {
  try {
    return await postToExpo(messages);
  } catch (error) {
    const info = expoErrorOf(error);
    const groups = info.code === 'PUSH_TOO_MANY_EXPERIENCE_IDS' && split && info.details && typeof info.details === 'object' ? info.details : null;
    if (!groups) {
      console.error(`Push request failed (HTTP ${info.status || 'n/a'}, ${info.code || 'no code'}) for ${messages.length} message(s): ${redact(info.message)}`);
      return messages.map(() => requestFailedTicket(info));
    }
    // Remember which project each token belongs to, then send every project on its own.
    for (const [project, tokens] of Object.entries(groups)) {
      if (!Array.isArray(tokens)) continue;
      for (const token of tokens) {
        if (projectByToken.size < MAX_REMEMBERED_TOKENS || projectByToken.has(token)) projectByToken.set(token, project);
      }
    }
    console.warn(`Push batch mixed Expo projects (${Object.keys(groups).join(', ')}); resending one request per project.`);
    return sendGrouped(messages, false);
  }
};

/** Splits messages by (known) Expo project and sends each group separately; returns tickets aligned with `messages`. */
const sendGrouped = async (messages, allowSplit = true) => {
  const byProject = new Map(); // project -> [indexes]
  messages.forEach((message, index) => {
    const project = projectByToken.get(message.to) || UNKNOWN_PROJECT;
    if (!byProject.has(project)) byProject.set(project, []);
    byProject.get(project).push(index);
  });
  const tickets = new Array(messages.length);
  for (const [project, indexes] of byProject) {
    for (let start = 0; start < indexes.length; start += EXPO_CHUNK) {
      const slice = indexes.slice(start, start + EXPO_CHUNK);
      const result = await sendBatch(slice.map((i) => messages[i]), { split: allowSplit && project === UNKNOWN_PROJECT });
      slice.forEach((messageIndex, k) => {
        const ticket = result[k];
        tickets[messageIndex] = ticket
          ? (ticket.requestFailed ? { ...ticket, details: { ...ticket.details, projects: [project] } } : ticket)
          : { status: 'error', requestFailed: true, message: 'Expo returned no ticket for this message', details: { error: 'MissingTicket', projects: [project] } };
      });
    }
  }
  return tickets;
};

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
/**
 * Closes deliveries that can never resolve, so they neither starve the receipt poll (oldest first, LIMIT 1000) nor leave a
 * notification open forever: receipts Expo no longer has, and retries past the retry window. Outcome is recorded, not guessed.
 */
const expireStaleDeliveries = async () => {
  const expiredReceipts = (await query(
    `UPDATE push_notification_deliveries d SET status = 'permanent_failure', receipt_error = 'ReceiptExpired',
       next_retry_at = NULL, receipt_checked_at = NOW(), updated_at = NOW()
     WHERE d.status = 'receipt_pending' AND d.sent_at < NOW() - ($1 || ' hours')::interval
     RETURNING d.notification_id`, [String(RECEIPT_EXPIRY_HOURS)]
  )).rows || [];
  const expiredRetries = (await query(
    `UPDATE push_notification_deliveries d SET status = 'permanent_failure', ticket_error = COALESCE(d.ticket_error, 'RetryWindowExpired'),
       next_retry_at = NULL, updated_at = NOW()
     FROM notifications n
     WHERE n.id = d.notification_id AND d.status = 'retryable' AND n.created_at < NOW() - ($1 || ' minutes')::interval
     RETURNING d.notification_id`, [String(RETRY_WINDOW_MINUTES)]
  )).rows || [];
  if (expiredReceipts.length) console.error(`Push: ${expiredReceipts.length} delivery(ies) never got a receipt from Expo within ${RECEIPT_EXPIRY_HOURS}h; outcome unknown, marked closed (receipt_error=ReceiptExpired).`);
  if (expiredRetries.length) console.error(`Push: ${expiredRetries.length} failed delivery(ies) gave up retrying after ${RETRY_WINDOW_MINUTES} min (ticket_error kept, or RetryWindowExpired).`);
  const ids = [...new Set([...expiredReceipts, ...expiredRetries].map((row) => row.notification_id))];
  if (ids.length) await finalizePushNotifications(ids);
};

const checkPendingReceipts = async () => {
  await expireStaleDeliveries().catch((error) => console.error('Push expiry error:', error.message));
  const due = (await query(
    `SELECT id, notification_id, token, ticket_id, platform, attempt_count FROM push_notification_deliveries
     WHERE status = 'receipt_pending' AND sent_at <= NOW() - ($1 || ' milliseconds')::interval
     ORDER BY sent_at ASC LIMIT 1000`, [String(RECEIPT_MIN_AGE_MS)]
  )).rows;
  if (!due.length) return { checked: 0, failed: 0 };
  let failed = 0;
  const deadTokens = [];
  const notificationIds = new Set();
  for (let start = 0; start < due.length; start += RECEIPT_CHUNK) {
    const chunk = due.slice(start, start + RECEIPT_CHUNK);
    try {
      const response = await axios.post(EXPO_RECEIPTS_URL, { ids: chunk.map((entry) => entry.ticket_id) }, { timeout: 30000, headers: expoHeaders() });
      const receipts = response.data?.data || {};
      for (const entry of chunk) {
        const receipt = receipts[entry.ticket_id];
        if (!receipt) continue; // not ready yet; retained durably for the next receipt poll
        notificationIds.add(entry.notification_id);
        const status = receipt.status === 'ok' ? 'delivered' : failureStatus(receipt.details?.error, Number(entry.attempt_count) || 1);
        await query(
          `UPDATE push_notification_deliveries SET status = $2, receipt_error = $3, receipt_response = $4::jsonb,
             next_retry_at = CASE WHEN $2 = 'retryable' THEN NOW() + make_interval(mins => LEAST(60, power(2, attempt_count)::int)) ELSE NULL END,
             receipt_checked_at = NOW(), updated_at = NOW() WHERE id = $1`,
          [entry.id, status, receipt.status === 'ok' ? null : (receipt.details?.error || 'unknown'), safeJson(receipt)]
        );
        if (receipt.status === 'ok') { console.log(`Push receipt ok for notification ${entry.notification_id}, device ${tokenFingerprint(entry.token)} (${entry.platform || 'unknown'})`); continue; }
        failed += 1;
        const code = receipt.details?.error || 'unknown';
        console.error(`Push receipt error notification=${entry.notification_id} device=${tokenFingerprint(entry.token)} platform=${entry.platform || 'unknown'} ticket=${entry.ticket_id} receipt_error=${code}: ${safeJson(receipt)} ${RECEIPT_ERROR_HINTS[code] || ''}`.trim());
        if (code === 'DeviceNotRegistered') deadTokens.push(entry.token);
        if (status === 'permanent_failure' && !PERMANENT_ERRORS.has(code)) console.error(`Push giving up on notification=${entry.notification_id} device=${tokenFingerprint(entry.token)} after ${entry.attempt_count} attempt(s) (receipt_error=${code}).`);
      }
    } catch (error) {
      const info = expoErrorOf(error);
      console.error(`Push receipt check failed (HTTP ${info.status || 'n/a'}, ${info.code || 'no code'}; will retry): ${redact(info.message)}`);
    }
  }
  if (deadTokens.length) await query('DELETE FROM push_tokens WHERE token = ANY($1::text[])', [deadTokens]).catch(() => {});
  if (notificationIds.size) await finalizePushNotifications([...notificationIds]);
  return { checked: notificationIds.size, failed };
};

// A notification stays claimed while any accepted Expo ticket awaits a receipt. Retryable devices
// release the claim; successful and permanently invalid devices are never sent again.
const finalizePushNotifications = async (ids) => {
  if (!ids.length) return;
  await query(
    `UPDATE notifications n SET
       pushed_at = CASE WHEN EXISTS (
         SELECT 1 FROM push_notification_deliveries d WHERE d.notification_id = n.id AND d.status IN ('receipt_pending', 'retryable')
       ) THEN NULL ELSE NOW() END,
       push_claimed_at = CASE WHEN EXISTS (
         SELECT 1 FROM push_notification_deliveries d WHERE d.notification_id = n.id AND d.status = 'receipt_pending'
       ) THEN NOW() ELSE NULL END
     WHERE n.id = ANY($1::uuid[])`, [ids]
  );
};

/**
 * Sends every in-app notification that hasn't been pushed yet to the phones of the user it belongs to.
 * Rows are claimed with UPDATE ... SKIP LOCKED, so two server processes never send the same notification twice.
 * Returns how many pushes were handed to Expo.
 */
const dispatchPendingPushes = async () => {
  const claimed = await query(
    `UPDATE notifications SET push_claimed_at = NOW()
     WHERE id IN (
       SELECT id FROM notifications
       WHERE pushed_at IS NULL
         AND (push_claimed_at IS NULL OR push_claimed_at < NOW() - INTERVAL '10 minutes')
         AND (created_at > NOW() - ($1 || ' minutes')::interval OR (
           created_at > NOW() - ($3 || ' minutes')::interval AND EXISTS (
             SELECT 1 FROM push_notification_deliveries d WHERE d.notification_id = notifications.id AND d.status = 'retryable'
               AND (d.next_retry_at IS NULL OR d.next_retry_at <= NOW())
           )
         ))
         -- A user with no registered phone is left unclaimed (not marked as pushed), so the push still goes out if the
         -- phone registers within MAX_AGE_MINUTES instead of being lost for good.
         AND EXISTS (
           SELECT 1 FROM push_tokens pt WHERE pt.user_id = notifications.user_id
             AND RIGHT(pt.token, 1) = ']'
             AND ((pt.token LIKE 'ExpoPushToken[%]%' AND pt.token <> 'ExpoPushToken[]')
               OR (pt.token LIKE 'ExponentPushToken[%]%' AND pt.token <> 'ExponentPushToken[]'))
         )
       ORDER BY created_at ASC LIMIT $2
       FOR UPDATE SKIP LOCKED
     )
     RETURNING id, user_id, title, message, type, reference_type, reference_id`,
    [String(MAX_AGE_MINUTES), BATCH_SIZE, String(RETRY_WINDOW_MINUTES)]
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
  const tokenRows = (await query('SELECT token, user_id, platform FROM push_tokens WHERE user_id = ANY($1::uuid[])', [userIds])).rows;
  const tokensByUser = new Map();
  for (const row of tokenRows) {
    if (!isExpoToken(row.token)) continue;
    if (!tokensByUser.has(row.user_id)) tokensByUser.set(row.user_id, []);
    tokensByUser.get(row.user_id).push({ token: row.token, platform: row.platform || null });
  }
  // The rows were already claimed above, so a user with no registered phone loses these pushes for good - say so, because
  // otherwise "nothing arrives" leaves no trace in the logs at all.
  const noPhone = claimed.rows.filter((row) => !(tokensByUser.get(row.user_id) || []).length);
  if (noPhone.length) {
    console.warn(`Push skipped: ${noPhone.length} notification(s) [${[...new Set(noPhone.map((r) => r.type))].join(', ')}] belong to user(s) with no push token registered (${[...new Set(noPhone.map((r) => r.user_id))].join(', ')}).`);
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
  const skipped = []; // notifications deliberately not pushed (type:reason), logged below
  const messageNotificationIds = []; // same order as `messages`, so a failed batch can be put back in the queue
  for (const row of claimed.rows) {
    const lead = row.reference_type === 'lead' ? leads.get(row.reference_id) : null;
    const userSettings = settingsByUser.get(row.user_id);
    if (!(tokensByUser.get(row.user_id) || []).length) continue; // already reported above
    if (!isNotificationEnabled(userSettings, row.type)) { skipped.push(`${row.type}:switched-off`); continue; }
    if (lead && lead.is_lost && shouldSkipForLostLead(userSettings, row.type)) { skipped.push(`${row.type}:lost-lead`); continue; }
    const data = {
      notification_id: row.id,
      type: row.type,
      ...(lead ? { lead_id: lead.id, lead_name: lead.name, lead_phone: lead.phone, lead_stage: lead.stage } : {}),
    };
    for (const device of tokensByUser.get(row.user_id) || []) {
      const token = device.token;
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
        ttl: MESSAGE_TTL_SECONDS,
      });
    }
  }
  if (skipped.length) console.log(`Push not sent for ${skipped.length} notification(s) because of the user's settings: ${skipped.join(', ')}`);
  if (!messages.length) {
    const readyToFinalize = claimed.rows.filter((row) => (tokensByUser.get(row.user_id) || []).length);
    const withoutDevice = claimed.rows.filter((row) => !(tokensByUser.get(row.user_id) || []).length);
    if (readyToFinalize.length) await query('UPDATE notifications SET pushed_at = NOW(), push_claimed_at = NULL WHERE id = ANY($1::uuid[])', [readyToFinalize.map((r) => r.id)]);
    if (withoutDevice.length) await query('UPDATE notifications SET push_claimed_at = NULL WHERE id = ANY($1::uuid[])', [withoutDevice.map((r) => r.id)]);
    return 0;
  }

  let sent = 0;
  const deadTokens = [];
  const byToken = new Map();
  const notificationIds = [...new Set(messageNotificationIds)];
  const priorRows = (await query(
    `SELECT notification_id, token, status, next_retry_at, attempt_count FROM push_notification_deliveries
     WHERE notification_id = ANY($1::uuid[])`, [notificationIds]
  )).rows;
  for (const row of priorRows) byToken.set(`${row.notification_id}:${row.token}`, row);
  const eligibleMessages = [];
  const eligibleIndexes = [];
  messages.forEach((message, index) => {
    const prior = byToken.get(`${messageNotificationIds[index]}:${message.to}`);
    if (prior && ['delivered', 'receipt_pending', 'permanent_failure'].includes(prior.status)) return;
    if (prior?.status === 'retryable' && prior.next_retry_at && new Date(prior.next_retry_at).getTime() > Date.now()) return;
    eligibleMessages.push(message); eligibleIndexes.push(index);
  });
  const tickets = eligibleMessages.length ? await sendGrouped(eligibleMessages) : [];
  for (let index = 0; index < eligibleMessages.length; index += 1) {
    const message = eligibleMessages[index];
    const originalIndex = eligibleIndexes[index];
    const ticket = tickets[index];
    const notificationId = messageNotificationIds[originalIndex];
    const tokenHash = tokenFingerprint(message.to);
    const platform = (tokenRows.find((row) => row.token === message.to) || {}).platform || null;
    const attemptsMade = (Number(byToken.get(`${notificationId}:${message.to}`)?.attempt_count) || 0) + 1;
    let status;
    let errorCode = ticket?.details?.error || (ticket?.requestFailed ? 'RequestFailed' : 'unknown');
    if (ticket?.status === 'ok') {
      sent += 1;
      if (ticket.id) status = 'receipt_pending';
      else errorCode = 'MissingTicketId';
    }
    if (!status) {
      status = failureStatus(errorCode, attemptsMade);
      if (errorCode === 'DeviceNotRegistered') deadTokens.push(message.to);
      else if (status === 'permanent_failure' && !PERMANENT_ERRORS.has(errorCode)) console.error(`Push giving up on notification=${notificationId} device=${tokenHash} after ${attemptsMade} attempt(s) (ticket_error=${errorCode}).`);
    }
    await query(
      `INSERT INTO push_notification_deliveries
         (notification_id, token, platform, ticket_id, status, ticket_error, ticket_response, attempt_count, next_retry_at, sent_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 1, CASE WHEN $5 = 'retryable' THEN NOW() + INTERVAL '1 minute' ELSE NULL END, NOW(), NOW())
       ON CONFLICT (notification_id, token) DO UPDATE SET
         platform = EXCLUDED.platform, ticket_id = EXCLUDED.ticket_id, status = EXCLUDED.status,
         ticket_error = EXCLUDED.ticket_error, receipt_error = NULL, ticket_response = EXCLUDED.ticket_response,
         receipt_response = NULL, attempt_count = push_notification_deliveries.attempt_count + 1,
         next_retry_at = CASE WHEN EXCLUDED.status = 'retryable'
           THEN NOW() + make_interval(mins => LEAST(60, power(2, push_notification_deliveries.attempt_count)::int)) ELSE NULL END,
         sent_at = NOW(), receipt_checked_at = NULL, updated_at = NOW()`,
      [notificationId, message.to, platform, status === 'receipt_pending' ? ticket.id : null, status, status === 'retryable' || status === 'permanent_failure' ? errorCode : null, safeJson(ticket || {})]
    );
    if (status === 'retryable' || status === 'permanent_failure') {
      console.error(`Push ticket error notification=${notificationId} device=${tokenHash} platform=${platform || 'unknown'} ticket_error=${errorCode}: ${safeJson(ticket || {})}`);
    }
  }
  if (deadTokens.length) await query('DELETE FROM push_tokens WHERE token = ANY($1::text[])', [deadTokens]).catch(() => {});
  // Tickets in receipt_pending keep the row claimed. Errors release it; successful devices are
  // excluded by the ledger on the next attempt, preventing duplicate pushes to those devices.
  const allIds = [...new Set(claimed.rows.map((r) => r.id))];
  if (allIds.length) await finalizePushNotifications(allIds);

  console.log(`Push dispatch: ${claimed.rows.length} notification(s) claimed, ${messages.length} message(s) sent to Expo, ${sent} accepted.`);
  // DeviceNotRegistered tokens were removed above; their ledger rows remain for diagnostics.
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

// ---------------------------------------------------------------------------------------------------------------------
// Self-test: lets a signed-in person send ONE real push to their own phone(s) and see, stage by stage, what happened
// (token saved? Expo ticket? Google/Apple receipt?). It never touches the notifications table and never deletes a token.
// Results live in memory for an hour.
// ---------------------------------------------------------------------------------------------------------------------
const TEST_TTL_MS = 60 * 60 * 1000;
const TEST_MIN_GAP_MS = 20 * 1000; // one test per person every 20 s
const MAX_TESTS = 200;
const pushTests = new Map(); // id -> test
const lastTestAt = new Map(); // userId -> ms

const tokenHint = (token) => `...${String(token).slice(-6)}`; // never the whole token

const pruneTests = () => {
  const now = Date.now();
  for (const [id, t] of pushTests) if (now - t.createdAt > TEST_TTL_MS) pushTests.delete(id);
  while (pushTests.size > MAX_TESTS) pushTests.delete(pushTests.keys().next().value);
};

const runTestSend = async (test) => {
  const messages = test.devices.filter((d) => d.valid).map((d) => ({
    to: d.token, title: 'CurveLead server test', body: 'If you can see this with the app closed, push notifications work.',
    data: { type: 'test' }, sound: 'default', priority: 'high', channelId: 'lead-alerts',
  }));
  const tickets = messages.length ? await sendGrouped(messages) : [];
  const valid = test.devices.filter((d) => d.valid);
  valid.forEach((device, i) => {
    const ticket = tickets[i];
    device.project = projectByToken.get(device.token) || null;
    device.ticketResponse = redactObject(ticket || null);
    if (ticket?.status === 'ok' && ticket.id) { device.ticket = 'ok'; device.ticketId = ticket.id; device.receipt = 'pending'; }
    else if (ticket?.status === 'ok') { device.ticket = 'error'; device.ticketError = 'MissingTicketId'; device.receipt = 'not_requested'; }
    else {
      device.ticket = 'error';
      device.ticketError = ticket?.details?.error || (ticket?.requestFailed ? 'RequestFailed' : 'unknown');
      device.ticketMessage = redact(ticket?.message) || null;
      console.error(`Push test ticket error device=${tokenFingerprint(device.token)} platform=${device.platform || 'unknown'} ticket_error=${device.ticketError}: ${safeJson(ticket || {})}`);
    }
  });
  test.state = 'sent';
  test.sentAt = Date.now();
};

/** Starts a test for one user. Returns the test id; the push goes out after `delaySeconds` so the app can be closed first. */
const startPushTest = async (userId, { delaySeconds = 20 } = {}) => {
  const last = lastTestAt.get(userId) || 0;
  if (Date.now() - last < TEST_MIN_GAP_MS) return { error: 'TOO_SOON' };
  lastTestAt.set(userId, Date.now());
  pruneTests();
  const rows = (await query('SELECT token, platform, updated_at FROM push_tokens WHERE user_id = $1 ORDER BY updated_at DESC', [userId])).rows;
  const delay = Math.min(60, Math.max(0, Math.round(Number(delaySeconds) || 0)));
  const test = {
    id: require('crypto').randomUUID(), userId, createdAt: Date.now(), sendAt: Date.now() + delay * 1000,
    state: rows.length ? 'waiting' : 'no_token',
    devices: rows.map((r) => ({ token: r.token, valid: isExpoToken(r.token), platform: r.platform || null, registeredAt: r.updated_at, hint: tokenHint(r.token) })),
  };
  pushTests.set(test.id, test);
  if (rows.length) {
    const timer = setTimeout(() => { runTestSend(test).catch((error) => { test.state = 'failed'; test.failure = redact(error.message); }); }, delay * 1000);
    if (timer.unref) timer.unref();
  }
  return { test };
};

const refreshTestReceipts = async (test) => {
  const pending = test.devices.filter((d) => d.receipt === 'pending' && d.ticketId);
  if (!pending.length) return;
  try {
    const response = await axios.post(EXPO_RECEIPTS_URL, { ids: pending.map((d) => d.ticketId) }, { timeout: 15000, headers: expoHeaders() });
    const receipts = response.data?.data || {};
    for (const device of pending) {
      const receipt = receipts[device.ticketId];
      if (!receipt) continue;
      device.receiptResponse = redactObject(receipt);
      if (receipt.status === 'ok') device.receipt = 'ok';
      else {
        device.receipt = 'error'; device.receiptError = receipt.details?.error || 'unknown'; device.receiptMessage = redact(receipt.message) || null;
        console.error(`Push test receipt error device=${tokenFingerprint(device.token)} platform=${device.platform || 'unknown'} ticket=${device.ticketId} receipt_error=${device.receiptError}: ${safeJson(receipt)}`);
      }
    }
  } catch (error) { test.receiptCheckError = redact(expoErrorOf(error).message); }
};

const plainSummary = (test) => {
  if (test.state === 'no_token') return 'The server has NO push token saved for your user. The phone must register: open Notification Settings and tap "Re-register this phone", then test again.';
  if (test.state === 'failed') return `The test could not be sent: ${test.failure || 'unknown error'}.`;
  if (test.state === 'waiting') return `Sending in ${Math.max(0, Math.ceil((test.sendAt - Date.now()) / 1000))} seconds. Close the app completely now (swipe it away).`;
  const bad = test.devices.filter((d) => !d.valid);
  if (bad.length === test.devices.length) return 'The saved token is not a valid Expo push token. Tap "Re-register this phone".';
  const rejected = test.devices.find((d) => d.ticket === 'error');
  if (rejected) {
    const code = rejected.ticketError;
    if (code === 'DeviceNotRegistered') return 'Expo says this token is not registered. Tap "Re-register this phone" (the app may have been reinstalled or built under another Expo project).';
    if (code === 'PUSH_TOO_MANY_EXPERIENCE_IDS') return 'Your tokens belong to different Expo projects. Log out and in again on the newest build.';
    return `Expo rejected the push (${code}): ${rejected.ticketMessage || ''}`.trim();
  }
  const failed = test.devices.find((d) => d.receipt === 'error');
  if (failed) return `Expo accepted the push but Google/Apple refused it (${failed.receiptError}). ${RECEIPT_ERROR_HINTS[failed.receiptError] || failed.receiptMessage || ''}`.trim();
  if (test.devices.some((d) => d.receipt === 'ok')) return 'DELIVERED to Google/Apple. If nothing appeared on the phone, the cause is on the phone itself: notification permission, the "Lead alerts" channel, battery restrictions, or a manufacturer auto-start setting.';
  return 'Expo accepted the push. Waiting for Google\'s answer (can take a few minutes). Check again shortly.';
};

/** Current state of a test, for its owner only. Asks Expo for receipts that are still pending. */
const getPushTest = async (id, userId) => {
  const test = pushTests.get(id);
  if (!test || test.userId !== userId) return null;
  if (test.state === 'sent') await refreshTestReceipts(test);
  return {
    id: test.id, state: test.state, summary: plainSummary(test), receipt_check_error: test.receiptCheckError || null,
    devices: test.devices.map((d) => ({
      token_hint: d.hint, platform: d.platform, registered_at: d.registeredAt, valid_token: d.valid, expo_project: d.project || null,
      ticket: d.ticket || null, ticket_id: d.ticketId || null, ticket_error: d.ticketError || null,
      ticket_response: d.ticketResponse || null, receipt: d.receipt || null, receipt_error: d.receiptError || null,
      receipt_response: d.receiptResponse || null,
    })),
  };
};

module.exports = {
  sendGrouped, _projectByToken: projectByToken, dispatchPendingPushes, runPushDispatcher, checkPendingReceipts, isExpoToken,
  startPushTest, getPushTest, _pushTests: pushTests, _lastTestAt: lastTestAt,
};
