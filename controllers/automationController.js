const { query, transaction } = require('../config/db');
const { validateSequence, mediaError } = require('../utils/automationPolicy');
const { classifyUpload, mediaPrefix } = require('../utils/sequenceMedia');
const { uploadToS3, getPresignedUrl } = require('../config/s3');
const { isSchemaError, schemaErrorMessage } = require('../utils/schemaErrors');
const validateTargets = async (client, tenantId, steps, ownId) => {
 for(const step of steps || [])for(const route of step.reply_routes || []){
  if(route.sequence_id === ownId || !(await client.query('SELECT id FROM automation_sequences WHERE id=$1 AND tenant_id=$2',[route.sequence_id,tenantId])).rows.length){const e=new Error('Reply route target must be another sequence in this workspace.');e.status=422;throw e;}
 }
};

// ── Sequences ────────────────────────────────────────────────────────────

const getSequences = async (req, res) => {
  try {
    // Per-sequence lead counts so the list can say "12 in it, 2 need attention" without a second request.
    //   enrolled_total  every lead ever enrolled      enrolled_active  still receiving messages (or waiting for a reply)
    //   with_errors     blocked, failed or uncertain  in_review        waiting for a person to look at a reply
    const result = await query(
      `WITH counts AS (
         SELECT sequence_id,
                COUNT(*) AS enrolled_total,
                COUNT(*) FILTER (WHERE status IN ('active','awaiting_reply')) AS enrolled_active,
                COUNT(*) FILTER (WHERE status IN ('blocked','failed','uncertain')) AS with_errors,
                COUNT(*) FILTER (WHERE status = 'human_review') AS in_review
         FROM automation_enrollments WHERE tenant_id = $1 GROUP BY sequence_id
       )
       SELECT s.*,
              COALESCE(c.enrolled_total, 0) AS enrolled_total, COALESCE(c.enrolled_active, 0) AS enrolled_active,
              COALESCE(c.with_errors, 0) AS with_errors, COALESCE(c.in_review, 0) AS in_review,
              COALESCE(json_agg(
                json_build_object(
                  'id', st.id, 'step_order', st.step_order, 'delay_minutes', st.delay_minutes,
                  'channel', st.channel, 'message', st.message, 'email_subject', st.email_subject,
                  'approved_template_name', st.approved_template_name,
                  'ai_generated', st.ai_generated, 'ai_instructions', st.ai_instructions,
                  'always_template',st.always_template,'template_language',st.template_language,
                  'media',COALESCE(to_jsonb(st)->'media','[]'::jsonb),
                  'business_hours_only',COALESCE(to_jsonb(st)->'business_hours_only','false'::jsonb),
                  'template_parameters',st.template_parameters,'reply_routes',st.reply_routes
                ) ORDER BY st.step_order
              ) FILTER (WHERE st.id IS NOT NULL), '[]') AS steps
       FROM automation_sequences s
       LEFT JOIN automation_sequence_steps st ON st.sequence_id = s.id
       LEFT JOIN counts c ON c.sequence_id = s.id
       WHERE s.tenant_id = $1
       GROUP BY s.id, c.enrolled_total, c.enrolled_active, c.with_errors, c.in_review
       ORDER BY s.created_at DESC`,
      [req.tenantId]
    );
    const n = (v) => parseInt(v, 10) || 0;
    res.json({ sequences: result.rows.map(r => ({ ...r, enrolled_total: n(r.enrolled_total), enrolled_active: n(r.enrolled_active), with_errors: n(r.with_errors), in_review: n(r.in_review) })) });
  } catch (e) { console.error(e); res.status(e.status || 500).json({ error: e.status ? e.message : 'Failed.' }); }
};

const stepsError = (body, tenantId) => validateSequence(body) || mediaError(body.steps, tenantId);

