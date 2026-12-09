const { buildLeadSearch } = require('../utils/leadSearch');
const { duplicateGroups } = require('../services/duplicates');
const { getWorkspaceLocale, formatWhen } = require('../utils/workspaceLocale');
const { applyMerge } = require('../services/leadMerge');
const { ingestLead, findLeadByPhone } = require('../services/leadIngestion');
const { normalizePhone, normalizeSource, normalizeLead, statusChangeTitle } = require('../utils/dataQuality');
const { query, transaction } = require('../config/db');
const { cleanLeadInput } = require('../utils/leadFieldInput');
const { withLeadTimezone, followupLead, cleanPlaceInput, formatForLead } = require('../utils/leadTimezone');

// A lead with recorded payments is never hard-deleted (the ledger keeps its rows forever): the database refuses it,
// and we turn that refusal into a message that says what to do instead.
const HAS_PAYMENTS_MESSAGE = 'This lead has recorded payments or booking history and cannot be deleted. Mark it as Lost to archive it instead.';
// booking_adjustments is also ON DELETE RESTRICT (audit trail of booked-value changes), so it blocks delete the same way.
const hasPaymentsError = (e) => !!e && (e.code === '23001' || e.code === '23503') && /lead_payments|booking_adjustments/.test(`${e.constraint || ''} ${e.table || ''} ${e.message || ''}`);
const { computeFollowupHealth, MISSED_AFTER_HOURS, CRITICAL_AFTER_HOURS } = require('../utils/followupHealth');
const { computeLeadSla, TARGET_RESPONSE_MINUTES, ESCALATION_AFTER_MINUTES, MISSED_AFTER_MINUTES } = require('../utils/leadSla');
const { recordFirstResponse } = require('../utils/leadResponse');
const { nextLeadNumber, reserveLeadNumbers } = require('../utils/leadNumber');
const { tombstoneMetaLead } = require('../utils/deletedLeads');
const { createNotification, notifyNewLeadToAdmins } = require('./notificationController');
const { checkNewLeadTriggers, checkStageChangeTriggers, checkLeadStatusTriggers } = require('../utils/automationTriggers');
const { recordOptIn } = require('../services/whatsappConsent');
const { checkPhoneCell } = require('../utils/importPhone');
const { sendWelcomeMessage } = require('../utils/whatsappAutoResponder');
const { applyAssignmentRules } = require('../utils/leadAssignment');
const { notifyNewLead } = require('../utils/leadNotifyEmail');

// GET /api/leads - with filters
const SORT_COLUMNS = {
  name: 'l.name',
  date: 'l.created_at',
  lead_id: 'l.lead_number',
  phone: 'l.phone',
  source: 'l.source',
  score: 'l.intent_score',
  stage: 'ls.pos',
  status: 'l.lead_status',
  assigned_to: 'u.name',
};

const getLeads = async (req, res) => {
  try {
    const { stage, lead_status, source, score, followup_health, sla_status, assigned_to, search, date_field, date_from, date_to, sort, dir, hide_stages, has_attachment, stalled } = req.query;
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit) || 20));
    const offset = (page - 1) * limit;

    let whereClause = 'WHERE l.tenant_id = $1 AND l.merged_into_id IS NULL';
    const params = [req.tenantId];
    let i = 2;

    // Staff can only see their own assigned leads
    if (req.user.role === 'staff') {
      whereClause += ` AND l.assigned_to = $${i++}`;
      params.push(req.user.id);
    }

    if(req.query.metric) {
      if(!['created','won'].includes(req.query.metric)) return res.status(422).json({error:'Invalid metric filter.'});
      const scope=await require('../services/metrics').metricScope(req);
      const from=`$${i++}`,to=`$${i++}`;params.push(scope.from,scope.to);
      whereClause+=` AND ${req.query.metric==='won'?require('../services/metrics').wonPredicate(from,to):`l.created_at>=${from} AND l.created_at<${to}`}`;
    }
    if(req.query.activity) {
      const activity=require('../services/dashboardActivity');const b=await activity.boundaries(req.tenantId);
      const from=`$${i++}`,month=`$${i++}`,week=`$${i++}`;params.push(b.today,b.month,b.week);
      const predicate=activity.predicates(from,month,week)[req.query.activity];
      if(!predicate)return res.status(422).json({error:'Invalid activity filter.'});
      // Keep all three bound parameters referenced even for predicates with no date restriction.
      whereClause+=` AND (${predicate}) AND ${from}::timestamptz IS NOT NULL AND ${month}::timestamptz IS NOT NULL AND ${week}::timestamptz IS NOT NULL`;
    }
    if (hide_stages) {
      const stagesToHide = hide_stages.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
      if (stagesToHide.length) {
        whereClause += ` AND NOT (LOWER(l.stage) = ANY($${i++}::text[]))`;
        params.push(stagesToHide);
      }
    }
    if (stage) { whereClause += ` AND LOWER(l.stage) = LOWER($${i++})`; params.push(stage); }
    if (lead_status) { whereClause += ` AND LOWER(l.lead_status) = LOWER($${i++})`; params.push(lead_status); }
    if (has_attachment === 'yes') { whereClause += ` AND EXISTS (SELECT 1 FROM lead_attachments la WHERE la.lead_id = l.id)`; }
    else if (has_attachment === 'no') { whereClause += ` AND NOT EXISTS (SELECT 1 FROM lead_attachments la WHERE la.lead_id = l.id)`; }
    if (source) { whereClause += ` AND l.source = $${i++}`; params.push(source); }
    if (score) { whereClause += ` AND l.lead_score = $${i++}`; params.push(score); }
    // Follow-up Health — deterministic bucket computed from the lead's pending lead_followups row (pf.next_followup_at)
    if (followup_health === 'good') { whereClause += ` AND (pf.next_followup_at IS NULL OR pf.next_followup_at >= NOW())`; }
    else if (followup_health === 'delayed') { whereClause += ` AND pf.next_followup_at < NOW() AND pf.next_followup_at >= NOW() - INTERVAL '${MISSED_AFTER_HOURS} hours'`; }
    else if (followup_health === 'missed') { whereClause += ` AND pf.next_followup_at < NOW() - INTERVAL '${MISSED_AFTER_HOURS} hours' AND pf.next_followup_at >= NOW() - INTERVAL '${CRITICAL_AFTER_HOURS} hours'`; }
    else if (followup_health === 'critical') { whereClause += ` AND pf.next_followup_at < NOW() - INTERVAL '${CRITICAL_AFTER_HOURS} hours'`; }
    // Response SLA — deterministic bucket computed from created_at vs first_response_at
    if (sla_status === 'uncontacted') { whereClause += ` AND l.first_response_at IS NULL`; }
    else if (sla_status === 'new') { whereClause += ` AND l.first_response_at IS NULL AND l.created_at > NOW() - INTERVAL '${TARGET_RESPONSE_MINUTES} minutes'`; }
    else if (sla_status === 'sla_risk') { whereClause += ` AND l.first_response_at IS NULL AND l.created_at <= NOW() - INTERVAL '${TARGET_RESPONSE_MINUTES} minutes' AND l.created_at > NOW() - INTERVAL '${ESCALATION_AFTER_MINUTES} minutes'`; }
    else if (sla_status === 'sla_breached') { whereClause += ` AND l.first_response_at IS NULL AND l.created_at <= NOW() - INTERVAL '${ESCALATION_AFTER_MINUTES} minutes' AND l.created_at > NOW() - INTERVAL '${MISSED_AFTER_MINUTES} minutes'`; }
    else if (sla_status === 'missed_lead') { whereClause += ` AND l.first_response_at IS NULL AND l.created_at <= NOW() - INTERVAL '${MISSED_AFTER_MINUTES} minutes'`; }
    else if (sla_status === 'responded_5min') { whereClause += ` AND l.first_response_at IS NOT NULL AND l.response_time_seconds <= ${TARGET_RESPONSE_MINUTES * 60}`; }
    // Stalled — live snapshot (not period-filtered): still open, no follow-up due soon (or one
    // overdue past the critical threshold), and untouched (l.updated_at) for the same window.
    if (stalled === 'true') {
      whereClause += ` AND COALESCE(ls.is_won, false) = false AND COALESCE(ls.is_lost, false) = false
        AND (pf.next_followup_at IS NULL OR pf.next_followup_at < NOW() - INTERVAL '${CRITICAL_AFTER_HOURS} hours')
        AND l.updated_at < NOW() - INTERVAL '${CRITICAL_AFTER_HOURS} hours'`;
    }
    if (req.user.role !== 'staff') {
      if (assigned_to === 'unassigned') { whereClause += ` AND l.assigned_to IS NULL`; }
      else if (assigned_to) { whereClause += ` AND l.assigned_to = $${i++}`; params.push(assigned_to); }
    }
    const dateColumn = date_field === 'created_at' ? 'l.created_at' : 'COALESCE(l.lead_date, l.created_at)';
    if (date_from) { whereClause += ` AND ${dateColumn} >= $${i++}`; params.push(date_from); }
    if (date_to) { whereClause += ` AND ${dateColumn} < $${i++}::date + INTERVAL '1 day'`; params.push(date_to); }

    // pf = the lead's current pending (not-completed) follow-up, if any — feeds both the
    // follow-up_health filter above and next_followup_at below.
    // ls = the lead's stage row, used only to sort by pipeline position (ls.pos) instead of alphabetically.
    const fromClause = `
      FROM leads l
      LEFT JOIN users u ON l.assigned_to = u.id
      LEFT JOIN campaigns c ON l.campaign_id = c.id
      LEFT JOIN lead_stages ls ON LOWER(ls.name) = LOWER(l.stage) AND ls.tenant_id = l.tenant_id
      LEFT JOIN LATERAL (
        SELECT next_followup_at, followup_type
        FROM lead_followups
        WHERE lead_id = l.id AND is_completed = false AND dismissed_at IS NULL
        ORDER BY next_followup_at ASC
        LIMIT 1
      ) pf ON true
    `;

    const searchPlan = buildLeadSearch(search, i);
    const scopedWhere = whereClause;
    let searchMode = searchPlan ? 'direct' : 'none';
    if (searchPlan) {
      params.push(...searchPlan.values);
      i += searchPlan.values.length;
      whereClause = `${scopedWhere} AND ${searchPlan.direct}`;
    }
    let countResult = await query(`SELECT COUNT(*) ${fromClause} ${whereClause}`, params);
    if (searchPlan?.fuzzy && Number(countResult.rows[0].count) === 0) {
      searchMode = 'fuzzy';
      whereClause = `${scopedWhere} AND (${searchPlan.fuzzy})`;
      countResult = await query(`SELECT COUNT(*) ${fromClause} ${whereClause}`, params);
    }
    const sortColumn = SORT_COLUMNS[sort] || 'l.created_at';
    const sortDir = dir === 'asc' ? 'ASC' : 'DESC';
    const relevance = searchPlan ? (searchMode === 'fuzzy' ? searchPlan.fuzzyRank : searchPlan.rank) + ', ' : '';
    const orderClause = `ORDER BY ${relevance}${sortColumn} ${sortDir} NULLS LAST, l.created_at DESC, l.id`;
    const limitParam = i++, offsetParam = i;
    params.push(limit, offset);

    const leadsQuery = `
      SELECT l.*,
             u.name as assigned_to_name,
             c.name as campaign_name,
             c.source as campaign_source,
             pf.next_followup_at as next_followup_at,
             pf.followup_type as next_followup_type,
             (SELECT COUNT(*) FROM lead_attachments la WHERE la.lead_id = l.id) as attachment_count
      ${fromClause}
      ${whereClause}
      ${orderClause}
      LIMIT $${limitParam} OFFSET $${offsetParam}
    `;

    const result = await query(leadsQuery, params);
    const locale = await getWorkspaceLocale(req.tenantId);

    res.json({
      search_mode: searchMode,
      leads: result.rows.map(r => withLeadTimezone({ ...r, attachment_count: parseInt(r.attachment_count), ...computeLeadSla(r) }, locale)),
      pagination: {
        total: parseInt(countResult.rows[0].count),
        page: parseInt(page),
        limit: parseInt(limit),
        pages: Math.ceil(countResult.rows[0].count / limit),
      },
    });
  } catch (error) {
    console.error('Get leads error:', error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed to fetch leads.' });
  }
};

