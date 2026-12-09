const path = require('path');
const { query } = require('../config/db');
const { stageFlagError, checkStageUpdate, stageNameError, duplicateStageName, checkStageEdit, checkStageDelete } = require('../utils/stageRules');
const { uploadToS3 } = require('../config/s3');
const { localeFromSettings, validTimezone, validCurrency } = require('../utils/workspaceLocale');

// Money already recorded in the workspace currency. Changing the currency never converts
// it, so the owner confirms once they know old amounts keep their numbers.
const hasMoneyData = async (tenantId) => (await query(
  `SELECT EXISTS (SELECT 1 FROM leads WHERE tenant_id = $1 AND COALESCE(deal_value, 0) <> 0)
       OR EXISTS (SELECT 1 FROM quotations WHERE tenant_id = $1)
       OR EXISTS (SELECT 1 FROM campaigns WHERE tenant_id = $1 AND (COALESCE(budget, 0) <> 0 OR COALESCE(actual_spend, 0) <> 0)) AS has`,
  [tenantId])).rows[0]?.has;

// Surfaces a few settings-JSONB fields at the top level for frontend convenience.
const withExtras = (row) => ({
  ...row,
  settings: Object.fromEntries(Object.entries(row?.settings || {}).filter(([key])=> !/token|secret|api_key|password/i.test(key))),
  dedupe_mode: row?.settings?.dedupe_mode || 'phone',
  bank_details: row?.settings?.bank_details || {},
  daily_report_enabled: !!row?.settings?.daily_report_enabled,
  daily_report_time: row?.settings?.daily_report_time || '08:00',
  email_reply_to: row?.settings?.email_reply_to || '',
  call_script: row?.settings?.call_script || '',
  automation_business_hours_enabled: !!row?.settings?.automation_business_hours_enabled,
  automation_business_hours_start: row?.settings?.automation_business_hours_start || '09:00',
  automation_business_hours_end: row?.settings?.automation_business_hours_end || '20:00',
  calling_hours_start: row?.settings?.calling_hours_start || '09:00',
  calling_hours_end: row?.settings?.calling_hours_end || '18:00',
  whatsapp_auto_opt_in: !!row?.settings?.whatsapp_auto_opt_in,
  automation_daily_cap_enabled: !!row?.settings?.automation_daily_cap_enabled,
  automation_daily_cap: row?.settings?.automation_daily_cap || 1,
  ...localeFromSettings(row?.settings),
});

// GET /api/settings
const getSettings = async (req, res) => {
  try {
    const result = await query(
      `SELECT id, name, email, phone, business_type, logo_url, address, city, state,
              gst_number, pan_number, website,
              settings,
              subscription_status, trial_ends_at, subscription_start, subscription_end
       FROM tenants WHERE id = $1`,
      [req.tenantId]
    );
    res.json({ settings: withExtras(result.rows[0]) });
  } catch (error) { res.status(500).json({ error: 'Failed.' }); }
};

