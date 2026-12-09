const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

// Bulk-assigning leads to a staff member must notify that person (once), but not when they assign to themselves.
function controllerWith(previousRows) {
  const notifications = [];
  const module = { exports: {} };
  const deps = {
    '../config/db': { query: async (sql) => (/SELECT id,stage,name,assigned_to/.test(sql) ? { rows: previousRows } : { rows: [], rowCount: previousRows.length }) },
    './notificationController': { createNotification: async (...args) => { notifications.push(args); }, notifyNewLeadToAdmins: async () => {} },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'controllers/leadController.js'), 'utf8'), { module, exports: module.exports, console, Buffer, Date, Set, Map, JSON, process, require: key => deps[key] || {} });
  return { controller: module.exports, notifications };
}
const response = () => ({ code: 200, status(c) { this.code = c; return this; }, json(data) { this.data = data; return this; } });
const request = (body) => ({ tenantId: 't1', user: { id: 'admin-1', role: 'admin' }, body });

test('one lead moved to staff: that staff member gets a "Lead assigned to you" notification for the lead', async () => {
  const { controller, notifications } = controllerWith([{ id: 'l1', name: 'Asha', assigned_to: null }]);
  await controller.bulkUpdate(request({ ids: ['l1'], assigned_to: 'staff-1' }), response());
  assert.equal(notifications.length, 1);
  assert.deepEqual(notifications[0].slice(0, 2), ['t1', 'staff-1']);
  assert.equal(notifications[0][2], 'Lead assigned to you');
  assert.equal(notifications[0][4], 'assignment');
  assert.equal(notifications[0][6], 'l1');
});

test('several leads moved: one summary notification, not one per lead', async () => {
  const rows = ['A', 'B', 'C', 'D', 'E'].map((name, i) => ({ id: `l${i}`, name, assigned_to: 'staff-9' }));
  const { controller, notifications } = controllerWith(rows);
  await controller.bulkUpdate(request({ ids: rows.map(r => r.id), assigned_to: 'staff-1' }), response());
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0][2], '5 leads assigned to you');
  assert.match(notifications[0][3], /A, B, C and 2 more/);
});

test('leads already owned by that person, or assigned to yourself, notify nobody', async () => {
  const same = controllerWith([{ id: 'l1', name: 'Asha', assigned_to: 'staff-1' }]);
  await same.controller.bulkUpdate(request({ ids: ['l1'], assigned_to: 'staff-1' }), response());
  assert.equal(same.notifications.length, 0);
  const self = controllerWith([{ id: 'l1', name: 'Asha', assigned_to: null }]);
  await self.controller.bulkUpdate(request({ ids: ['l1'], assigned_to: 'admin-1' }), response());
  assert.equal(self.notifications.length, 0);
});
