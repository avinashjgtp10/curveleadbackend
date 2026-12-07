const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RANGE_DAYS = 366;

// Calendar date (YYYY-MM-DD) of an instant in an IANA timezone; falls back to Asia/Kolkata.
const localDate = (instant = new Date(), tz = 'Asia/Kolkata') => {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(instant); }
  catch { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(instant); }
};

const dayIndex = iso => new Date(`${iso}T00:00:00Z`).getUTCDay();

// Returns the number of days in the range, or throws an Error with .status = 400.
const rangeDays = (from, to) => {
  const bad = msg => Object.assign(new Error(msg), { status: 400 });
  if (!DATE_RE.test(from || '') || !DATE_RE.test(to || '')) throw bad('from and to must be YYYY-MM-DD.');
  const days = (Date.parse(to) - Date.parse(from)) / 86400000;
  if (!(days >= 0)) throw bad('from must not be after to.');
  if (days > MAX_RANGE_DAYS) throw bad(`Date range is limited to ${MAX_RANGE_DAYS} days.`);
  return days + 1;
};

// staff: [{ id, name, weekly_off_day }], records: [{ user_id, work_date: 'YYYY-MM-DD', check_in, check_out }]
// One row per active staff member per date up to `today` (so staff with no check-in still appear),
// plus any later date that has a check-in or is their weekly off. Newest first.
const buildSheet = (staff, records, from, to, today = '9999-12-31') => {
  const count = rangeDays(from, to);
  const byKey = new Map(records.map(r => [`${r.user_id}|${r.work_date}`, r]));
  const rows = [];
  for (let i = 0; i < count; i++) {
    const date = new Date(Date.parse(from) + i * 86400000).toISOString().slice(0, 10);
    const dow = dayIndex(date);
    for (const s of staff) {
      const r = byKey.get(`${s.id}|${date}`);
      const isOff = s.weekly_off_day === dow;
      if (!r && !isOff && date > today) continue;
      const mins = r?.check_in && r?.check_out ? Math.max(0, Math.round((new Date(r.check_out) - new Date(r.check_in)) / 60000)) : null;
      rows.push({
        id: `${s.id}-${date}`, staff_id: s.id, staff_name: s.name, date,
        check_in: r?.check_in ?? null, check_out: r?.check_out ?? null,
        total_minutes: mins, is_weekly_off: isOff && !r?.check_in,
      });
    }
  }
  return rows.sort((a, b) => b.date.localeCompare(a.date) || a.staff_name.localeCompare(b.staff_name));
};

const cell = v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const toCsv = (rows, tz = 'Asia/Kolkata') => {
  const clock = v => (v ? new Date(v).toLocaleTimeString('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit' }) : '');
  const hours = m => (m == null ? '' : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`);
  const lines = [['Staff', 'Date', 'Day', 'Check-in', 'Check-out', 'Total Working Hours', 'Weekly Off']];
  for (const r of rows) lines.push([r.staff_name, r.date, DAYS[dayIndex(r.date)], clock(r.check_in), clock(r.check_out), hours(r.total_minutes), r.is_weekly_off ? 'Yes' : '']);
  return lines.map(l => l.map(cell).join(',')).join('\n');
};

module.exports = { DAYS, localDate, rangeDays, buildSheet, toCsv };
