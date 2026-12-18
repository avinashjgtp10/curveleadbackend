const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Notification history (the database rows the app lists after being away for days) is independent of push delivery:
// push follows retry/TTL rules, the rows stay stored and are fetched from the API, page by page.
const calls = [];
let handler = () => ({ rows: [] });
const stub = (rel, exports) => { const p = require.resolve(rel); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
stub('../config/db', { query: async (sql, params) => { calls.push({ sql, params }); return handler(sql, params) || { rows: [] }; } });

const { getNotifications } = require('../controllers/notificationController');

const call = async (queryString = {}) => {
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await getNotifications({ query: queryString, tenantId: 't1', user: { id: 'u1' } }, res);
  return res;
};

// A fake table of n notifications, newest first, with the db's text timestamp.
const table = (n) => Array.from({ length: n }, (_, i) => ({
  id: `00000000-0000-4000-8000-${String(n - i).padStart(12, '0')}`, title: `n${n - i}`, is_read: false,
  created_at: new Date(Date.UTC(2026, 0, 1) + (n - i) * 60_000), cursor_ts: `2026-01-01 00:${String(n - i).padStart(2, '0')}:00.123456`,
}));
const serve = (rows) => (sql, params) => {
  if (sql.includes('COUNT(*)')) return { rows: [{ count: String(rows.length) }] };
  const limit = params[params.length - 1];
  let start = 0;
  if (sql.includes('(created_at, id) <')) start = rows.findIndex((r) => r.cursor_ts === params[2] && r.id === params[3]) + 1;
  return { rows: rows.slice(start, start + limit) };
};

test('no parameters: same newest-50 answer as before, plus paging fields', async () => {
  const rows = table(60); handler = serve(rows); calls.length = 0;
  const res = await call();
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.notifications.length, 50);
  assert.equal(res.body.unreadCount, 60);
  assert.equal(res.body.has_more, true);
  assert.ok(res.body.next_cursor);
  assert.equal('cursor_ts' in res.body.notifications[0], false, 'internal cursor column is not leaked');
  assert.deepEqual(calls[0].params, ['t1', 'u1', 51]);
  assert.match(calls[0].sql, /ORDER BY created_at DESC, id DESC/);
});

test('every notification from a long absence can be fetched by following the cursor', async () => {
  const rows = table(130); handler = serve(rows);
  const seen = []; let cursor; let pages = 0;
  do {
    const res = await call({ limit: '50', ...(cursor ? { cursor } : {}) });
    assert.equal(res.statusCode, 200);
    seen.push(...res.body.notifications.map((n) => n.id));
    cursor = res.body.next_cursor; pages += 1;
  } while (cursor && pages < 10);
  assert.equal(pages, 3);
  assert.equal(seen.length, 130);
  assert.equal(new Set(seen).size, 130, 'no row twice, none skipped');
  assert.deepEqual(seen, rows.map((r) => r.id), 'newest first, complete');
});

test('the last page says there is nothing more', async () => {
  handler = serve(table(3));
  const res = await call();
  assert.equal(res.body.has_more, false);
  assert.equal(res.body.next_cursor, null);
});

test('limit is bounded and a malformed cursor is rejected before touching the database', async () => {
  handler = serve(table(5)); calls.length = 0;
  await call({ limit: '100000' });
  assert.equal(calls[0].params[calls[0].params.length - 1], 201, 'max page size is 200 (+1 to detect more)');
  calls.length = 0;
  const bad = await call({ cursor: "x'; DROP TABLE notifications;--" });
  assert.equal(bad.statusCode, 422);
  assert.equal(calls.length, 0);
});

test('push delivery code never deletes or hides notification rows', () => {
  const source = fs.readFileSync(path.join(__dirname, '../services/pushNotifications.js'), 'utf8');
  assert.equal(/DELETE\s+FROM\s+notifications/i.test(source), false);
  // Every statement that writes to `notifications` only touches the push bookkeeping columns.
  const writes = source.match(/UPDATE notifications[^`]*?SET[^`]*?(?=WHERE)/gis) || [];
  assert.ok(writes.length > 0);
  for (const write of writes) assert.match(write, /pushed_at|push_claimed_at/i);
  for (const write of writes) assert.equal(/\b(title|message|is_read|created_at)\s*=/i.test(write.replace(/created_at\s*[<>]/g, '')), false, write);
});

test('no job or service removes notification rows on a timer', () => {
  const roots = ['services', 'jobs', 'controllers', 'routes', 'utils', 'scripts', 'server.js'];
  const offenders = [];
  const walk = (p) => {
    const full = path.join(__dirname, '..', p);
    if (!fs.existsSync(full)) return;
    if (fs.statSync(full).isDirectory()) { fs.readdirSync(full).forEach((f) => walk(path.join(p, f))); return; }
    if (full.endsWith('.js') && /DELETE\s+FROM\s+notifications|TRUNCATE\s+notifications/i.test(fs.readFileSync(full, 'utf8'))) offenders.push(p);
  };
  roots.forEach(walk);
  assert.deepEqual(offenders, []);
});