// GET /api/leads/:id
const getLead = async (req, res) => {
  try {
    const isStaff = req.user.role === 'staff';
    const leadParams = isStaff
      ? [req.params.id, req.tenantId, req.user.id]
      : [req.params.id, req.tenantId];
    const [result, followups, activities] = await Promise.all([
      query(
        `SELECT l.*, u.name as assigned_to_name, c.name as campaign_name
         FROM leads l
         LEFT JOIN users u ON l.assigned_to = u.id
         LEFT JOIN campaigns c ON l.campaign_id = c.id
         WHERE l.id = $1 AND l.tenant_id = $2${isStaff ? ' AND l.assigned_to = $3' : ''}`,
        leadParams
      ),
      query(
        `SELECT f.*, u.name as created_by_name
         FROM lead_followups f
         LEFT JOIN users u ON f.created_by = u.id
         WHERE f.lead_id = $1
         ORDER BY f.created_at DESC LIMIT 1`,
        [req.params.id]
      ),
      query(
        `SELECT a.*, u.name as created_by_name
         FROM lead_activities a
         LEFT JOIN users u ON a.created_by = u.id
         WHERE a.lead_id = $1 AND a.tenant_id = $2
         ORDER BY a.created_at DESC`,
        [req.params.id, req.tenantId]
      ),
    ]);

    if (result.rows.length === 0) return res.status(404).json({ error: 'Lead not found.' });
    // A merged (soft-deleted) duplicate: point the app at the lead it was merged into.
    if (result.rows[0].merged_into_id) {
      return res.status(409).json({ error: 'This lead was merged into another lead.', code: 'LEAD_MERGED', merged_into_id: result.rows[0].merged_into_id });
    }

    const pendingFollowup = followups.rows.find(f => !f.is_completed) || null;

    res.json({
      lead: withLeadTimezone({ ...result.rows[0], followup_health: computeFollowupHealth(pendingFollowup), ...computeLeadSla(result.rows[0]) }, await getWorkspaceLocale(req.tenantId)),
      followups: followups.rows,
      activities: activities.rows,
    });
  } catch (error) {
    console.error('Get lead error:', error);
    res.status(500).json({ error: 'Failed to fetch lead.' });
  }
};