// PUT /api/settings
const updateSettings = async (req, res) => {
  try {
    const { name, email, phone, business_type, logo_url, address, city, state,
            gst_number, pan_number, website, bank_details, daily_report_enabled, daily_report_time, email_reply_to,
            automation_business_hours_enabled, automation_business_hours_start, automation_business_hours_end,
            automation_daily_cap_enabled, automation_daily_cap } = req.body;
    const updates = [];
    const params = [req.tenantId];
    let i = 2;

    const fields = { name, email, phone, business_type, logo_url, address, city, state, gst_number, pan_number, website };
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) {
        updates.push(`${key} = $${i++}`);
        params.push(value);
      }
    }

    const hhmmPattern = /^([01]?\d|2[0-3]):[0-5]\d$/;
    if (daily_report_time !== undefined && !hhmmPattern.test(daily_report_time)) {
      return res.status(400).json({ error: 'daily_report_time must be in HH:MM 24-hour format.' });
    }
    if (automation_business_hours_start !== undefined && !hhmmPattern.test(automation_business_hours_start)) {
      return res.status(400).json({ error: 'automation_business_hours_start must be in HH:MM 24-hour format.' });
    }
    if (automation_business_hours_end !== undefined && !hhmmPattern.test(automation_business_hours_end)) {
      return res.status(400).json({ error: 'automation_business_hours_end must be in HH:MM 24-hour format.' });
    }

    // Store bank_details / report / email / automation preferences inside the settings JSONB column
    const settingsPatch = {};
    const { country, currency, timezone, confirm_currency_change } = req.body;
    if (country !== undefined) {
      if (!/^[A-Z]{2}$/.test(country || '')) return res.status(422).json({ error: 'Pick a country.' });
      settingsPatch.country = country;
    }
    if (timezone !== undefined) {
      if (!validTimezone(timezone)) return res.status(422).json({ error: 'Pick a valid timezone.' });
      settingsPatch.timezone = timezone;
    }
    if (currency !== undefined) {
      if (!validCurrency(currency)) return res.status(422).json({ error: 'Pick a valid currency.' });
      const current = (await query('SELECT settings FROM tenants WHERE id = $1', [req.tenantId])).rows[0]?.settings || {};
      const from = localeFromSettings(current).currency;
      if (currency !== from) {
        if (!confirm_currency_change && await hasMoneyData(req.tenantId)) {
          return res.status(409).json({ code: 'CURRENCY_CHANGE_CONFIRM', from, to: currency,
            error: `Amounts you've already recorded (deal values, quotations, budgets) stay as they are — they won't be converted from ${from} to ${currency}. Existing quotations keep ${from}; new amounts will be in ${currency}.` });
        }
        settingsPatch.currency = currency;
        settingsPatch.currency_history = [...(Array.isArray(current.currency_history) ? current.currency_history : []),
          { from, to: currency, at: new Date().toISOString(), by: req.user?.id || null }];
      }
    }
    if (req.body.dedupe_mode !== undefined) {
      if (!['phone','phone_or_email','off'].includes(req.body.dedupe_mode)) return res.status(422).json({ error: 'Invalid dedupe mode.' });
      settingsPatch.dedupe_mode = req.body.dedupe_mode;
    }
    if (req.body.whatsapp_auto_opt_in !== undefined) {
      if (typeof req.body.whatsapp_auto_opt_in !== 'boolean') return res.status(422).json({ error: 'whatsapp_auto_opt_in must be true or false.' });
      settingsPatch.whatsapp_auto_opt_in = req.body.whatsapp_auto_opt_in;
    }
    // Talking points shown to agents when they start a call (CurveLead Voice). Plain text, may be empty to clear.
    if (req.body.call_script !== undefined) {
      if (typeof req.body.call_script !== 'string' || req.body.call_script.length > 2000) {
        return res.status(422).json({ error: 'The call script must be text of up to 2000 characters.' });
      }
      settingsPatch.call_script = req.body.call_script.trim();
    }
    // Recommended calling hours, judged in the LEAD's local time (advisory: the call screen warns, it never blocks).
    for (const key of ['calling_hours_start', 'calling_hours_end']) {
      if (req.body[key] === undefined) continue;
      if (!hhmmPattern.test(req.body[key])) return res.status(422).json({ error: `${key} must be in HH:MM 24-hour format.` });
      settingsPatch[key] = req.body[key].padStart(5, '0');
    }
    if (req.body.calling_hours_start !== undefined || req.body.calling_hours_end !== undefined) {
      const cur = (await query('SELECT settings FROM tenants WHERE id = $1', [req.tenantId])).rows[0]?.settings || {};
      const start = settingsPatch.calling_hours_start || cur.calling_hours_start || '09:00';
      const end = settingsPatch.calling_hours_end || cur.calling_hours_end || '18:00';
      if (start >= end) return res.status(422).json({ error: 'Calling hours must start before they end.' });
    }
    if (bank_details !== undefined) settingsPatch.bank_details = bank_details;
    if (daily_report_enabled !== undefined) settingsPatch.daily_report_enabled = daily_report_enabled;
    if (daily_report_time !== undefined) settingsPatch.daily_report_time = daily_report_time;
    if (email_reply_to !== undefined) settingsPatch.email_reply_to = email_reply_to;
    if (automation_business_hours_enabled !== undefined) settingsPatch.automation_business_hours_enabled = automation_business_hours_enabled;
    if (automation_business_hours_start !== undefined) settingsPatch.automation_business_hours_start = automation_business_hours_start;
    if (automation_business_hours_end !== undefined) settingsPatch.automation_business_hours_end = automation_business_hours_end;
    if (automation_daily_cap_enabled !== undefined) settingsPatch.automation_daily_cap_enabled = automation_daily_cap_enabled;
    if (automation_daily_cap !== undefined) settingsPatch.automation_daily_cap = automation_daily_cap;
    if (Object.keys(settingsPatch).length) {
      updates.push(`settings = settings || $${i++}`);
      params.push(JSON.stringify(settingsPatch));
    }

    if (updates.length === 0) return res.status(400).json({ error: 'No fields to update.' });
    updates.push('updated_at = NOW()');

    const result = await query(
      `UPDATE tenants SET ${updates.join(', ')} WHERE id = $1 RETURNING *`,
      params
    );
    res.json({ settings: withExtras(result.rows[0]) });
  } catch (error) { console.error('Update settings error:', error); res.status(500).json({ error: 'Failed.' }); }
};