const saveSteps = async (client, tenantId, sequenceId, steps) => {
  await client.query('DELETE FROM automation_sequence_steps WHERE sequence_id = $1', [sequenceId]);
  for (let i = 0; i < (steps || []).length; i++) {
    const s = steps[i];
    await client.query(
      `INSERT INTO automation_sequence_steps (tenant_id, sequence_id, step_order, delay_minutes, channel, message, email_subject, approved_template_name, ai_generated, ai_instructions,always_template,template_language,template_parameters,reply_routes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        tenantId, sequenceId, i, s.delay_minutes || 0, s.channel || 'whatsapp', (s.message || '').trim(),
        s.email_subject || null, s.approved_template_name || null,
        s.ai_generated === true, s.ai_instructions?.trim() || null,
        !!s.always_template,s.template_language || null,JSON.stringify(s.template_parameters || []),JSON.stringify(s.reply_routes || []),
      ]
    );
    // Same idea for the business-hours flag: only a step that turns it on needs the column, so everything else keeps saving
    // before migration_step_business_hours.sql has been run.
    if (s.business_hours_only === true) {
      await client.query('UPDATE automation_sequence_steps SET business_hours_only = true WHERE sequence_id = $1 AND step_order = $2', [sequenceId, i]);
    }
    // Written on its own so sequences without files keep saving even before the media
    // migration has been run; a step that does carry a file reports the schema problem.
    if (s.media?.length) {
      const [m] = s.media;
      await client.query(
        'UPDATE automation_sequence_steps SET media = $1::jsonb WHERE sequence_id = $2 AND step_order = $3',
        [JSON.stringify([{ url: m.url, name: String(m.name).slice(0, 200), type: m.type, size: Number(m.size) || null, mime: m.mime || null }]), sequenceId, i]
      );
    }
  }
};

const createSequence = async (req, res) => {
  try {
    const { name, description, steps } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: 'Name is required.' });
    const stepErr = stepsError(req.body, req.tenantId);
    if (stepErr) return res.status(422).json({ error: stepErr });

    const sequenceId = await transaction(async (client) => {
      await validateTargets(client,req.tenantId,steps);
      const result = await client.query(
        `INSERT INTO automation_sequences (tenant_id, name, description,stop_conditions,is_active,max_followups) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [req.tenantId, name.trim(), description || null,JSON.stringify(req.body.stop_conditions || {on_reply:true,demo_booked:false,customer_converted:false}),req.body.is_active === true,req.body.max_followups ?? 30]
      );
      const id = result.rows[0].id;
      await saveSteps(client, req.tenantId, id, steps);
      return id;
    });

    res.status(201).json({ id: sequenceId });
  } catch (e) { console.error(e); if (isSchemaError(e)) return res.status(503).json({ error: schemaErrorMessage(e), code: 'MIGRATION_PENDING' }); res.status(e.status || 500).json({ error: e.status ? e.message : 'Failed.' }); }
};

const updateSequence = async (req, res) => {
  try {
    const { name, description, is_active, steps, max_followups } = req.body;
    const stepErr = steps !== undefined && stepsError(req.body, req.tenantId);
    if (max_followups !== undefined && (!Number.isInteger(max_followups) || max_followups < 1 || max_followups > 30)) return res.status(422).json({ error: 'Maximum follow-ups must be an integer from 1 to 30.' });
    if (req.body.stop_conditions && Object.entries(req.body.stop_conditions).some(([k,v])=>!['on_reply','demo_booked','customer_converted'].includes(k)||typeof v!=='boolean'))return res.status(422).json({error:'Invalid stop conditions.'});
    if (stepErr) return res.status(422).json({ error: stepErr });

    const owned = await query('SELECT id FROM automation_sequences WHERE id = $1 AND tenant_id = $2', [req.params.id, req.tenantId]);
    if (!owned.rows.length) return res.status(404).json({ error: 'Sequence not found.' });

    await transaction(async (client) => {
      await validateTargets(client,req.tenantId,steps,req.params.id);
      await client.query(
        `UPDATE automation_sequences
         SET name = COALESCE($1, name), description = COALESCE($2, description),
             is_active = COALESCE($3, is_active),stop_conditions=COALESCE($5::jsonb,stop_conditions),
             max_followups=COALESCE($6,max_followups), updated_at = NOW()
         WHERE id = $4`,
        [name ?? null, description ?? null, is_active ?? null, req.params.id,req.body.stop_conditions ? JSON.stringify(req.body.stop_conditions) : null,max_followups ?? null]
      );
      if (req.body.cancel_active_enrollments === true && is_active === false) {
        await client.query(`UPDATE automation_enrollments SET status='cancelled',cancelled_at=now(),cancelled_reason='manual_cancel',claim_token=NULL,claim_until=NULL,awaiting_step=NULL
          WHERE tenant_id=$1 AND sequence_id=$2 AND status IN ('active','blocked','failed','uncertain','human_review','awaiting_reply')`, [req.tenantId, req.params.id]);
      }
      if (steps !== undefined) await saveSteps(client, req.tenantId, req.params.id, steps);
    });

    res.json({ message: 'Saved.' });
  } catch (e) { console.error(e); if (isSchemaError(e)) return res.status(503).json({ error: schemaErrorMessage(e), code: 'MIGRATION_PENDING' }); res.status(e.status || 500).json({ error: e.status ? e.message : 'Failed.' }); }
};

