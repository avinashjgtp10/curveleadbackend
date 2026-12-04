const test = require('node:test');
const assert = require('node:assert');
const { isNotificationEnabled, NOTIFICATION_GROUPS } = require('../utils/notificationTypes');

test('followup_scheduled belongs to the follow-up group and obeys its switch', () => {
  const group = NOTIFICATION_GROUPS.find((g) => g.key === 'followups');
  assert.ok(group.types.includes('followup_scheduled'));
  assert.strictEqual(isNotificationEnabled({}, 'followup_scheduled'), true);
  assert.strictEqual(isNotificationEnabled({ notification_prefs: { followups: false } }, 'followup_scheduled'), false);
});

test('leadController no longer saves a misleading "Follow-up Reminder" when a follow-up is booked', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../controllers/leadController.js'), 'utf8');
  assert.ok(!src.includes("'Follow-up Reminder'"));
  assert.ok(src.includes('notifyFollowupScheduled'));
});