// GET /api/leads/timezone-preview?phone&city&location&address&state&country&timezone
// What zone a lead with these details would get (used live by the Add/Edit lead forms). Never stores anything.
const timezonePreview = async (req, res) => {
  try {
    const q = req.query;
    const place = { phone: q.phone, city: q.city, location: q.location, address: q.address, state: q.state, country: q.country, timezone: q.timezone };
    const err = cleanPlaceInput(place);
    if (err) return res.status(422).json({ error: err });
    res.json({ lead_timezone: withLeadTimezone({ ...place }, await getWorkspaceLocale(req.tenantId)).lead_timezone });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Failed.' }); }
};

// POST /api/leads
const createLead = async (req, res) => {
  try {
    const {
      name, phone, email, location, business_name, address, source, source_detail, campaign_id, product,
      stage, notes, deal_value, expected_close_date, tags, lead_date, timezone, state, country,
    } = req.body;
    const placeError = cleanPlaceInput(req.body);
    if (placeError) return res.status(422).json({ error: placeError });

    // Staff leads are always assigned to themselves
    const assigned_to = req.user.role === 'staff' ? req.user.id : (req.body.assigned_to || null);

    if (!String(name || '').trim() || !phone) return res.status(400).json({ error: 'Name and phone required.' });

    const ingestion = await ingestLead(req.tenantId, {
      name, phone, email, location, business_name, address, source, source_detail, product, campaign_id: campaign_id || null,
      timezone: req.body.timezone, state: req.body.state, country: req.body.country,
      stage: stage || 'new', assigned_to, notes, deal_value: deal_value || 0, expected_close_date, tags, lead_date: lead_date || new Date(),
    }, { actorId: req.user.id, rejectDuplicate: true, phoneOnly: true });
    if (ingestion.duplicate) {
      // Adding the same mobile number again is refused (409). The lead is only identified to people who may
      // see it (staff only see their own leads); the check itself is already limited to this workspace.
      const existing = ingestion.lead;
      const canView = req.user.role !== 'staff' || existing.assigned_to === req.user.id;
      return res.status(409).json({
        error: DUPLICATE_MESSAGE,
        code: 'DUPLICATE_LEAD',
        ...(canView ? { existing_id: existing.id, existing_lead: { id: existing.id, lead_number: existing.lead_number, name: existing.name, phone: existing.phone } } : {}),
      });
    }
    const result = { rows: [ingestion.lead] };

    // Log activity
    await query(
      `INSERT INTO lead_activities (tenant_id, lead_id, activity_type, title, created_by)
       VALUES ($1, $2, 'created', 'Lead created', $3)`,
      [req.tenantId, result.rows[0].id, req.user.id]
    );

    // Notify the assignee immediately — SLA clock starts now
    if (assigned_to && assigned_to !== req.user.id) {
      createNotification(
        req.tenantId, assigned_to, 'New lead assigned to you',
        `${name} — respond within 5 minutes to hit SLA`,
        'assignment', 'lead', result.rows[0].id
      ).catch(() => {});
    }
    notifyNewLeadToAdmins(req.tenantId, result.rows[0], req.user.id).catch(() => {});

    applyAssignmentRules({ tenantId: req.tenantId, lead: result.rows[0] })
      .then(() => notifyNewLead({ tenantId: req.tenantId, lead: result.rows[0] }))
      .catch(() => {});
    // Staff ticked "customer agreed to WhatsApp messages": record the opt-in first, so marketing
    // templates and the welcome message are allowed. Then, like every other lead source, send
    // the welcome message (manual leads used to be skipped here).
    const newLead = result.rows[0];
    (async () => {
      if (req.body.whatsapp_opt_in === true) {
        await recordOptIn({ tenantId: req.tenantId, leadId: newLead.id, source: 'manual_consent' });
        await query(
          `INSERT INTO lead_activities (tenant_id, lead_id, activity_type, title, description, created_by)
           VALUES ($1, $2, 'opted_in', 'WhatsApp opt-in recorded', 'Added by staff when the lead was created: the customer agreed to receive WhatsApp messages.', $3)`,
          [req.tenantId, newLead.id, req.user.id]).catch(() => {});
      }
      await sendWelcomeMessage({ tenantId: req.tenantId, lead: newLead });
    })().catch((e) => console.error('Manual lead opt-in/welcome:', e.message));
    checkNewLeadTriggers({ tenantId: req.tenantId, lead: newLead }).catch(() => {});

    res.status(201).json({ message: 'Lead created.', lead: result.rows[0] });
  } catch (error) {
    console.error('Create lead error:', error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed.' });
  }
};

const DUPLICATE_MESSAGE = 'This mobile number already exists.';

// GET /api/leads/check-duplicate?phone=...
// Lets the Add Lead form warn the moment a number is typed, using the same phone-only rule as createLead
// (workspace-scoped, merged leads ignored, off when the workspace turned duplicate checking off). Read-only.
const checkDuplicatePhone = async (req, res) => {
  try {
    const settings = (await query('SELECT settings FROM tenants WHERE id = $1', [req.tenantId])).rows[0]?.settings;
    if ((settings?.dedupe_mode || 'phone') === 'off') return res.json({ duplicate: false });
    const { country } = await getWorkspaceLocale(req.tenantId);
    const phone = normalizePhone(req.query.phone, country);
    const existing = await findLeadByPhone({ query }, req.tenantId, phone, country);
    if (!existing) return res.json({ duplicate: false });
    const canView = req.user.role !== 'staff' || existing.assigned_to === req.user.id;
    res.json({
      duplicate: true, code: 'DUPLICATE_LEAD', error: DUPLICATE_MESSAGE,
      ...(canView ? { existing_id: existing.id, existing_lead: { id: existing.id, lead_number: existing.lead_number, name: existing.name, phone: existing.phone } } : {}),
    });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed.' });
  }
};

// PUT /api/leads/:id
const updateLead = async (req, res) => {
  try {
    if (req.body.phone !== undefined) req.body.phone = normalizePhone(req.body.phone, (await getWorkspaceLocale(req.tenantId)).country);
    if (req.body.source !== undefined) req.body.source = normalizeSource(req.body.source);
    if (req.body.name !== undefined) req.body.name = String(req.body.name).normalize('NFKC');
    const inputError = cleanLeadInput(req.body); // blank number/date/id fields from the edit form must not fail the save
    if (inputError) return res.status(422).json({ error: inputError });
    const placeError = cleanPlaceInput(req.body);
    if (placeError) return res.status(422).json({ error: placeError });
    const allowedFields = [
      'name', 'phone', 'email', 'location', 'business_name', 'address', 'source', 'source_detail', 'campaign_id', 'product',
      'stage', 'lead_status', 'assigned_to', 'notes', 'deal_value', 'expected_close_date',
      'tags', 'lead_score', 'score_reason', 'lost_reason', 'lead_date', 'advance_received', 'ai_paused',
    ];
    // timezone/state/country exist only once migration_lead_timezone.sql has run; until then a save must not fail on them.
    const placeFields = ['timezone', 'state', 'country'].filter(f => f in req.body);
    if (placeFields.length) {
      const have = new Set((await query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'leads' AND column_name = ANY($1::text[])`, [placeFields])).rows.map(r => r.column_name));
      for (const f of placeFields) { if (have.has(f)) allowedFields.push(f); else if (req.body[f] != null) return res.status(409).json({ error: 'Lead timezone fields are not enabled yet. Run migration_lead_timezone.sql.' }); }
    }

    // Fetch current lead to capture prev values for history
    const current = await query(
      'SELECT stage, lead_status, assigned_to, name, advance_received FROM leads WHERE id = $1 AND tenant_id = $2',
      [req.params.id, req.tenantId]
    );
    if (!current.rows.length) return res.status(404).json({ error: 'Lead not found.' });
    const prev = current.rows[0];

    // Advance received is only collected once a lead is Won — check the
    // effective stage (the one being set in this request, or the current one).
    // Only enforce this when the value is actually changing — the edit form
    // resends the whole lead object, so advance_received is present on every
    // save even when the user is only editing an unrelated field.
    const advanceReceivedChanged = req.body.advance_received !== undefined
      && Number(req.body.advance_received) !== Number(prev.advance_received || 0);
    if (advanceReceivedChanged) {
      // Once the payment ledger is on for the workspace, money is recorded as payments, not typed into this field.
      if (await require('../utils/financeFlags').ledgerEnabled(req.tenantId)) {
        return res.status(409).json({ error: 'Payments are now recorded in the lead\'s Finance section, so this field can no longer be edited.', code: 'use_payments' });
      }
      const effectiveStage = req.body.stage || prev.stage;
      const stageInfo = await query(
        'SELECT is_won FROM lead_stages WHERE tenant_id = $1 AND LOWER(name) = LOWER($2) LIMIT 1',
        [req.tenantId, effectiveStage]
      );
      if (!stageInfo.rows[0]?.is_won) {
        return res.status(400).json({ error: 'Advance received can only be set once the lead is marked Won.' });
      }
    }

    const updates = [];
    const params = [req.params.id, req.tenantId];
    let i = 3;

    for (const field of allowedFields) {
      if (req.body[field] !== undefined) {
        updates.push(`${field} = $${i++}`);
        params.push(req.body[field]);
      }
    }

    // opted_out is set automatically when a lead sends a stop/unsubscribe
    // message; it can only be cleared here, manually, by a human — and
    // clearing it resets opted_out_at so the lead can be re-enrolled.
    if (req.body.opted_out !== undefined) {
      updates.push(`opted_out = $${i++}`, `opted_out_at = CASE WHEN $${i - 1} THEN NOW() ELSE NULL END`);
      params.push(req.body.opted_out);
    }

    if (updates.length === 0) return res.status(400).json({ error: 'No fields to update.' });

    // Auto-set won_at / lost_at based on stage's is_won / is_lost flag
    let stageIsLost = false;
    let stageIsWon = false;
    if (req.body.stage) {
      const stageInfo = await query(
        'SELECT is_won, is_lost, meta_event_name FROM lead_stages WHERE tenant_id = $1 AND LOWER(name) = LOWER($2) LIMIT 1',
        [req.tenantId, req.body.stage]
      );
      stageIsLost = !!stageInfo.rows[0]?.is_lost;
      stageIsWon = !!stageInfo.rows[0]?.is_won;
      // won_at is the FIRST time the lead reached a won stage: COALESCE means won-to-won, or lost-to-won, never moves it.
      if (stageInfo.rows[0]?.is_won && req.body.stage !== prev.stage) updates.push('won_at = COALESCE(won_at, NOW())');
      if (stageInfo.rows[0]?.is_lost) {
        // lost_at only moves on a real change into a lost stage, not when other fields of a lost lead are edited.
        if (req.body.stage !== prev.stage) updates.push('lost_at = NOW()');
        if (!req.body.lost_reason) {
          return res.status(400).json({ error: 'A reason is required when marking a lead as lost.', requires_lost_reason: true });
        }
      }
    }

    updates.push('updated_at = NOW()');

    const result = await query(
      `UPDATE leads SET ${updates.join(', ')} WHERE id = $1 AND tenant_id = $2 RETURNING *`,
      params
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Lead not found.' });

    const stageChanged  = req.body.stage       !== undefined && req.body.stage       !== prev.stage;
    const statusChanged = req.body.lead_status !== undefined && !!statusChangeTitle(prev.lead_status, req.body.lead_status);

    // The database trigger records every writer's transitions transactionally.

    // Log stage change to lead_activities
    if (stageChanged) {
      await query(
        `INSERT INTO lead_activities (tenant_id, lead_id, activity_type, title, created_by)
         VALUES ($1, $2, 'stage_change', $3, $4)`,
        [req.tenantId, req.params.id, statusChangeTitle(prev.stage, req.body.stage, 'Stage'), req.user.id]
      ).catch(() => {});
      if ((prev.stage || '').toLowerCase() === 'new') {
        recordFirstResponse(req.tenantId, req.params.id, { by: req.user.id, type: 'stage_change' }).catch(() => {});
      }

      checkStageChangeTriggers({
        tenantId: req.tenantId, leadId: req.params.id, newStage: req.body.stage, isLost: stageIsLost, isWon: stageIsWon,
      }).catch(() => {});
    }

    // Log status change to lead_activities
    if (statusChanged) {
      await query(
        `INSERT INTO lead_activities (tenant_id, lead_id, activity_type, title, created_by)
         VALUES ($1, $2, 'status_change', $3, $4)`,
        [req.tenantId, req.params.id, statusChangeTitle(prev.lead_status, req.body.lead_status), req.user.id]
      ).catch(() => {});
      checkLeadStatusTriggers({
        tenantId: req.tenantId, leadId: req.params.id, newStatus: req.body.lead_status,
      }).catch(() => {});
    }

    // Log source change
    if (req.body.source) {
      await query(
        `INSERT INTO lead_activities (tenant_id, lead_id, activity_type, title, created_by)
         VALUES ($1, $2, 'source_change', $3, $4)`,
        [req.tenantId, req.params.id, `Source changed to ${req.body.source.replace(/_/g, ' ')}`, req.user.id]
      ).catch(() => {});
    }

    // Notify new assignee when assignment changes
    const assigneeChanged = req.body.assigned_to !== undefined
      && req.body.assigned_to
      && req.body.assigned_to !== prev.assigned_to;
    if (assigneeChanged) {
      await query(
        `INSERT INTO notifications (tenant_id, user_id, title, message, type, reference_type, reference_id)
         VALUES ($1, $2, 'Lead assigned to you', $3, 'assignment', 'lead', $4)`,
        [req.tenantId, req.body.assigned_to, `${result.rows[0].name} has been assigned to you`, req.params.id]
      ).catch(() => {});
    }

    res.json({ lead: withLeadTimezone(result.rows[0], await getWorkspaceLocale(req.tenantId)) });
  } catch (error) {
    console.error('Update lead error:', error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed.' });
  }
};

// DELETE /api/leads/:id
const deleteLead = async (req, res) => {
  try {
    const result = await query('DELETE FROM leads WHERE id = $1 AND tenant_id = $2 RETURNING id, meta_lead_id',
      [req.params.id, req.tenantId]);
    if (result.rows.length === 0) return res.status(404).json({ error: 'Lead not found.' });
    tombstoneMetaLead(req.tenantId, result.rows[0].meta_lead_id).catch(() => {});
    res.json({ message: 'Lead deleted.' });
  } catch (error) {
    if (hasPaymentsError(error)) return res.status(409).json({ error: HAS_PAYMENTS_MESSAGE, code: 'has_payments' });
    console.error('Delete lead error:', error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed.' });
  }
};

// POST /api/leads/:id/call-click — fired when a user clicks a tel: link, counts as first response
const logCallClick = async (req, res) => {
  try {
    await query(
      `INSERT INTO lead_activities (tenant_id, lead_id, activity_type, title, created_by)
       VALUES ($1, $2, 'call', 'Call Initiated', $3)`,
      [req.tenantId, req.params.id, req.user.id]
    ).catch(() => {});
    const lead = await recordFirstResponse(req.tenantId, req.params.id, { by: req.user.id, type: 'call' });
    res.json({ first_response_recorded: !!lead });
  } catch (error) {
    console.error('Log call click error:', error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed.' });
  }
};

// POST /api/leads/:id/mark-contacted — manual "first response" action
const markContacted = async (req, res) => {
  try {
    const lead = await recordFirstResponse(req.tenantId, req.params.id, { by: req.user.id, type: 'manual' });
    if (!lead) return res.status(409).json({ error: 'This lead has already been marked as contacted.' });
    await query(
      `INSERT INTO lead_activities (tenant_id, lead_id, activity_type, title, created_by)
       VALUES ($1, $2, 'manual_contact', 'Marked as Contacted', $3)`,
      [req.tenantId, req.params.id, req.user.id]
    ).catch(() => {});
    res.json({ lead });
  } catch (error) {
    console.error('Mark contacted error:', error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed.' });
  }
};

// POST /api/leads/:id/note - Add note/activity
const { validAppointmentDate, formatDateTime } = require('../utils/dateTime');

const addFollowup = async (req, res) => {
  try {
    let { notes, followup_type, outcome, next_followup_at, whatsapp_log, meeting_url } = req.body;

    if (!validAppointmentDate(next_followup_at)) {
      return res.status(400).json({ error: 'A valid follow-up date and time with timezone are required.' });
    }
    next_followup_at = new Date(next_followup_at).toISOString();

    const leadCheck = await query(
      `SELECT id, name, phone, email, assigned_to, location, address, to_jsonb(leads)->>'city' AS city, to_jsonb(leads)->>'state' AS state,
              to_jsonb(leads)->>'country' AS country, to_jsonb(leads)->>'timezone' AS timezone FROM leads WHERE id = $1 AND tenant_id = $2`,
      [req.params.id, req.tenantId]
    );
    if (leadCheck.rows.length === 0) return res.status(404).json({ error: 'Lead not found.' });
    const lead = leadCheck.rows[0];

    const tenantRes = await query('SELECT name, email, settings FROM tenants WHERE id = $1', [req.tenantId]);
    const tenantName = tenantRes.rows[0]?.name || 'CurveLead';
    const tenantSettings = tenantRes.rows[0]?.settings || {};
    const tenantReplyTo = tenantSettings.email_reply_to || tenantRes.rows[0]?.email || undefined;

    await query(
      `UPDATE lead_followups SET is_completed = true, completed_at = NOW() WHERE lead_id = $1 AND tenant_id = $2 AND is_completed = false`,
      [req.params.id, req.tenantId]
    );

    let result;
    try {
      result = await query(
        `INSERT INTO lead_followups (tenant_id, lead_id, notes, followup_type, next_followup_at, meeting_url, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [req.tenantId, req.params.id, notes || null, followup_type || 'call', next_followup_at, meeting_url || null, req.user.id]
      );
    } catch (colErr) {
      // Fallback: meeting_url column may not exist yet (migration pending)
      result = await query(
        `INSERT INTO lead_followups (tenant_id, lead_id, notes, followup_type, next_followup_at, created_by)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [req.tenantId, req.params.id, notes || null, followup_type || 'call', next_followup_at, req.user.id]
      );
    }

    if (lead.assigned_to) {
      await query(
        `INSERT INTO notifications (tenant_id, user_id, title, message, type, reference_type, reference_id)
         VALUES ($1, $2, $3, $4, 'followup_due', 'lead', $5)`,
        [req.tenantId, lead.assigned_to, 'Follow-up Reminder', `Follow up with ${lead.name}`, req.params.id]
      ).catch(() => {});
    }

    const isDemo = (followup_type || '').toLowerCase() === 'demo';
    const demoTime = formatForLead(next_followup_at, lead, tenantSettings); // the lead's own time, zone named

    await query(
      `INSERT INTO lead_activities (tenant_id, lead_id, activity_type, title, description, created_by, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [req.tenantId, req.params.id,
       isDemo ? 'demo_scheduled' : 'followup_scheduled',
       isDemo ? 'Demo Scheduled' : 'Follow-up Scheduled',
       isDemo && meeting_url
         ? `Scheduled for ${demoTime} · Link: ${meeting_url}`
         : `Scheduled for ${demoTime}`,
       req.user.id, JSON.stringify({ scheduled_at: new Date(next_followup_at).toISOString(), meeting_url: meeting_url || null })]
    );
    recordFirstResponse(req.tenantId, req.params.id, { by: req.user.id, type: isDemo ? 'demo_scheduled' : 'followup_scheduled' }).catch(() => {});

    // Send demo invite email to lead if email exists
    if (isDemo && meeting_url && lead.email) {
      const { sendEmail } = require('../utils/email');
      sendEmail({
        to: lead.email,
        fromName: tenantName,
        replyTo: tenantReplyTo,
        subject: `Your Demo is Scheduled — ${tenantName}`,
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; background: #f9fafb; border-radius: 12px;">
            <h2 style="color: #1e1b4b; margin-bottom: 4px;">Your Demo is Confirmed! 🎥</h2>
            <p style="color: #6b7280; font-size: 14px;">Hi ${lead.name},</p>
            <p style="color: #374151; font-size: 14px;">We've scheduled a demo session for you.</p>
            <div style="background: white; border: 1px solid #e5e7eb; border-radius: 10px; padding: 20px; margin: 20px 0;">
              <p style="margin: 0 0 8px; font-size: 13px; color: #6b7280; text-transform: uppercase; letter-spacing: 0.05em;">📅 Date & Time</p>
              <p style="margin: 0 0 20px; font-size: 16px; font-weight: 600; color: #1f2937;">${demoTime}</p>
              <p style="margin: 0 0 8px; font-size: 13px; color: #6b7280; text-transform: uppercase; letter-spacing: 0.05em;">🔗 Meeting Link</p>
              <a href="${meeting_url}" style="display: inline-block; background: #4f46e5; color: white; padding: 12px 28px; border-radius: 8px; text-decoration: none; font-size: 14px; font-weight: 600;">Join Demo</a>
              <p style="margin: 12px 0 0; font-size: 12px; color: #9ca3af;">${meeting_url}</p>
            </div>
            ${notes ? `<p style="color: #374151; font-size: 14px;"><strong>Note:</strong> ${notes}</p>` : ''}
            <p style="color: #6b7280; font-size: 13px; margin-top: 24px;">Looking forward to speaking with you!<br/><strong>${tenantName}</strong></p>
          </div>
        `,
      }).catch(() => {});
    }

    // WhatsApp confirmation to the lead on demo/visit booking (reminders follow from
    // jobs/bookingReminders). Staff can opt a single booking out with notify_lead: false.
    const isAppointment = ['demo', 'visit'].includes((followup_type || '').toLowerCase());
    const notifyLead = req.body.notify_lead !== false;
    if (!notifyLead) {
      await query('UPDATE lead_followups SET notify_lead = false WHERE id = $1', [result.rows[0].id]).catch(() => {});
    }
    const { bookingSettings, sendBookingMessage } = require('../services/bookingMessages');
    let whatsapp = null;
    if (isAppointment && notifyLead && bookingSettings(tenantSettings).confirmation_enabled) {
      whatsapp = await sendBookingMessage(result.rows[0].id, 'confirmation')
        .catch(e => { console.error('Booking confirmation error:', e.message); return { sent: false, status: 'failed', error: 'Failed to send WhatsApp confirmation.' }; });
    }

    res.status(201).json({ followup: result.rows[0], emailSent: !!(isDemo && meeting_url && lead.email), whatsappSent: !!whatsapp?.sent, whatsapp });
  } catch (error) {
    console.error('Add followup error:', error);
    res.status(500).json({ error: 'Failed to schedule follow-up.' });
  }
};

const addNote = async (req, res) => {
  try {
    const { notes, followup_type, outcome, next_followup_at, whatsapp_log } = req.body;

    if (!notes) {
      return res.status(400).json({ error: 'Follow-up notes are required.' });
    }

    // Verify lead belongs to tenant
    const leadCheck = await query(
      'SELECT id FROM leads WHERE id = $1 AND tenant_id = $2',
      [req.params.id, req.tenantId]
    );
    if (leadCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Lead not found.' });
    }

    // Mark previous incomplete followups as completed
    await query(
      `UPDATE lead_followups SET is_completed = true, completed_at = NOW()
       WHERE lead_id = $1 AND tenant_id = $2 AND is_completed = false`,
      [req.params.id, req.tenantId]
    );

    const result = await query(
      `INSERT INTO lead_followups (tenant_id, lead_id, notes, followup_type, outcome, next_followup_at, whatsapp_log, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [req.tenantId, req.params.id, notes, followup_type, outcome, next_followup_at, whatsapp_log, req.user.id]
    );

    // Create notification for next follow-up
    if (next_followup_at) {
      const lead = (await query('SELECT name, assigned_to FROM leads WHERE id = $1', [req.params.id])).rows[0];
      if (lead.assigned_to) {
        await query(
          `INSERT INTO notifications (tenant_id, user_id, title, message, type, reference_type, reference_id)
           VALUES ($1, $2, $3, $4, 'followup_due', 'lead', $5)`,
          [req.tenantId, lead.assigned_to, 'Follow-up Reminder', `Follow up with ${lead.name}`, req.params.id]
        );
      }
    }

    // Log activity
    const activityTypes = { call: 'call', whatsapp: 'whatsapp', visit: 'visit', other: 'note' };
    const activityTitles = { call: 'Phone call', whatsapp: 'WhatsApp message', visit: 'Visit', other: 'Note added' };
    const actType = activityTypes[followup_type] || 'note';
    const actTitle = activityTitles[followup_type] || 'Follow-up';
    const outcomeText = outcome ? ` — ${outcome.replace(/_/g, ' ')}` : '';

    await query(
      `INSERT INTO lead_activities (tenant_id, lead_id, activity_type, title, description, whatsapp_message, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        req.tenantId, req.params.id, actType,
        `${actTitle}${outcomeText}`,
        notes,
        whatsapp_log || null,
        req.user.id
      ]
    );

    // If next follow-up is set, log that too
    if (next_followup_at) {
      await query(
        `INSERT INTO lead_activities (tenant_id, lead_id, activity_type, title, description, created_by)
         VALUES ($1, $2, 'followup_scheduled', 'Follow-up Scheduled', $3, $4)`,
        [req.tenantId, req.params.id, `Next follow-up on ${formatForLead(next_followup_at, (await query("SELECT phone, location, address, to_jsonb(leads)->>'city' AS city, to_jsonb(leads)->>'state' AS state, to_jsonb(leads)->>'country' AS country, to_jsonb(leads)->>'timezone' AS timezone FROM leads WHERE id = $1 AND tenant_id = $2", [req.params.id, req.tenantId])).rows[0] || {}, await getWorkspaceLocale(req.tenantId))}`, req.user.id]
      );
    }

    res.status(201).json({ followup: result.rows[0] });
  } catch (error) {
    console.error('Add followup error:', error);
    res.status(500).json({ error: 'Failed to add follow-up.' });
  }
};

// GET /api/leads/stats - Lead statistics for dashboard
const getLeadStats = async (req, res) => {
  try {
    const isStaff = req.user.role === 'staff';
    const baseParams = isStaff ? [req.tenantId, req.user.id] : [req.tenantId];
    const staffClause = isStaff ? ' AND assigned_to = $2' : '';
    const staffFollowupClause = isStaff
      ? ` AND lead_id IN (SELECT id FROM leads WHERE tenant_id = $1 AND merged_into_id IS NULL AND assigned_to = $2)`
      : '';
    // Exclude follow-ups on leads currently sitting in a "lost" stage — they're dead, not overdue
    const notLostClause = ` AND lead_id NOT IN (
       SELECT l.id FROM leads l
       JOIN lead_stages ls ON ls.tenant_id = l.tenant_id AND LOWER(ls.name) = LOWER(l.stage)
       WHERE l.tenant_id = $1 AND l.merged_into_id IS NULL AND ls.is_lost = true
     )`;

    // Leads by stage
    const byStage = await query(
      `SELECT stage, COUNT(*) as count FROM leads
       WHERE tenant_id = $1 AND merged_into_id IS NULL${staffClause} GROUP BY stage`,
      baseParams
    );

    // Leads by source
    const bySource = await query(
      `SELECT source, COUNT(*) as count FROM leads
       WHERE tenant_id = $1 AND merged_into_id IS NULL${staffClause} GROUP BY source`,
      baseParams
    );

    // This month's leads
    const thisMonth = await query(
      `SELECT COUNT(*) FROM leads
       WHERE tenant_id = $1 AND merged_into_id IS NULL${staffClause} AND created_at >= date_trunc('month', CURRENT_DATE)`,
      baseParams
    );

    // Conversion rate (enrolled / total)
    const totalLeads = await query(`SELECT COUNT(*) FROM leads WHERE tenant_id = $1 AND merged_into_id IS NULL${staffClause}`, baseParams);
    const enrolledLeads = await query(
      `SELECT COUNT(*) FROM leads WHERE tenant_id = $1 AND merged_into_id IS NULL${staffClause} AND stage = 'enrolled'`,
      baseParams
    );

    const total = parseInt(totalLeads.rows[0].count);
    const enrolled = parseInt(enrolledLeads.rows[0].count);
    const conversionRate = total > 0 ? ((enrolled / total) * 100).toFixed(1) : 0;

    // Today's follow-ups
    const todayFollowups = await query(
      `SELECT COUNT(*) FROM lead_followups
       WHERE tenant_id = $1 AND is_completed = false
       AND DATE(next_followup_at) = CURRENT_DATE${staffFollowupClause}${notLostClause}`,
      baseParams
    );

    // Overdue follow-ups
    const overdueFollowups = await query(
      `SELECT COUNT(*) FROM lead_followups
       WHERE tenant_id = $1 AND is_completed = false
       AND next_followup_at < CURRENT_TIMESTAMP${staffFollowupClause}${notLostClause}`,
      baseParams
    );

    // Monthly trend (last 6 months)
    const monthlyTrend = await query(
      `SELECT
        TO_CHAR(created_at, 'YYYY-MM') as month,
        COUNT(*) as count
       FROM leads WHERE tenant_id = $1 AND merged_into_id IS NULL${staffClause}
       AND created_at >= CURRENT_DATE - INTERVAL '6 months'
       GROUP BY TO_CHAR(created_at, 'YYYY-MM')
       ORDER BY month`,
      baseParams
    );

    res.json({
      byStage: byStage.rows,
      bySource: bySource.rows,
      thisMonth: parseInt(thisMonth.rows[0].count),
      conversionRate: parseFloat(conversionRate),
      todayFollowups: parseInt(todayFollowups.rows[0].count),
      overdueFollowups: parseInt(overdueFollowups.rows[0].count),
      monthlyTrend: monthlyTrend.rows,
    });
  } catch (error) {
    console.error('Lead stats error:', error);
    res.status(500).json({ error: 'Failed to fetch lead stats.' });
  }
};

// GET /api/leads/followups/today - Follow-ups with optional filters
const getTodayFollowups = async (req, res) => {
  try {
    const { search, type, date_from, date_to } = req.query;

    let where = `WHERE f.tenant_id = $1 AND ${require('../services/followupSummary').active}`;
    const params = [req.tenantId];
    const timezone=(await query("SELECT COALESCE(settings->>'timezone','Asia/Kolkata') tz FROM tenants WHERE id=$1",[req.tenantId])).rows[0]?.tz||'Asia/Kolkata';
    params.push(timezone);let idx = 3;
    const localDate="(f.next_followup_at AT TIME ZONE 'UTC' AT TIME ZONE $2)::date";

    // Staff see only follow-ups for their assigned leads
    if (req.user.role === 'staff') {
      where += ` AND l.assigned_to = $${idx++}`;
      params.push(req.user.id);
    }

    // If no date range provided, default to today + overdue
    if (!date_from && !date_to) {
      where += ` AND ${localDate} <= (now() AT TIME ZONE $2)::date`;
    }
    if (date_from) {
      where += ` AND ${localDate} >= $${idx++}`;
      params.push(date_from);
    }
    if (date_to) {
      where += ` AND ${localDate} <= $${idx++}`;
      params.push(date_to);
    }
    if (type) {
      where += ` AND f.followup_type = $${idx++}`;
      params.push(type);
    }
    if (search) {
      where += ` AND (normalize(l.name, NFKC) ILIKE $${idx} OR l.phone ILIKE $${idx})`;
      params.push(`%${search.normalize('NFKC')}%`);
      idx++;
    }

    const result = await query(
      `SELECT f.*, l.name as lead_name, l.phone as lead_phone, l.stage as lead_stage,
              to_jsonb(l)->>'city' AS city, l.location, l.address, to_jsonb(l)->>'state' AS state, to_jsonb(l)->>'country' AS country, to_jsonb(l)->>'timezone' AS timezone,
              u.name as assigned_to_name
       FROM lead_followups f
       JOIN leads l ON f.lead_id = l.id
       LEFT JOIN users u ON l.assigned_to = u.id
       LEFT JOIN lead_stages ls ON ls.tenant_id = f.tenant_id AND LOWER(ls.name) = LOWER(l.stage)
       ${where} AND COALESCE(ls.is_lost, false) = false
       ORDER BY f.next_followup_at ASC`,
      params
    );

    const locale = await getWorkspaceLocale(req.tenantId);
    res.json({ followups: result.rows.map(f => withLeadTimezone(f, locale, followupLead)) });
  } catch (error) {
    console.error('Today followups error:', error);
    res.status(500).json({ error: 'Failed to fetch follow-ups.' });
  }
};

// GET /api/leads/:id/journey - Full lead journey timeline
const getLeadJourney = async (req, res) => {
  try {
    // Verify lead belongs to tenant
    const leadCheck = await query(
      `SELECT l.*, u.name as assigned_to_name
       FROM leads l
       LEFT JOIN users u ON l.assigned_to = u.id
       WHERE l.id = $1 AND l.tenant_id = $2`,
      [req.params.id, req.tenantId]
    );
    if (leadCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Lead not found.' });
    }

    // Get all activities
    const activities = await query(
      `SELECT a.*, u.name as created_by_name
       FROM lead_activities a
       LEFT JOIN users u ON a.created_by = u.id
       WHERE a.lead_id = $1 AND a.tenant_id = $2
       ORDER BY a.created_at DESC`,
      [req.params.id, req.tenantId]
    );

    // Get follow-ups
    const followups = await query(
      `SELECT f.*, u.name as created_by_name
       FROM lead_followups f
       LEFT JOIN users u ON f.created_by = u.id
       WHERE f.lead_id = $1 AND f.tenant_id = $2
       ORDER BY f.created_at DESC`,
      [req.params.id, req.tenantId]
    );

    res.json({
      lead: leadCheck.rows[0],
      activities: activities.rows,
      followups: followups.rows,
    });
  } catch (error) {
    console.error('Lead journey error:', error);
    res.status(500).json({ error: 'Failed to fetch lead journey.' });
  }
};

// POST /api/leads/:id/activities - Manually log an activity
const addActivity = async (req, res) => {
  try {
    const { activity_type, title, description } = req.body;

    if (!activity_type || !title) {
      return res.status(400).json({ error: 'Activity type and title are required.' });
    }

    // Verify lead
    const leadCheck = await query(
      'SELECT id FROM leads WHERE id = $1 AND tenant_id = $2',
      [req.params.id, req.tenantId]
    );
    if (leadCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Lead not found.' });
    }

    const result = await query(
      `INSERT INTO lead_activities (tenant_id, lead_id, activity_type, title, description, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [req.tenantId, req.params.id, activity_type, title, description || null, req.user.id]
    );

    res.status(201).json({ activity: result.rows[0] });
  } catch (error) {
    console.error('Add note error:', error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed.' });
  }
};

// PUT /api/leads/bulk - Bulk update stage or assigned_to
const bulkUpdate = async (req, res) => {
  try {
    const { ids, stage, assigned_to } = req.body;
    if (!ids?.length) return res.status(400).json({ error: 'No lead IDs provided.' });

    const sets = [];
    const params = [req.tenantId];
    let i = 2;

    // The stage and its milestone columns are set in ONE statement (atomic with the history trigger):
    // won_at keeps the FIRST won date, lost_at moves only on a real change. Same rules as updateLead.
    let stageName = stage;
    if (stage !== undefined) {
      const info = (await query('SELECT name, is_won, is_lost FROM lead_stages WHERE tenant_id = $1 AND LOWER(name) = LOWER($2) LIMIT 1', [req.tenantId, stage])).rows[0];
      stageName = info?.name || stage;
      const at = i;
      sets.push(`stage = $${i++}`); params.push(stageName);
      const changing = `LOWER(COALESCE(stage, '')) <> LOWER($${at})`;
      if (info?.is_won) sets.push(`won_at = CASE WHEN ${changing} THEN COALESCE(won_at, NOW()) ELSE won_at END`);
      if (info?.is_lost) sets.push(`lost_at = CASE WHEN ${changing} THEN NOW() ELSE lost_at END`);
    }
    if (assigned_to !== undefined) { sets.push(`assigned_to = $${i++}`); params.push(assigned_to || null); }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to update.' });

    sets.push('updated_at = NOW()');
    params.push(ids);

    const previous = stage !== undefined || assigned_to ? await query('SELECT id,stage,name,assigned_to FROM leads WHERE tenant_id = $1 AND merged_into_id IS NULL AND id=ANY($2::uuid[])', [req.tenantId,ids]) : { rows: [] };
    const result = await query(
      `UPDATE leads SET ${sets.join(', ')} WHERE tenant_id = $1 AND id = ANY($${i}::uuid[]) RETURNING id`,
      params
    );

    if (stage) {
      await Promise.all(previous.rows.filter(row => row.stage !== stageName).map(row =>
        query(
          `INSERT INTO lead_activities (tenant_id, lead_id, activity_type, title, created_by)
           VALUES ($1,$2,'stage_change',$3,$4)`,
          [req.tenantId, row.id, statusChangeTitle(row.stage, stageName, 'Stage'), req.user.id]
        ).catch(() => {})
      ));
    }

    // Leads that just moved to someone else: tell the new owner (once, however many leads), unless they did it themselves.
    // Created through createNotification so their Notification Settings apply and the push dispatcher sends it.
    if (assigned_to && assigned_to !== req.user.id) {
      const moved = previous.rows.filter(row => row.assigned_to !== assigned_to);
      if (moved.length) {
        createNotification(
          req.tenantId, assigned_to,
          moved.length === 1 ? 'Lead assigned to you' : `${moved.length} leads assigned to you`,
          moved.length === 1 ? `${moved[0].name} has been assigned to you` : `${moved.slice(0, 3).map(row => row.name).join(', ')}${moved.length > 3 ? ` and ${moved.length - 3} more` : ''}`,
          'assignment', moved.length === 1 ? 'lead' : null, moved.length === 1 ? moved[0].id : null
        ).catch(() => {});
      }
    }

    res.json({ updated: result.rowCount });
  } catch (error) {
    console.error('Bulk update error:', error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed.' });
  }
};

// DELETE /api/leads/bulk - Bulk delete
const bulkDelete = async (req, res) => {
  try {
    const { ids } = req.body;
    if (!ids?.length) return res.status(400).json({ error: 'No lead IDs provided.' });

    const result = await query(
      'DELETE FROM leads WHERE tenant_id = $1 AND merged_into_id IS NULL AND id = ANY($2::uuid[]) RETURNING id, meta_lead_id',
      [req.tenantId, ids]
    );
    for (const row of result.rows) {
      tombstoneMetaLead(req.tenantId, row.meta_lead_id).catch(() => {});
    }

    res.json({ deleted: result.rowCount });
  } catch (error) {
    if (hasPaymentsError(error)) return res.status(409).json({ error: HAS_PAYMENTS_MESSAGE, code: 'has_payments' });
    console.error('Bulk delete error:', error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed.' });
  }
};

// GET /api/leads/duplicates - group leads by phone number, ignoring +91/0 prefixes
// and other formatting, so e.g. "9876543210" and "+91 98765 43210" are one group.
const getDuplicateLeads = async (req, res) => {
  try {
    const result = await query('SELECT id,lead_number,name,phone,email,source,stage,created_at FROM leads WHERE tenant_id=$1 AND merged_into_id IS NULL ORDER BY created_at,id', [req.tenantId]);
    const settings = await query('SELECT settings FROM tenants WHERE id=$1', [req.tenantId]);
    const { country } = await getWorkspaceLocale(req.tenantId);
    res.json({ groups: duplicateGroups(result.rows, settings.rows[0]?.settings?.dedupe_mode, country) });
  } catch (error) {
    console.error('getDuplicateLeads error:', error);
    res.status(500).json({ error: 'Failed to find duplicate leads.' });
  }
};

// Nullable scalar columns on the lead itself worth carrying over from a removed
// duplicate when the kept lead's own value is blank.
// POST /api/leads/duplicates/merge - fold remove_ids into keep_id
const mergeDuplicateLeads = async (req, res) => {
  try {
    const { keep_id, remove_ids } = req.body;
    if (!keep_id || !Array.isArray(remove_ids) || !remove_ids.length) {
      return res.status(400).json({ error: 'keep_id and remove_ids are required.' });
    }
    if (remove_ids.includes(keep_id)) {
      return res.status(400).json({ error: 'keep_id cannot also appear in remove_ids.' });
    }

    await transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`lead-ingestion:${req.tenantId}`]);
      const owned = await client.query('SELECT * FROM leads WHERE tenant_id = $1 AND merged_into_id IS NULL AND id=ANY($2::uuid[]) AND merged_into_id IS NULL ORDER BY created_at,id FOR UPDATE', [req.tenantId, [keep_id, ...remove_ids]]);
      if (owned.rows.length !== remove_ids.length + 1) throw Object.assign(new Error('One or more leads not found.'), { status: 404 });
      if (owned.rows[0].id !== keep_id) throw Object.assign(new Error('Keep the oldest lead in the preview.'), { status: 422 });
      const settings = await client.query('SELECT settings FROM tenants WHERE id=$1', [req.tenantId]);
      const { country } = await getWorkspaceLocale(req.tenantId, client);
      const groups = duplicateGroups(owned.rows, settings.rows[0]?.settings?.dedupe_mode, country);
      if (groups.length !== 1 || groups[0].leads.length !== owned.rows.length) throw Object.assign(new Error('Selected leads no longer form a duplicate group. Refresh the preview.'), { status: 409 });
      // Soft merge (services/leadMerge.js): the duplicates stay in the table, pointing at the kept lead.
      await applyMerge(client, { tenantId: req.tenantId, leads: owned.rows, reason: 'manual', userId: req.user.id });
    });

    res.json({ merged: remove_ids.length, kept: keep_id });
  } catch (error) {
    console.error('mergeDuplicateLeads error:', error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed to merge duplicate leads.' });
  }
};

// GET /api/leads/stages/all - Get pipeline stages
const getStages = async (req, res) => {
  try {
    const result = await query(
      'SELECT * FROM lead_stages WHERE tenant_id = $1 AND is_active = true ORDER BY pos',
      [req.tenantId]
    );
    res.json({ stages: result.rows });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed.' });
  }
};

// GET /api/leads/import/template — download a prefilled sample Excel
const getImportTemplate = async (req, res) => {
  try {
    const XLSX = require('xlsx');

    const stagesResult = await query(
      'SELECT name FROM lead_stages WHERE tenant_id = $1 AND is_active = true ORDER BY pos ASC',
      [req.tenantId]
    );
    const stageNames = stagesResult.rows.map(s => s.name);
    const s1 = stageNames[0] || 'New';
    const s2 = stageNames[1] || 'Contacted';

    const rows = [
      // Header
      ['Name *', 'Phone *', 'Email', 'Source', 'Stage', 'Notes', 'Deal Value (INR)', 'City'],
      // 5 example leads
      ['Rahul Sharma',  '9876543210', 'rahul@example.com',  'Facebook',   s1, 'Interested in premium plan', 50000,  'Mumbai'],
      ['Priya Patel',   '8765432109', 'priya@example.com',  'Google Ads', s2, 'Asked for demo',            75000,  'Pune'],
      ['Amit Kumar',    '7654321098', 'amit@example.com',   'Referral',   s1, 'Referred by existing client',100000,'Delhi'],
      ['Sneha Joshi',   '6543210987', '',                   'WhatsApp',   s2, 'Very interested, call back', 30000, 'Bangalore'],
      ['Vikram Singh',  '9988776655', 'vikram@example.com', 'Website',    s1, 'Inquired about pricing',    '',     'Chennai'],
    ];

    const ws = XLSX.utils.aoa_to_sheet(rows);

    // Column widths
    ws['!cols'] = [22, 14, 28, 14, 16, 32, 18, 14].map(w => ({ wch: w }));

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Leads');

    // Allowed-values reference lives on its own sheet — not the data sheet — so it
    // never gets parsed as junk lead rows on import (that previously made every
    // template download register 3 permanently "invalid" rows, which in turn
    // disabled the Import button entirely since it required zero invalid rows).
    const refWs = XLSX.utils.aoa_to_sheet([
      ['Reference — not imported'],
      [`Allowed Stages: ${stageNames.join(' | ')}`],
      ['Allowed Sources: Facebook | Google Ads | WhatsApp | Instagram | Referral | Website | Walk-in | Manual'],
      ['* = Required column on the Leads sheet. Delete the example rows there before uploading your real data.'],
    ]);
    XLSX.utils.book_append_sheet(wb, refWs, 'Reference');

    const buf = XLSX.write(wb, { bookType: 'xlsx', type: 'buffer' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="curvelead_import_template.xlsx"');
    res.send(buf);
  } catch (error) {
    console.error('Template error:', error);
    res.status(500).json({ error: 'Failed to generate template.' });
  }
};

// POST /api/leads/import  — bulk import from CSV or Excel
const importLeads = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });
    const { country } = await getWorkspaceLocale(req.tenantId);   // phones without a country code

    const XLSX = require('xlsx');
    const workbook = /\.csv$/i.test(req.file.originalname)
      ? XLSX.read(req.file.buffer.toString('utf8').replace(/^\uFEFF/, ''), { type: 'string' })
      : XLSX.read(req.file.buffer, { type: 'buffer' });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });

    if (!rows.length) return res.status(400).json({ error: 'File is empty.' });
    if (rows.length > 2000) return res.status(400).json({ error: 'Max 2000 rows per import.' });

    const headers = Object.keys(rows[0]);
    const dryRun = req.body.dry_run === 'true' || req.body.dry_run === true;

    // Normalise header key → field name. Collapses ANY run of non-alphanumeric
    // characters (spaces, *, parentheses, -, /, ...) to a single underscore and
    // trims leading/trailing underscores — e.g. "Name *" → "name", "Deal Value
    // (INR)" → "deal_value_inr". The previous version only replaced whitespace/-//
    // and then stripped remaining symbols without re-collapsing, so "Name *" (a
    // required-field marker our own downloadable template adds) normalised to
    // "name_" with a trailing underscore that matched no alias, silently leaving
    // Name/Phone unmapped and making every imported row fail as "Missing name".
    const norm = (k) => String(k).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    const FIELD_MAP = {
      name:       ['customer','contact_full_name','name','full_name','customer_name','lead_name','contact_name','client_name'],
      phone:      ['whatsapp_number','whatsapp','contact_number','phone','mobile','contact','phone_number','mobile_number','cell','telephone','tel'],
      email:      ['email','email_address','e_mail','mail'],
      source:     ['source','lead_source','channel','medium'],
      stage:      ['stage','status','lead_stage','pipeline_stage'],
      notes:      ['notes','note','comment','comments','remarks','description','details'],
      deal_value: ['deal_value','value','amount','deal_amount','price','budget','revenue','quoted_price','quote','quoted_amount','deal_value_inr'],
      city:       ['city','location','area','region'],
      lead_date:  ['lead_date','lead_datetime','lead_time','date','created_date','enquiry_date'],
      whatsapp_opt_in: ['whatsapp_opt_in','whatsapp_optin','whatsapp_consent','opt_in','optin','consent','marketing_consent'],
    };

    const keyMap = {}; // header → field, auto-detected
    for (const [field, aliases] of Object.entries(FIELD_MAP)) {
      const match = headers.find(k => aliases.includes(norm(k)));
      if (match) keyMap[match] = field;
    }

    let mapping;
    try { mapping=req.body.column_mapping ? JSON.parse(req.body.column_mapping) : null; } catch { return res.status(422).json({error:'Invalid column mapping.'}); }
    if(mapping) {
      if(typeof mapping!=='object'||Array.isArray(mapping)||new Set(Object.values(mapping)).size!==Object.values(mapping).length||Object.values(mapping).some(f=>!Object.hasOwn(FIELD_MAP,f))) return res.status(422).json({error:'Invalid mapped field.'});
      for(const key of Object.keys(keyMap))delete keyMap[key];
      for(const [header,field] of Object.entries(mapping))if(Object.hasOwn(rows[0],header))keyMap[header]=field;
    }
    // Fetch valid stages for this tenant
    const stagesResult = await query(
      'SELECT name FROM lead_stages WHERE tenant_id = $1 AND is_active = true',
      [req.tenantId]
    );
    const stageByLower = new Map(stagesResult.rows.map(s => [s.name.toLowerCase(), s.name]));

    // Dry run never writes to the DB — it just reports what WOULD happen, including
    // which rows are duplicates of already-saved leads (by phone).
    const existingPhones = dryRun
      ? new Set((await query('SELECT phone FROM leads WHERE tenant_id = $1 AND merged_into_id IS NULL', [req.tenantId])).rows.map(r => r.phone))
      : null;

    const phoneKey = Object.keys(keyMap).find(k => keyMap[k] === 'phone');
    const nameKey = Object.keys(keyMap).find(k => keyMap[k] === 'name');
    const invalidPhones = rows.flatMap((row, index) => {
      const checked = checkPhoneCell(row[phoneKey], country);
      return checked.error ? [{ row: index + 2, name: String(row[nameKey] ?? '').trim(), phone: String(row[phoneKey] ?? '').trim(), error: checked.hint }] : [];
    });
    // Rows with a bad phone can be skipped on request; without that, the file is refused whole.
    const skipInvalid = req.body.skip_invalid === 'true';
    if(req.body.dry_run==='true') {
      const mode=(await query('SELECT settings FROM tenants WHERE id=$1',[req.tenantId])).rows[0]?.settings?.dedupe_mode || 'phone';
      const existing=(await query('SELECT phone,email FROM leads WHERE tenant_id=$1 AND merged_into_id IS NULL',[req.tenantId])).rows;
      const phones=new Set(),emails=new Set();
      for(const r of existing) {try {phones.add(normalizePhone(r.phone, country));}catch {} if(r.email)emails.add(r.email.trim().toLowerCase());}
      const preview=rows.map((row,index)=>{
        const lead=Object.fromEntries(Object.entries(keyMap).map(([k,f])=>[f,String(row[k]??'').trim()]));
        let error=null;{const checked=checkPhoneCell(lead.phone, country);if(checked.error)error=checked.hint;else lead.phone=checked.phone;}
        if(!lead.name)error='Name is required.';
        const duplicate=!error&&mode!=='off'&&(phones.has(lead.phone)||(mode==='phone_or_email'&&lead.email&&emails.has(lead.email.toLowerCase())));
        if(!error) {phones.add(lead.phone);if(lead.email)emails.add(lead.email.toLowerCase());}
        return {row:index+2,name:lead.name,phone:lead.phone,action:error?'invalid':duplicate?'merge':'create',error};
      });
      return res.json({dry_run:true,headers:Object.keys(rows[0]),mapping:keyMap,total:rows.length,preview,invalid:preview.filter(r=>r.error).length,duplicates:preview.filter(r=>r.action==='merge').length});
    }
    if (invalidPhones.length && !skipInvalid) {
      return res.status(422).json({
        error: `${invalidPhones.length} row${invalidPhones.length === 1 ? ' has' : 's have'} an invalid phone number, so nothing was imported. Fix them in your file, or choose to skip them and import the rest.`,
        code: 'INVALID_PHONES', can_skip: true, invalid_count: invalidPhones.length, errors: invalidPhones.slice(0, 100),
      });
    }

    let inserted = 0, skipped = 0, duplicates = 0, invalid = 0;
    const errors = [];
    const skipReasons = [];
    const preview = [];

    const addSkip = (row, name, reason) => {
      skipped++;
      skipReasons.push({ row, name: name || '', reason });
    };

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowNumber = i + 2;
      const lead = {};
      for (const [rawKey, field] of Object.entries(keyMap)) {
        lead[field] = String(row[rawKey] ?? '').trim();
      }

      // Require at least name
      if (!lead.name) {
        invalid++; addSkip(rowNumber, '', 'Missing name');
        if (dryRun && preview.length < 100) preview.push({ row: rowNumber, name: '', phone: '', error: 'Missing name' });
        continue;
      }

      { const checked = checkPhoneCell(lead.phone, country);
        if (checked.error) { invalid++; errors.push({ row: rowNumber, name: lead.name, phone: String(lead.phone ?? ''), error: checked.hint }); addSkip(rowNumber, lead.name, checked.hint); continue; }
        lead.phone = checked.phone; }

      // Validate/default stage — matched case-insensitively, stored with the
      // tenant's actual casing for that stage.
      const stageInput = (lead.stage || '').toLowerCase().trim();
      lead.stage = stageByLower.get(stageInput) || stageByLower.get('new') || [...stageByLower.values()][0] || 'New';

      // Parse deal value
      const dv = parseFloat(String(lead.deal_value).replace(/[^0-9.]/g, ''));
      lead.deal_value = isNaN(dv) ? null : dv;


      try {
        // A consent column (yes / true / 1 / y) records a WhatsApp opt-in with source "import".
        const { whatsapp_opt_in: consentCell, ...leadFields } = lead;
        const consent = /^(y|yes|true|1|opted[ _-]?in|agreed)$/i.test(String(consentCell ?? '').trim());
        const result = await ingestLead(req.tenantId, {
          ...leadFields, source: lead.source || 'import', location: lead.city || null,
          ...(consent ? { whatsapp_opt_in_at: new Date(), whatsapp_opt_in_source: 'import' } : {}),
          lead_date: lead.lead_date || new Date(), deal_value: lead.deal_value || 0,
        }, { actorId: req.user.id });
        if (!result.duplicate) inserted++;
        else addSkip(rowNumber, lead.name, `Duplicate submission attached to ${result.lead.lead_number}`);
      } catch (e) {
        errors.push({ row: rowNumber, name: lead.name, error: e.message });
        skipped++;
      }
    }

    if (dryRun) {
      return res.json({ headers, mapping: keyMap, total: rows.length, duplicates, invalid, preview });
    }

    res.json({
      message: `Import complete: ${inserted} leads added, ${skipped} skipped.`,
      inserted,
      skipped,
      invalid,
      errors: errors.slice(0, 50),
      skip_reasons: skipReasons.slice(0, 50),
    });
  } catch (error) {
    console.error('Import leads error:', error);
    res.status(500).json({ error: error.message || 'Import failed.' });
  }
};

// GET /api/leads/export — download all matching leads as CSV
const exportLeads = async (req, res) => {
  try {
    const rows=[];let page=1,total=Infinity;
    while(rows.length<total) {
      let data,code=200;
      await getLeads({...req,query:{...req.query,page,limit:1000}}, {status(c){code=c;return this;},json(d){data=d;}});
      if(code!==200)return res.status(code).json(data);
      const leads=data.leads || [];total=Number(data.pagination?.total)||0;
      rows.push(...leads);if(!leads.length)break;page++;
    }
    const fields=['name','phone','email','location','source','stage','lead_status','lead_score','assigned_to_name','deal_value','notes','lost_reason','created_at','last_contacted_at'];
    const esc=v=>'"'+String(v instanceof Date ? v.toISOString() : v??'').replace(/^[=+@-]/,"'$&").replace(/"/g,'""')+'"';
    res.setHeader('Content-Type','text/csv; charset=utf-8');
    res.setHeader('Content-Disposition','attachment; filename="leads_export.csv"');
    res.send([fields.join(','),...rows.map(r=>fields.map(f=>esc(r[f])).join(','))].join('\r\n'));
  } catch(error) {console.error('Export leads:',error.message);res.status(500).json({error:'Export failed.'});}
};

module.exports = { timezonePreview, getLeads, getLead, createLead, checkDuplicatePhone, updateLead, deleteLead, addNote, addFollowup, getStages, getTodayFollowups, bulkUpdate, bulkDelete, getDuplicateLeads, mergeDuplicateLeads, importLeads, getImportTemplate, getLeadStats, exportLeads, logCallClick, markContacted };