// GET /api/settings/stages - Pipeline stages
const getStages = async (req, res) => {
  try {
    const result = await query(
      'SELECT * FROM lead_stages WHERE tenant_id = $1 ORDER BY pos',
      [req.tenantId]
    );
    res.json({ stages: result.rows });
  } catch (error) { res.status(500).json({ error: 'Failed.' }); }
};

// POST /api/settings/stages
const createStage = async (req, res) => {
  try {
    const { name, color, is_won, is_lost, meta_event_name } = req.body;
    const nameError = stageNameError(name);
    if (nameError) return res.status(400).json({ error: nameError });
    if (await duplicateStageName({ tenantId: req.tenantId, name })) return res.status(409).json({ error: 'A stage with this name already exists.' });
    const existing = await query('SELECT count(*)::int AS n FROM lead_stages WHERE tenant_id = $1', [req.tenantId]);
    const flagError = stageFlagError({ isWon: !!is_won, isLost: !!is_lost, isFirst: existing.rows[0].n === 0 });
    if (flagError) return res.status(422).json({ error: flagError });

    const maxPos = await query(
      'SELECT GREATEST(COALESCE(MAX(pos), 0), COALESCE(MAX(position), 0)) + 1 as next_pos FROM lead_stages WHERE tenant_id = $1',
      [req.tenantId]
    );
    const nextPos = maxPos.rows[0].next_pos;

    const result = await query(
      `INSERT INTO lead_stages (tenant_id, name, pos, position, color, is_won, is_lost, is_active, meta_event_name)
       VALUES ($1, $2, $3, $3, $4, $5, $6, true, $7) RETURNING *`,
      [req.tenantId, name.trim(), nextPos, color || 'gray', is_won || false, is_lost || false, meta_event_name || null]
    );
    res.status(201).json({ stage: result.rows[0] });
  } catch (error) { console.error('createStage error:', error); res.status(500).json({ error: 'Failed to create stage.' }); }
};

// PUT /api/settings/stages/:id
const updateStage = async (req, res) => {
  try {
    const { name, color, is_active, is_won, is_lost, meta_event_name } = req.body;
    const flagError = await checkStageUpdate({ tenantId: req.tenantId, stageId: req.params.id, isWon: is_won, isLost: is_lost });
    if (flagError) return res.status(422).json({ error: flagError });
    // Phase 1 stage integrity: a rename, deactivation or delete must not orphan leads or history.
    const edit = await checkStageEdit({ tenantId: req.tenantId, stageId: req.params.id, patch: { name, is_active, is_won, is_lost } });
    if (edit.error) return res.status(edit.status || 422).json({ error: edit.error });
    const result = await query(
      `UPDATE lead_stages
       SET name = COALESCE($1, name), color = COALESCE($2, color),
           is_active = COALESCE($3, is_active), is_won = COALESCE($4, is_won),
           is_lost = COALESCE($5, is_lost), meta_event_name = COALESCE($6, meta_event_name)
       WHERE id = $7 AND tenant_id = $8 RETURNING *`,
      [name ?? null, color ?? null, is_active ?? null, is_won ?? null, is_lost ?? null, meta_event_name ?? null, req.params.id, req.tenantId]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Stage not found.' });
    res.json({ stage: result.rows[0], ...(edit.warnings && edit.warnings.length ? { warnings: edit.warnings } : {}) });
  } catch (error) { console.error('updateStage error:', error); res.status(500).json({ error: 'Failed.' }); }
};

// DELETE /api/settings/stages/:id
const deleteStage = async (req, res) => {
  try {
    const guard = await checkStageDelete({ tenantId: req.tenantId, stageId: req.params.id });
    if (guard.error) return res.status(guard.status || 409).json({ error: guard.error });
    const result = await query('DELETE FROM lead_stages WHERE id = $1 AND tenant_id = $2 RETURNING id',
      [req.params.id, req.tenantId]);
    if (result.rows.length === 0) return res.status(404).json({ error: 'Stage not found.' });
    res.json({ message: 'Deleted.' });
  } catch (error) { res.status(500).json({ error: 'Failed.' }); }
};

// POST /api/settings/logo — uploads the tenant's business logo and saves it in one step.
// Used to watermark AI-generated / uploaded WhatsApp template header images.
const uploadLogo = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });

    const ext = path.extname(req.file.originalname).toLowerCase() || '.png';
    const key = `business-logos/${req.tenantId}/${Date.now()}${ext}`;
    const url = await uploadToS3(req.file.buffer, key, req.file.mimetype);

    await query('UPDATE tenants SET logo_url = $1 WHERE id = $2', [url, req.tenantId]);
    res.json({ logo_url: url });
  } catch (error) {
    console.error('uploadLogo error:', error);
    res.status(500).json({ error: 'Failed to upload logo.' });
  }
};

module.exports = { getSettings, updateSettings, getStages, createStage, updateStage, deleteStage, uploadLogo };
