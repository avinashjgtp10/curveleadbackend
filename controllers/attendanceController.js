const { query } = require('../config/db');
const { DAYS, localDate, buildSheet, toCsv } = require('../utils/attendance');

const isAdmin = req => ['admin', 'super_admin'].includes(req.user.role);
const tzOf = req => req.user.tenant_settings?.timezone || 'Asia/Kolkata';
const fail = (res, e) => {
  if (e.status) return res.status(e.status).json({ error: e.message });
  console.error(e); return res.status(500).json({ error: 'Failed.' });
};

// Staff the caller may see: the whole workspace for admins, only themselves otherwise.
const scopedStaff = async (req, staffId) => {
  const params = [req.tenantId];
  let sql = 'SELECT id, name, weekly_off_day FROM users WHERE tenant_id = $1 AND is_active = true';
  if (!isAdmin(req)) { params.push(req.user.id); sql += ` AND id = $${params.length}`; }
  if (staffId) { params.push(staffId); sql += ` AND id = $${params.length}`; }
  return (await query(`${sql} ORDER BY name`, params)).rows;
};

const sheetFor = async (req) => {
  const { from, to, staff_id } = req.query;
  const staff = await scopedStaff(req, staff_id);
  if (staff_id && !staff.length) throw Object.assign(new Error('Staff member not found.'), { status: 404 });
  const records = staff.length
    ? (await query(
        `SELECT user_id, to_char(work_date, 'YYYY-MM-DD') AS work_date, check_in, check_out
         FROM attendance WHERE tenant_id = $1 AND work_date BETWEEN $2 AND $3 AND user_id = ANY($4::uuid[])`,
        [req.tenantId, from, to, staff.map(s => s.id)]
      )).rows
    : [];
  return buildSheet(staff, records, from, to, localDate(new Date(), tzOf(req)));
};

// GET /api/attendance?from&to&staff_id&page&limit
const list = async (req, res) => {
  try {
    const rows = await sheetFor(req);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 5));
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    res.json({ records: rows.slice((page - 1) * limit, page * limit), total: rows.length, page, limit });
  } catch (e) { fail(res, e); }
};

// GET /api/attendance/export
const exportCsv = async (req, res) => {
  try {
    const csv = toCsv(await sheetFor(req), tzOf(req));
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="attendance_${req.query.from}_to_${req.query.to}.csv"`);
    res.send(csv);
  } catch (e) { fail(res, e); }
};

// GET /api/attendance/weekly-off -> { settings: [{ staff_id, day }] }
const getWeeklyOff = async (req, res) => {
  try {
    const staff = await scopedStaff(req);
    res.json({ settings: staff.filter(s => s.weekly_off_day != null).map(s => ({ staff_id: s.id, day: DAYS[s.weekly_off_day] })) });
  } catch (e) { fail(res, e); }
};

// PUT /api/attendance/weekly-off  { day, staff_id? }  (admin; no staff_id = everyone)
const setWeeklyOff = async (req, res) => {
  try {
    const idx = DAYS.indexOf(req.body?.day);
    if (idx < 0) return res.status(400).json({ error: `day must be one of ${DAYS.join(', ')}.` });
    const params = [idx, req.tenantId];
    let sql = 'UPDATE users SET weekly_off_day = $1 WHERE tenant_id = $2 AND is_active = true';
    if (req.body.staff_id) { params.push(req.body.staff_id); sql += ' AND id = $3'; }
    const result = await query(sql, params);
    if (req.body.staff_id && !result.rowCount) return res.status(404).json({ error: 'Staff member not found.' });
    res.json({ success: true, updated: result.rowCount });
  } catch (e) { fail(res, e); }
};

// POST /api/attendance/check-in
const checkIn = async (req, res) => {
  try {
    const now = new Date();
    const date = localDate(now, tzOf(req));
    const result = await query(
      `INSERT INTO attendance (tenant_id, user_id, work_date, check_in) VALUES ($1,$2,$3,$4)
       ON CONFLICT (user_id, work_date) DO NOTHING RETURNING check_in`,
      [req.tenantId, req.user.id, date, now]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'Already checked in today.' });
    res.status(201).json({ success: true, date, check_in: result.rows[0].check_in });
  } catch (e) { fail(res, e); }
};

// POST /api/attendance/check-out
const checkOut = async (req, res) => {
  try {
    const now = new Date();
    const date = localDate(now, tzOf(req));
    const result = await query(
      `UPDATE attendance SET check_out = $1 WHERE user_id = $2 AND work_date = $3 AND check_out IS NULL RETURNING check_out`,
      [now, req.user.id, date]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'You have not checked in today, or already checked out.' });
    res.json({ success: true, date, check_out: result.rows[0].check_out });
  } catch (e) { fail(res, e); }
};

module.exports = { list, exportCsv, getWeeklyOff, setWeeklyOff, checkIn, checkOut };
