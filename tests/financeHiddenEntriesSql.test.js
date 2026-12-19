// Removing wrongly recorded entries from the payment list, against REAL PostgreSQL in a throwaway schema of a
// curvelead_test_* database. Skipped unless PHASE1_TEST_DATABASE_URL is set (scripts/runPhase1SqlTests.js sets it).
// Proves: only an entry that nets to zero can be removed; a real payment cannot; totals never change; nothing is deleted;
// every removal and restore is written to the append-only audit log.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const url = process.env.PHASE1_TEST_DATABASE_URL;
const skip = !url && 'set PHASE1_TEST_DATABASE_URL (a throwaway curvelead_test_* database) to run';
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

test('hiding reversed payments: balances untouched, nothing deleted, audited', { skip }, async (t) => {
  if (!/\/curvelead_test_[a-z0-9_]+(\?.*)?$/.test(url)) throw new Error('PHASE1_TEST_DATABASE_URL must point at a database named curvelead_test_*');
  const { Client } = require('pg');
  const ledger = require('../services/finance/ledger');
  const schema = 'p1h_' + Date.now();
  const admin = new Client({ connectionString: url }); await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const c = new Client({ connectionString: url }); await c.connect();
  await c.query(`SET search_path TO ${schema}; SET timezone='UTC'`);
  const T = '11111111-1111-1111-1111-111111111111', U = '33333333-3333-3333-3333-333333333333';
  let n = 0; const key = () => `hidden-test-key-${++n}-${Date.now()}`;
  try {
    await c.query(`CREATE TABLE tenants(id uuid PRIMARY KEY);
      CREATE TABLE leads(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, merged_into_id uuid, merged_at timestamptz, created_at timestamptz DEFAULT now());`);
    await c.query('INSERT INTO tenants(id) VALUES ($1)', [T]);
    await c.query(read('models/migration_phase1_lead_payments.sql'));
    await c.query(read('models/migration_finance_hidden_entries.sql'));
    await c.query(read('models/migration_finance_hidden_entries.sql')); // rerunnable
    const lead = async () => (await c.query('INSERT INTO leads(tenant_id) VALUES($1) RETURNING id', [T])).rows[0].id;
    const pay = (leadId, amount, o = {}) => ledger.recordPayment({ tenantId: T, leadId, userId: U, amount, currency: 'INR', paidOn: '2026-12-18', idempotencyKey: key(), confirmDuplicate: true, client: c, ...o }).then((r) => r.payment);
    const net = async (leadId) => Number((await c.query('SELECT net FROM v_lead_net_collected WHERE lead_id = $1', [leadId])).rows[0]?.net || 0);
    const rows = async (leadId) => (await c.query('SELECT * FROM lead_payments WHERE lead_id = $1 ORDER BY created_at, id', [leadId])).rows;
    const audit = async (leadId) => (await c.query('SELECT action, reason, actor FROM financial_audit_log WHERE lead_id = $1 AND action IN (\'removed_from_list\',\'restored_to_list\') ORDER BY created_at', [leadId])).rows;

    await t.test('the reported case: three mistaken payments, each reversed, plus one real payment', async () => {
      const L = await lead();
      const wrong1 = await pay(L, 40286.76, { reference: 'a' });
      const corr = await ledger.correct({ tenantId: T, paymentId: wrong1.id, userId: U, amount: 10071.69, reason: 'edit', idempotencyKey: key(), client: c });
      await ledger.reverse({ tenantId: T, paymentId: corr.payment.id, userId: U, reason: 'edit', idempotencyKey: key(), client: c });
      const wrong3 = await pay(L, 700, { reference: 'b' });
      await ledger.reverse({ tenantId: T, paymentId: wrong3.id, userId: U, reason: 'Payment was recorded by mistake.', idempotencyKey: key(), client: c });
      const real = await pay(L, 2500, { reference: 'c' });
      assert.equal(await net(L), 2500);
      const before = await rows(L);
      assert.equal(before.length, 7);

      const list = before.map((p) => ({ ...p, amount: Number(p.amount) }));
      const removable = list.filter((p) => p.kind !== 'reversal' && ledger.removalGroup(list, p.id)).map((p) => Number(p.amount)).sort((a, b) => a - b);
      assert.deepEqual(removable, [700, 10071.69, 40286.76], 'exactly the three reversed payments are removable; the real one is not');
      assert.equal(ledger.removalGroup(list, real.id), null);

      // The real payment cannot be removed, by the service or directly in the database.
      await assert.rejects(() => ledger.hideEntry({ tenantId: T, paymentId: real.id, userId: U, reason: 'trying to hide real money', client: c }), (e) => e.code === 'not_removable');
      await assert.rejects(() => c.query(`INSERT INTO lead_payment_hidden (tenant_id, lead_id, payment_id, group_id, reason) VALUES ($1,$2,$3,gen_random_uuid(),'x')`, [T, L, real.id]), /NOT_REMOVABLE/);

      for (const p of [wrong1, corr.payment, wrong3]) {
        const r = await ledger.hideEntry({ tenantId: T, paymentId: p.id, userId: U, reason: 'recorded in error, already reversed', client: c });
        assert.equal(r.net_effect, 0); assert.equal(r.hidden.length, 2, 'the payment and its reversal go together');
      }
      assert.equal(await net(L), 2500, 'the balance did not move');
      const after = await rows(L);
      assert.deepEqual(after.map((r) => [r.id, r.amount, r.status]), before.map((r) => [r.id, r.amount, r.status]), 'no payment row changed, none deleted');
      const hidden = (await c.query('SELECT payment_id FROM lead_payment_hidden WHERE lead_id = $1 AND restored_at IS NULL', [L])).rows.length;
      assert.equal(hidden, 6);
      const a = await audit(L);
      assert.equal(a.length, 3); assert.ok(a.every((x) => x.action === 'removed_from_list' && x.reason === 'recorded in error, already reversed' && x.actor === U));
    });

    await t.test('hiding twice is harmless; a reversal id works like its payment; a reason is required', async () => {
      const L = await lead();
      const p = await pay(L, 900);
      const rev = await ledger.reverse({ tenantId: T, paymentId: p.id, userId: U, reason: 'wrong customer', idempotencyKey: key(), client: c });
      await assert.rejects(() => ledger.hideEntry({ tenantId: T, paymentId: p.id, userId: U, reason: '', client: c }), (e) => e.code === 'reason_required');
      const first = await ledger.hideEntry({ tenantId: T, paymentId: rev.entry.id, userId: U, reason: 'wrong customer', client: c });
      assert.equal(first.hidden.length, 2);
      const again = await ledger.hideEntry({ tenantId: T, paymentId: p.id, userId: U, reason: 'wrong customer', client: c });
      assert.equal(again.already, true);
      assert.equal((await audit(L)).length, 1, 'the no-op was not logged as a second removal');
    });

    await t.test('a partly refunded or only partly reversed payment is never removable; cancelled and failed entries are', async () => {
      const L = await lead();
      const refunded = await pay(L, 1000);
      await ledger.refund({ tenantId: T, paymentId: refunded.id, userId: U, amount: 400, reason: 'goodwill', idempotencyKey: key(), client: c });
      await assert.rejects(() => ledger.hideEntry({ tenantId: T, paymentId: refunded.id, userId: U, reason: 'try', client: c }), (e) => e.code === 'not_removable');
      const pending = await pay(L, 300, { status: 'pending', paidOn: null, paidOnBasis: 'unknown', reference: 'pend' });
      await ledger.cancel({ tenantId: T, paymentId: pending.id, userId: U, client: c });
      const r = await ledger.hideEntry({ tenantId: T, paymentId: pending.id, userId: U, reason: 'cancelled, never counted', client: c });
      assert.equal(r.hidden.length, 1);
      assert.equal(await net(L), 600, 'refund still counted, cancelled entry never did');
    });

    await t.test('restore brings the entries back, is audited, and removal records are never deleted', async () => {
      const L = await lead();
      const p = await pay(L, 450);
      await ledger.reverse({ tenantId: T, paymentId: p.id, userId: U, reason: 'mistake', idempotencyKey: key(), client: c });
      await ledger.hideEntry({ tenantId: T, paymentId: p.id, userId: U, reason: 'mistake', client: c });
      const back = await ledger.restoreEntry({ tenantId: T, paymentId: p.id, userId: U, reason: 'needed for the auditor', client: c });
      assert.equal(back.restored.length, 2);
      assert.equal((await c.query('SELECT 1 FROM lead_payment_hidden WHERE lead_id = $1 AND restored_at IS NULL', [L])).rows.length, 0);
      await assert.rejects(() => ledger.restoreEntry({ tenantId: T, paymentId: p.id, userId: U, reason: 'again', client: c }), (e) => e.code === 'not_hidden');
      await ledger.hideEntry({ tenantId: T, paymentId: p.id, userId: U, reason: 'hide again', client: c }); // can be hidden again after a restore
      assert.deepEqual((await audit(L)).map((x) => x.action), ['removed_from_list', 'restored_to_list', 'removed_from_list']);
      await assert.rejects(() => c.query('DELETE FROM lead_payment_hidden WHERE lead_id = $1', [L]), /never deleted/);
      await assert.rejects(() => c.query('DELETE FROM lead_payments WHERE lead_id = $1', [L]), /never deleted/);
    });

    await t.test('delete = reverse + remove in one step: the amount comes off, nothing is erased, refunded payments are refused', async () => {
      const L = await lead();
      const keep = await pay(L, 6000, { reference: 'keep' });
      const wrong = await pay(L, 600, { reference: 'wrong' });
      assert.equal(await net(L), 6600);
      const r = await ledger.voidEntry({ tenantId: T, paymentId: wrong.id, userId: U, reason: 'entered twice', idempotencyKey: key(), client: c });
      assert.equal(r.deleted, true); assert.equal(r.hidden.length, 2);
      assert.equal(await net(L), 6000, 'only the deleted payment came off; the real one is untouched');
      const all = await rows(L);
      assert.equal(all.length, 3, 'payment, its reversal and the kept payment: nothing erased');
      assert.equal(all.find((x) => x.id === keep.id).status, 'completed');
      const a = await audit(L); assert.equal(a.length, 1); assert.equal(a[0].reason, 'entered twice');
      assert.ok((await c.query(`SELECT 1 FROM financial_audit_log WHERE lead_id = $1 AND action = 'created' AND reason LIKE 'Deleted: entered twice'`, [L])).rows.length === 1, 'the reversal carries the reason');
      // a second delete of the same payment is a harmless no-op, and refunded payments are refused with nothing changed
      const again = await ledger.voidEntry({ tenantId: T, paymentId: wrong.id, userId: U, reason: 'entered twice', idempotencyKey: key(), client: c });
      assert.equal(again.already, true); assert.equal(await net(L), 6000);
      await ledger.refund({ tenantId: T, paymentId: keep.id, userId: U, amount: 100, reason: 'goodwill', idempotencyKey: key(), client: c });
      await assert.rejects(() => ledger.voidEntry({ tenantId: T, paymentId: keep.id, userId: U, reason: 'try', idempotencyKey: key(), client: c }), (e) => e.code === 'not_removable');
      assert.equal(await net(L), 5900); assert.equal((await rows(L)).length, 4);
      const pending = await pay(L, 50, { status: 'pending', paidOn: null, paidOnBasis: 'unknown', reference: 'pp' });
      await assert.rejects(() => ledger.voidEntry({ tenantId: T, paymentId: pending.id, userId: U, reason: 'try', idempotencyKey: key(), client: c }), (e) => e.code === 'payment_not_completed');
    });
  } finally {
    await c.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => {});
    await admin.end();
  }
});