const deleteSequence = async (req, res) => {
  try {
    const result = await query(
      'DELETE FROM automation_sequences WHERE id = $1 AND tenant_id = $2 RETURNING id',
      [req.params.id, req.tenantId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Sequence not found.' });
    res.json({ message: 'Deleted.' });
  } catch (e) { console.error(e); res.status(e.status || 500).json({ error: e.status ? e.message : 'Failed.' }); }
};

// ── Rules ────────────────────────────────────────────────────────────────

const getRules = async (req, res) => {
  try {
    const result = await query(
      `SELECT r.*, s.name AS sequence_name
       FROM automation_rules r
       JOIN automation_sequences s ON s.id = r.sequence_id
       WHERE r.tenant_id = $1
       ORDER BY r.created_at DESC`,
      [req.tenantId]
    );
    res.json({ rules: result.rows });
  } catch (e) { console.error(e); res.status(e.status || 500).json({ error: e.status ? e.message : 'Failed.' }); }
};

const TRIGGER_TYPES = ['new_lead', 'stage_change', 'campaign', 'lead_source', 'lead_status'];

const createRule = async (req, res) => {
  try {
    const { name, trigger_type, stage_name, campaign_id, source_value, status_value, sequence_id,product_interest,is_active } = req.body;
    if (!name?.trim() || !trigger_type || !sequence_id) {
      return res.status(400).json({ error: 'Name, trigger type and sequence are required.' });
    }
    if (!TRIGGER_TYPES.includes(trigger_type)) {
      return res.status(400).json({ error: 'Invalid trigger type.' });
    }
    if (trigger_type === 'stage_change' && !stage_name?.trim()) {
      return res.status(400).json({ error: 'Stage is required for a stage-change trigger.' });
    }
    if (trigger_type === 'campaign' && !campaign_id) {
      return res.status(400).json({ error: 'Campaign is required for a campaign trigger.' });
    }
    if (trigger_type === 'lead_source' && !source_value?.trim()) {
      return res.status(400).json({ error: 'Source is required for a lead-source trigger.' });
    }
    if (trigger_type === 'lead_status' && !status_value?.trim()) {
      return res.status(400).json({ error: 'Status is required for a lead-status trigger.' });
    }

    if(!(await query('SELECT id FROM automation_sequences WHERE id=$1 AND tenant_id=$2',[sequence_id,req.tenantId])).rows.length)return res.status(422).json({error:'Sequence must belong to this workspace.'});
    if(product_interest != null && (typeof product_interest!=='string'||product_interest.length>200))return res.status(422).json({error:'Invalid product filter.'});
    const result = await query(
      `INSERT INTO automation_rules (tenant_id, name, trigger_type, stage_name, campaign_id, source_value, status_value, sequence_id,product_interest,is_active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [
        req.tenantId, name.trim(), trigger_type,
        trigger_type === 'stage_change' ? stage_name.trim() : null,
        trigger_type === 'campaign' ? campaign_id : null,
        trigger_type === 'lead_source' ? source_value.trim() : null,
        trigger_type === 'lead_status' ? status_value.trim() : null,
        sequence_id,product_interest?.trim() || null,is_active === true,
      ]
    );
    res.status(201).json({ rule: result.rows[0] });
  } catch (e) { console.error(e); res.status(e.status || 500).json({ error: e.status ? e.message : 'Failed.' }); }
};

const updateRule = async (req, res) => {
  try {
    const { name, trigger_type, stage_name, campaign_id, source_value, status_value, sequence_id, is_active,product_interest } = req.body;
    if (trigger_type && !TRIGGER_TYPES.includes(trigger_type)) {
      return res.status(400).json({ error: 'Invalid trigger type.' });
    }

    if(sequence_id && !(await query('SELECT id FROM automation_sequences WHERE id=$1 AND tenant_id=$2',[sequence_id,req.tenantId])).rows.length)return res.status(422).json({error:'Sequence must belong to this workspace.'});
    if(product_interest != null && (typeof product_interest!=='string'||product_interest.length>200))return res.status(422).json({error:'Invalid product filter.'});
    const result = await query(
      `UPDATE automation_rules
       SET name = COALESCE($1, name), trigger_type = COALESCE($2, trigger_type),
           stage_name = CASE WHEN $2 IS NOT NULL AND $2 != 'stage_change' THEN NULL ELSE COALESCE($3, stage_name) END,
           campaign_id = CASE WHEN $2 IS NOT NULL AND $2 != 'campaign' THEN NULL ELSE COALESCE($4, campaign_id) END,
           source_value = CASE WHEN $2 IS NOT NULL AND $2 != 'lead_source' THEN NULL ELSE COALESCE($5, source_value) END,
           status_value = CASE WHEN $2 IS NOT NULL AND $2 != 'lead_status' THEN NULL ELSE COALESCE($6, status_value) END,
           sequence_id = COALESCE($7, sequence_id), is_active = COALESCE($8, is_active),product_interest=CASE WHEN $11::boolean THEN $12 ELSE product_interest END
       WHERE id = $9 AND tenant_id = $10 RETURNING *`,
      [
        name ?? null, trigger_type ?? null, stage_name ?? null, campaign_id ?? null,
        source_value ?? null, status_value ?? null,
        sequence_id ?? null, is_active ?? null, req.params.id, req.tenantId,product_interest !== undefined,product_interest?.trim() || null,
      ]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Rule not found.' });
    res.json({ rule: result.rows[0] });
  } catch (e) { console.error(e); res.status(e.status || 500).json({ error: e.status ? e.message : 'Failed.' }); }
};

const deleteRule = async (req, res) => {
  try {
    const result = await query(
      'DELETE FROM automation_rules WHERE id = $1 AND tenant_id = $2 RETURNING id',
      [req.params.id, req.tenantId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Rule not found.' });
    res.json({ message: 'Deleted.' });
  } catch (e) { console.error(e); res.status(e.status || 500).json({ error: e.status ? e.message : 'Failed.' }); }
};

// POST /api/automations/media (multipart "file") — stores a photo, document or video for a
// step to send. Returns the descriptor the step keeps: { url, name, type, size, mime }.
const uploadStepMedia = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Choose a file to upload.' });
    const name = String(req.file.originalname || 'file').normalize('NFC');
    const verdict = classifyUpload(name, req.file.size);
    if (verdict.error) return res.status(422).json({ error: verdict.error });
    const ext = (/\.[a-z0-9]+$/i.exec(name) || [''])[0].toLowerCase();
    const key = `${mediaPrefix(req.tenantId)}${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`;
    const url = await uploadToS3(req.file.buffer, key, verdict.mime);
    res.status(201).json({ url, name: name.slice(0, 200), type: verdict.type, size: req.file.size, mime: verdict.mime, preview_url: await getPresignedUrl(url, 3600) });
  } catch (e) { console.error('Step media upload:', e.message); res.status(500).json({ error: 'Upload failed. Please try again.' }); }
};

module.exports = {
  uploadStepMedia,
  getSequences, createSequence, updateSequence, deleteSequence,
  getRules, createRule, updateRule, deleteRule,
};
