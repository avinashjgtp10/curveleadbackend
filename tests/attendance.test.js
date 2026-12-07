const test = require('node:test');
const assert = require('node:assert/strict');
const { localDate, buildSheet, rangeDays, toCsv } = require('../utils/attendance');

const staff = [{ id: 'a', name: 'Neha', weekly_off_day: null }, { id: 'b', name: 'Rahul', weekly_off_day: 2 }];
const records = [{ user_id: 'a', work_date: '2026-12-01', check_in: '2026-12-01T03:30:00Z', check_out: '2026-12-01T12:30:00Z' }];

test('sheet has check-ins with total minutes and weekly-off rows', () => {
  const rows = buildSheet(staff, records, '2026-12-01', '2026-12-01', '2026-12-01'); // 01 Dec 2026 is a Tuesday
  assert.equal(rows.length, 2);
  assert.equal(rows.find(r => r.staff_name === 'Neha').total_minutes, 540);
  assert.equal(rows.find(r => r.staff_name === 'Rahul').is_weekly_off, true);
});

test('staff with no check-in still appear for past/today dates, not future ones', () => {
  const rows = buildSheet([staff[0]], [], '2026-12-01', '2026-12-03', '2026-12-02');
  assert.deepEqual(rows.map(r => r.date), ['2026-12-02', '2026-12-01']);
  assert.equal(rows[0].check_in, null);
  assert.equal(rows[0].is_weekly_off, false);
});

test('checking in on the weekly off day is not shown as off', () => {
  const rows = buildSheet([staff[1]], [{ user_id: 'b', work_date: '2026-12-01', check_in: '2026-12-01T04:00:00Z', check_out: null }], '2026-12-01', '2026-12-01');
  assert.equal(rows[0].is_weekly_off, false);
  assert.equal(rows[0].total_minutes, null);
});

test('localDate respects timezone and falls back on a bad one', () => {
  const t = new Date('2026-12-01T20:00:00Z');
  assert.equal(localDate(t, 'Asia/Kolkata'), '2026-12-02');
  assert.equal(localDate(t, 'UTC'), '2026-12-01');
  assert.equal(localDate(t, 'Nope/Zone'), '2026-12-02');
});

test('rangeDays validates input', () => {
  assert.throws(() => rangeDays('x', '2026-12-01'), { status: 400 });
  assert.throws(() => rangeDays('2026-12-05', '2026-12-01'), { status: 400 });
  assert.throws(() => rangeDays('2024-01-01', '2026-12-01'), { status: 400 });
  assert.equal(rangeDays('2026-12-01', '2026-12-07'), 7);
});

test('csv has header and escapes commas', () => {
  const csv = toCsv([{ staff_name: 'A, B', date: '2026-12-01', check_in: null, check_out: null, total_minutes: null, is_weekly_off: true }]);
  assert.match(csv, /^Staff,Date,Day,Check-in/);
  assert.match(csv, /"A, B",2026-12-01,Tuesday,,,,Yes/);
});
