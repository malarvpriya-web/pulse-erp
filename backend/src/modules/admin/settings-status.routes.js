import express from 'express';
import { canManageRecruitmentSetup } from '../recruitment/requisitionAccess.js';
import { normalizeRecruitmentSettings } from '../recruitment/recruitmentSettings.js';
import pool from '../../config/db.js';
import { companyOf } from '../../shared/scope.js';
import { requirePermission, can } from '../../middlewares/auth.middleware.js';
import { logAudit } from '../../services/AuditService.js';
import {
  INTEGRATION_FIELDS, validateFields, saveConfig, readStored, maskSecrets, resolveStatus,
} from '../integrations/integrationConfig.js';
import { normalizeForSave, normalizePayrollSettings, validatePayCycle } from '../payroll/payrollSettings.js';
import { getPlanningSettings, updatePlanningSettings } from '../inventory/services/inventoryPlanning.service.js';

/**
 * ── Inventory: the ABC thresholds live in ONE place ──────────────────────────
 *
 * Inventory Settings shows "ABC — A/B Class Cutoff (%)" and used to save them
 * into this module's company_settings blob as abc_a_threshold / abc_b_threshold.
 * Nothing read them: the classification engine reads
 * inventory_planning_settings.abc_a/b_threshold_pct. A company could type 80/95
 * here, see it saved, and keep being classified at 70/90.
 *
 * inventory_planning_settings is the single source. On GET those two fields are
 * answered FROM it, so the form shows what the engine uses; on POST they are
 * validated and written TO it in the same transaction as the rest of the blob,
 * and are not stored in the blob again. A company's old unapplied blob values
 * are not adopted silently — they stay in the blob, untouched, until the next
 * save from this screen (where the user saves the values they are shown), and
 * GET /inventory/planning/settings reports them under legacy_inventory_settings.
 */
const INVENTORY_THRESHOLD_FIELDS = {
  abc_a_threshold: 'abc_a_threshold_pct',
  abc_b_threshold: 'abc_b_threshold_pct',
};

async function overlayInventoryThresholds(settings, companyId) {
  if (companyId == null) return settings;
  const ps = await getPlanningSettings(companyId);
  const out = { ...settings };
  for (const [blobKey, col] of Object.entries(INVENTORY_THRESHOLD_FIELDS)) out[blobKey] = Number(ps[col]);
  return out;
}

/**
 * Payroll settings that only payroll_statutory_config:edit may change (PC-01 Q3):
 * the CTC-mode switch and the statutory switches — jurisdiction, PT local body,
 * PF / ESI / PT on-off. Compared after normalisation (both key families), plus
 * the Setup Wizard's raw PT state, which the release gate checks against
 * statutory_state. Returns the keys whose value would change.
 */
export const STATUTORY_PAYROLL_KEYS = ['ctc_mode', 'statutory_state', 'pt_local_body', 'pt_local_body_name',
  'pf_enabled', 'esi_enabled', 'professional_tax'];
export function changedStatutoryPayrollKeys(before, after) {
  const b = normalizePayrollSettings(before || {}).settings;
  const a = normalizePayrollSettings(after || {}).settings;
  const changed = STATUTORY_PAYROLL_KEYS.filter(k => JSON.stringify(b[k] ?? null) !== JSON.stringify(a[k] ?? null));
  if (JSON.stringify(before?.pt?.state ?? null) !== JSON.stringify(after?.pt?.state ?? null)) changed.push('pt.state');
  return changed;
}

async function saveInventorySettings(req, res, oldSettings) {
  const cid = companyOf(req);
  const body = { ...(req.body || {}) };
  const patch = {};
  for (const [blobKey, col] of Object.entries(INVENTORY_THRESHOLD_FIELDS)) {
    if (body[blobKey] !== undefined) patch[col] = body[blobKey];
    delete body[blobKey];
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const before = await getPlanningSettings(cid, client);
    const after = await updatePlanningSettings(cid, patch, client);
    await client.query(
      `INSERT INTO company_settings (company_id, module, settings, updated_at)
       VALUES ($1, 'inventory', $2::JSONB, NOW())
       ON CONFLICT (company_id, module)
       DO UPDATE SET settings = EXCLUDED.settings, updated_at = NOW()`,
      [cid, JSON.stringify(body)]);
    await client.query('COMMIT');
    // Both records explicitly: logAudit marks the request as audited, which
    // stands auditMutations down, so the blob would otherwise go unrecorded.
    const userId = req.user?.userId ?? req.user?.id;
    logAudit({ userId, module: 'settings', recordId: cid, recordType: 'company_settings:inventory',
               action: 'update', oldData: oldSettings, newData: body, req, company_id: cid });
    if (Object.keys(patch).length) {
      logAudit({ userId, module: 'inventory', recordId: cid,
                 recordType: 'inventory_planning_settings', action: 'update',
                 oldData: before, newData: after, req, company_id: cid });
    }
    return res.json({ success: true });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.status === 400) {
      return res.status(400).json({ success: false, message: err.message, errors: err.errors });
    }
    return res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
}

const router = express.Router();

/**
 * ── PULSE-01 follow-up: gating `/settings/:module` ───────────────────────────
 *
 * `GET` and `POST /settings/:module` were mounted with `verifyToken` alone. POST
 * is a GENERIC arbitrary-JSON writer over `company_settings` for ANY module name
 * — finance, payroll, compliance, servicedesk (which also rewrites
 * `sla_policies`) — so every authenticated user could rewrite every module's
 * configuration for their tenant. Reported as remaining risk 1 of the PULSE-01
 * remediation and closed here.
 *
 * THE GATE IS THE MATRIX ITSELF. The settings key IS a permission module for all
 * but three keys, so `requirePermission(key, action)` is the natural gate:
 * reading `/settings/projects` needs `projects:view`, writing it needs
 * `projects:edit`. Two consequences worth stating, because both are deliberate:
 *
 *  - An UNKNOWN settings key maps to a module with no `role_permissions` rows,
 *    and `requirePermission` fails CLOSED on that (PERMISSION_NOT_CONFIGURED).
 *    So a made-up module name is a 403 without needing its own check, and the
 *    gate cannot drift out of date as modules are added.
 *  - Gating the READS is safe: every frontend caller of these endpoints
 *    (`KanbanBoard`, `ResourceManagement`, `PayslipGenerator`,
 *    `useRecruitmentSettings`, `PerformanceSettings`, `ComplianceSettings`)
 *    already `.catch()`es and falls back to a default, so a user without the
 *    module permission gets the default rather than a broken page — verified
 *    before this gate was added, not assumed.
 */
const SETTINGS_KEY_ALIAS = {
  // Settings keys that are NOT themselves permission modules.
  company:          'company_profile',
  'setup-progress': 'settings',
  // Finance → Tax & Compliance → Settings (GST/TDS due days, alerts). It used
  // to save under 'compliance' — the QC/ISO module the Finance role holds no
  // grant on — so Finance could neither load nor save its own tax settings.
  tax_compliance:   'finance_settings',
  // Finance → Settings (2 Dec 26, Finance review): changing a Finance setting is
  // its own permission — super admin by default, granted per role in Finance →
  // Settings → "Who can do what in Finance". It used to be finance:edit, which
  // the accounts executive holds.
  finance:          'finance_settings',
  // Integration credentials are admin-level, exactly as the real integration
  // config API treats them. See the handlers below — this key does not reach
  // company_settings at all any more.
  integrations:     'admin',
};

// Keys owned by a dedicated, validating endpoint. The generic writer would let
// anyone with the matching permission (or PERMISSION_FAIL_OPEN) forge them —
// for loan_gl_mapping that includes Finance's approval stamp.
const RESERVED_SETTINGS_KEYS = {
  loan_gl_mapping: 'Loan account mapping is set by Finance at /finance/accounting/loan-gl-mapping',
  payment_gl_mapping: 'Payment account mapping is set by Finance at /finance/accounting/payment-gl-mapping',
};

const settingsGate = (action) => (req, res, next) => {
  const key = String(req.params.module ?? '');
  if (action !== 'view' && RESERVED_SETTINGS_KEYS[key]) {
    return res.status(403).json({ error: 'Forbidden', code: 'SETTINGS_KEY_RESERVED', message: RESERVED_SETTINGS_KEYS[key] });
  }
  const permissionModule = SETTINGS_KEY_ALIAS[key] ?? key;
  // Recruitment set-up is HR's: a department head can read it but not change
  // it (owner decision 2026-11-18, recruitment/requisitionAccess.js).
  if (action !== 'view' && key === 'recruitment') {
    return requirePermission(permissionModule, action)(req, res, async (err) => {
      if (err) return next(err);
      try {
        if (!(await canManageRecruitmentSetup(req))) {
          return res.status(403).json({ error: 'Recruitment settings are managed by HR.', code: 'RECRUITMENT_SETUP_HR_ONLY' });
        }
        return next();
      } catch (e) { return next(e); }
    });
  }
  return requirePermission(permissionModule, action)(req, res, next);
};

/**
 * ── `/settings/integrations` was a PLAINTEXT credential sink ─────────────────
 *
 * `SetupWizard.jsx` collects real secrets in its Integrations step —
 * `razorpay.key_secret`, `whatsapp.api_key`, `sendgrid.api_key`,
 * `zoho_sign.client_secret`, `aws_s3.secret_key` — and POSTed them here, where
 * the generic handler wrote them into `company_settings.settings`, a plain
 * **JSONB** column with no encryption. `GET /settings/integrations` then read
 * them back UNMASKED to any authenticated caller. That is a worse disclosure
 * than the endpoint PULSE-01 was raised against, which at least masked.
 *
 * The wizard keeps working, but its payload is now translated into the real
 * per-tenant AES-256-GCM store (`company_integrations`) through the same
 * allowlist and validators as `PUT /integrations/config/:key`. The shapes differ
 * (`whatsapp.api_key` vs `WHATSAPP_TOKEN`), so the translation is explicit.
 *
 * ⚠ `aws_s3` IS DELIBERATELY REFUSED. `AWS_S3_*` and `BACKUP_S3_BUCKET` are read
 * by `StorageService.js` and `backup.cron.js` — process-level infrastructure with
 * no tenant, and the backup destination for the whole deployment. A tenant admin
 * must not be able to set them, so the wizard was asking for something it had no
 * business collecting. The refusal is REPORTED in the response (`rejected[]`),
 * never silent: a dropped credential field that answers 200 reads as saved.
 */
const WIZARD_TO_INTEGRATION = {
  whatsapp:  { key: 'whatsapp',   fields: { api_key: 'WHATSAPP_TOKEN', phone_number_id: 'WHATSAPP_PHONE_ID' } },
  sendgrid:  { key: 'sendgrid',   fields: { api_key: 'SENDGRID_API_KEY', from_email: 'SENDGRID_FROM_EMAIL' } },
  razorpay:  { key: 'razorpay',   fields: { key_id: 'RAZORPAY_KEY_ID', key_secret: 'RAZORPAY_KEY_SECRET' } },
  // host + port compose one URL; handled specially below.
  tally:     { key: 'tally',      fields: { company: 'TALLY_COMPANY' }, composeUrl: true },
};

const INFRASTRUCTURE_PROVIDERS = {
  aws_s3: 'S3 storage and backup destinations are deployment-level infrastructure, ' +
          'configured by an operator in the server environment. They are not tenant settings.',
};

async function safeCount(sql, params = []) {
  try {
    const r = await pool.query(sql, params);
    return parseInt(r.rows[0]?.count ?? 0, 10);
  } catch {
    return 0;
  }
}

async function safeRow(sql, params = []) {
  try {
    const r = await pool.query(sql, params);
    return r.rows[0] ?? null;
  } catch {
    return null;
  }
}

function pct(done, total) {
  return total === 0 ? 0 : Math.round((done / total) * 100);
}

// GET /settings/status  — per-domain completion percentages from real table data
router.get('/status', async (req, res) => {
  try {
    const [
      deptCount,
      userCount,
      salaryCount,
      leaveCount,
      attendancePolCount,
      attendanceGenCount,
      attendanceGeoCount,
      workflowCount,
      financeSettingsCount,
      coaCount,
      bankCount,
    ] = await Promise.all([
      safeCount(`SELECT COUNT(*) FROM master_departments WHERE is_active = true`),
      safeCount(`SELECT COUNT(*) FROM users WHERE is_active = true AND LOWER(role) != 'super_admin'`),
      safeCount(`SELECT COUNT(*) FROM salary_structures`),
      safeCount(`SELECT COUNT(*) FROM leave_types WHERE is_active = true AND deleted_at IS NULL`),
      safeCount(`SELECT COUNT(*) FROM attendance_policies WHERE is_active = true`),
      safeCount(`SELECT COUNT(*) FROM attendance_general_settings`),
      safeCount(`SELECT COUNT(*) FROM attendance_geo_rules WHERE is_active = true`),
      safeCount(`SELECT COUNT(*) FROM workflow_templates`),
      safeCount(`SELECT COUNT(*) FROM company_settings WHERE module = 'finance'`),
      safeCount(`SELECT COUNT(*) FROM chart_of_accounts`),
      safeCount(`SELECT COUNT(*) FROM bank_accounts`),
    ]);

    // Company profile completeness: needs GSTIN + address + state
    const company = await safeRow(
      `SELECT gstin, address, state FROM companies ORDER BY id LIMIT 1`
    );
    const companyProfileComplete = !!(company?.gstin && company?.address && company?.state);

    // Finance GST correctness: the GSTIN's state prefix must match the company's
    // state code. (It compared a place_of_supply_state copy in the finance
    // settings blob, which nothing used for tax — removed 2 Dec 26.)
    const gstRow = await safeRow(`SELECT gstin, state_code FROM companies ORDER BY id LIMIT 1`);
    const gstStateCorrect = !!(gstRow?.gstin && gstRow?.state_code
      && String(gstRow.gstin).slice(0, 2) === String(gstRow.state_code).padStart(2, '0'));
    void financeSettingsCount;

    // ── Domain 1: Company & Organization ──────────────────────────────────────
    // Check 1: company profile complete (GSTIN + address + state filled)
    // Check 2: org structure exists (at least one department created)
    const companyChecks = [companyProfileComplete, deptCount > 0];
    const companyDone   = companyChecks.filter(Boolean).length;

    // ── Domain 2: People & HR ─────────────────────────────────────────────────
    const hrChecks = [
      userCount > 0,
      salaryCount > 0,
      leaveCount > 0,
      attendancePolCount > 0,
      attendanceGenCount > 0,
    ];
    const hrDone = hrChecks.filter(Boolean).length;

    // ── Domain 3: Finance & Tax ───────────────────────────────────────────────
    // Check 1: Finance settings saved with correct GST state (not Maharashtra when company is Karnataka)
    // Check 2: Chart of accounts seeded
    // Check 3: Bank accounts configured
    const finChecks = [gstStateCorrect, coaCount > 0, bankCount > 0];
    const finDone   = finChecks.filter(Boolean).length;

    // ── Domain 4: Operations & Workflow ───────────────────────────────────────
    const opsChecks = [workflowCount > 0, attendancePolCount > 0];
    const opsDone   = opsChecks.filter(Boolean).length;

    // ── Domain 5: Integrations & Security ────────────────────────────────────
    const intChecks = [attendanceGeoCount > 0, attendanceGenCount > 0];
    const intDone   = intChecks.filter(Boolean).length;

    // ── Domain 6: User Preferences ───────────────────────────────────────────
    // Always partially configured (profile exists for every logged-in user)
    const prefDone  = 1;
    const prefTotal = 2;

    const domains = {
      company:      { pct: pct(companyDone, companyChecks.length), configured: companyDone, total: companyChecks.length },
      people_hr:    { pct: pct(hrDone, hrChecks.length),           configured: hrDone,      total: hrChecks.length },
      finance_tax:  { pct: pct(finDone, finChecks.length),         configured: finDone,     total: finChecks.length },
      operations:   { pct: pct(opsDone, opsChecks.length),         configured: opsDone,     total: opsChecks.length },
      integrations: { pct: pct(intDone, intChecks.length),         configured: intDone,     total: intChecks.length },
      preferences:  { pct: pct(prefDone, prefTotal),               configured: prefDone,    total: prefTotal },
    };

    const overall = Math.round(
      Object.values(domains).reduce((sum, d) => sum + d.pct, 0) / Object.keys(domains).length
    );

    res.json({ domains, overall });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /settings/setup-progress — DB-authoritative wizard state (used by AuthContext)
// Reads system_wizard table directly so every browser/device sees the same truth.
router.get('/setup-progress', async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT dismissed, completed FROM system_wizard WHERE id = 1`
    );
    const row = r.rows[0] || { dismissed: false, completed: false };
    res.json({
      needsSetup: !row.dismissed && !row.completed,
      dismissed:  row.dismissed,
      completed:  row.completed,
    });
  } catch {
    // Return safe default — do not block login on DB hiccup
    res.json({ needsSetup: false, dismissed: false, completed: false });
  }
});

// ⚠ Express matches in definition order, so these two literal /tally routes
// MUST stay above the /:module handlers below. When they sat after them,
// /:module swallowed both: GET returned {} from company_settings instead of
// the tally_config row, and POST wrote the Tally form into company_settings,
// so the integration (which reads tally_config) never saw a saved config.
/* ── GET /settings/tally — retrieve saved Tally config for the company ── */
/**
 * Read gate is `settings:view`, NOT `admin:view`, deliberately. The Tally page
 * sits under the Settings nav group, whose key grants view to finance_manager and
 * hr_manager as well as admin — and `admin:view` is admin/super_admin only, so
 * gating the READ on it would 403 exactly the finance role this page exists for
 * and show them an empty form. tally_config holds no credential (a gateway URL, a
 * company name and sync toggles), so viewing it at that level is appropriate. The
 * WRITE below is `admin:edit`.
 */
router.get('/tally', requirePermission('settings', 'view'), async (req, res) => {
  try {
    const company_id = companyOf(req);
    const row = await safeRow(`SELECT * FROM tally_config WHERE company_id = $1`, [company_id]);
    res.json({
      tally_url:    row?.tally_url    || process.env.TALLY_GATEWAY_URL || 'http://localhost:9000',
      company_name: row?.company_name || '',
      fy_start:     row?.fy_start     || null,
      fy_end:       row?.fy_end       || null,
      sync_ledgers:  row?.sync_ledgers  ?? true,
      sync_invoices: row?.sync_invoices ?? true,
      sync_payments: row?.sync_payments ?? true,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ── POST /settings/tally — save Tally config scoped by company_id ── */
/**
 * ⚠ THIS IS AN ALIAS. `PUT /api/v1/integrations/tally/config` writes the same
 * `tally_config` row. Found during the PULSE-01 alternate-path sweep, where it was
 * mounted with `verifyToken` alone — so gating only the integrations copy would
 * have left any authenticated employee able to repoint the tenant's outbound
 * Tally gateway through here instead. The gate and the URL validator are
 * deliberately IDENTICAL to the other path's; if you change one, change both.
 */
router.post('/tally', requirePermission('admin', 'edit'), async (req, res) => {
  try {
    const { tally_url, company, company_name, fy_start, fy_end, sync_ledgers, sync_invoices, sync_payments } = req.body;
    const company_id = companyOf(req);

    if (tally_url) {
      const problem = INTEGRATION_FIELDS.tally.TALLY_GATEWAY_URL.validate(String(tally_url).trim());
      if (problem) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_VALUE',
          message: `Tally gateway URL ${problem}.`,
        });
      }
    }

    await pool.query(`
      INSERT INTO tally_config
        (company_id, tally_url, company_name, fy_start, fy_end, sync_ledgers, sync_invoices, sync_payments, updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
      ON CONFLICT (company_id) DO UPDATE SET
        tally_url     = EXCLUDED.tally_url,
        company_name  = EXCLUDED.company_name,
        fy_start      = EXCLUDED.fy_start,
        fy_end        = EXCLUDED.fy_end,
        sync_ledgers  = EXCLUDED.sync_ledgers,
        sync_invoices = EXCLUDED.sync_invoices,
        sync_payments = EXCLUDED.sync_payments,
        updated_at    = NOW()
    `, [
      company_id,
      tally_url    || 'http://localhost:9000',
      company_name || company || null,
      fy_start     || null,
      fy_end       || null,
      sync_ledgers  ?? true,
      sync_invoices ?? true,
      sync_payments ?? true,
    ]);

    res.json({ success: true, message: 'Tally configuration saved' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /settings/integrations — the wizard's view of integration config.
 *
 * Reads the ENCRYPTED per-tenant store and returns the wizard's own field shape
 * with every secret replaced by '***'. The wizard only uses these values to set
 * its `configured` flags (`!!(data.whatsapp?.api_key)`), and '***' is truthy, so
 * the flags stay correct without a secret leaving the server.
 */
async function sendWizardIntegrations(req, res) {
  const cid = companyOf(req);
  try {
    const out = {};
    // Sequential: five small indexed lookups. Promise.all would take five pool
    // connections for a wizard page-load — see the budget note in vitest.config.js.
    for (const [wizardKey, spec] of Object.entries(WIZARD_TO_INTEGRATION)) {
      const masked = maskSecrets(spec.key, await readStored(cid, spec.key));
      const block = {};
      for (const [wizardField, allowField] of Object.entries(spec.fields)) {
        if (masked[allowField] != null) block[wizardField] = masked[allowField];
      }
      if (spec.composeUrl && masked.TALLY_GATEWAY_URL) {
        try {
          const u = new URL(masked.TALLY_GATEWAY_URL);
          // ⚠ THE SCHEME AND THE ABSENCE OF A PORT BOTH HAVE TO SURVIVE THIS.
          // Handing back a bare hostname plus a synthesised port made the wizard
          // post `{host: 'gw.test', port: '443'}`, which composed to
          // `http://gw.test:443` — an https gateway SILENTLY DOWNGRADED TO http on
          // the next save. Found by round-tripping this pair in review, not by a
          // test. So https is handed back scheme-and-all (the composer detects that
          // form) and the port is offered only when the stored URL carried one.
          block.host = u.protocol === 'https:' ? `https://${u.hostname}` : u.hostname;
          block.port = u.port || '';
        } catch { /* a stored value that will not parse is simply not offered back */ }
      }
      if (Object.keys(block).length) out[wizardKey] = block;
    }
    res.json(out);
  } catch (err) {
    console.error('[settings/integrations] read failed:', err.message);
    res.status(500).json({ error: 'Failed to load integration configuration' });
  }
}

/**
 * POST /settings/integrations — translate the wizard payload into the encrypted store.
 *
 * Returns `{ success, saved[], rejected[] }`. `rejected` is the honest half: a
 * provider this endpoint will not store (infrastructure), an unknown provider, or
 * a value that failed the shared validators. Nothing is dropped silently.
 */
async function saveWizardIntegrations(req, res) {
  const cid = companyOf(req);
  const body = req.body ?? {};
  const saved = [];
  const rejected = [];

  try {
    for (const [provider, raw] of Object.entries(body)) {
      if (INFRASTRUCTURE_PROVIDERS[provider]) {
        rejected.push({ provider, reason: INFRASTRUCTURE_PROVIDERS[provider] });
        continue;
      }
      const spec = WIZARD_TO_INTEGRATION[provider];
      if (!spec) {
        rejected.push({ provider, reason: 'Not a supported integration.' });
        continue;
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        rejected.push({ provider, reason: 'Expected an object of configuration values.' });
        continue;
      }

      // Translate wizard field names to allowlist field names. `configured` is a
      // UI flag the wizard sends back; it is not configuration.
      const fields = {};
      for (const [wizardField, value] of Object.entries(raw)) {
        if (wizardField === 'configured') continue;
        const allowField = spec.fields[wizardField];
        if (allowField) { fields[allowField] = value; continue; }
        if (spec.composeUrl && (wizardField === 'host' || wizardField === 'port')) continue; // handled below
        rejected.push({ provider, field: wizardField, reason: 'Not part of this integration.' });
      }

      if (spec.composeUrl) {
        const host = String(raw.host ?? '').trim();
        const port = String(raw.port ?? '').trim();
        // Only compose when a host was actually given; a bare port is not a URL.
        // A host that already carries a scheme KEEPS it — that is how an https
        // gateway survives the round trip (see sendWizardIntegrations).
        if (host) {
          const withScheme = /^https?:\/\//i.test(host) ? host : `http://${host}`;
          const trimmed = withScheme.replace(/\/+$/, '');
          fields.TALLY_GATEWAY_URL = port ? `${trimmed}:${port}` : trimmed;
        }
      }

      // Same allowlist and validators as PUT /integrations/config/:key. '***'
      // round-trips as "leave the stored value alone", which is what the masked
      // GET above hands back.
      const validation = validateFields(spec.key, fields);
      if (!validation.ok) {
        for (const bad of validation.invalid) rejected.push({ provider, field: bad.field, reason: bad.message });
        for (const unk of validation.unknown)  rejected.push({ provider, field: unk, reason: 'Not part of this integration.' });
        continue;
      }
      if (!Object.keys(validation.fields).length) continue;   // nothing new to store

      const { changedFields } = await saveConfig(cid, spec.key, validation.fields);
      saved.push({ provider, integration: spec.key, changed_fields: changedFields });
    }

    // Field NAMES only — never the values.
    logAudit({
      userId: req.user?.userId ?? null,
      module: 'admin',
      recordType: 'integration_config',
      recordId: 'setup-wizard',
      action: 'update',
      newData: { via: 'settings/integrations', company_id: cid, saved, rejected: rejected.map((r) => ({ provider: r.provider, field: r.field })) },
      req,
    });

    res.json({ success: true, saved, rejected });
  } catch (err) {
    console.error('[settings/integrations] save failed:', err.message);
    res.status(500).json({ error: 'Failed to save integration configuration' });
  }
}

// GET /settings/:module — read module settings.
//   no row saved yet  → 200 {}   (a genuinely empty configuration)
//   the read failed   → 500 SETTINGS_READ_FAILED
// The failure used to answer 200 {} as well, which a settings screen cannot
// tell from "never saved": it showed its defaults as the company's settings,
// and saving them overwrote the real ones (manual §200).
router.get('/:module', settingsGate('view'), async (req, res) => {
  const { module } = req.params;
  const cid = companyOf(req) ?? 0;

  // Integration credentials come from the encrypted per-tenant store, MASKED —
  // never from company_settings, which used to hold them in clear JSONB.
  if (module === 'integrations') return sendWizardIntegrations(req, res);

  try {
    const { rows } = await pool.query(
      `SELECT settings FROM company_settings WHERE company_id = $1 AND module = $2 LIMIT 1`,
      [cid, module]
    );
    const settings = rows[0]?.settings || {};
    if (module === 'inventory') return res.json(await overlayInventoryThresholds(settings, companyOf(req)));
    res.json(settings);
  } catch (err) {
    console.error(`[settings/${module}] read failed:`, err.message);
    res.status(500).json({ success: false, code: 'SETTINGS_READ_FAILED', message: 'Saved settings could not be read' });
  }
});

// POST /settings/:module — save module settings (upsert) + audit log
router.post('/:module', settingsGate('edit'), async (req, res) => {
  const { module } = req.params;
  const cid = companyOf(req) ?? 0;

  if (module === 'integrations') return saveWizardIntegrations(req, res);

  try {
    // Fetch old value for audit diff — and, for payroll, the blob the request
    // is merged onto (normalizeForSave keeps keys the request did not send).
    // A failed read used to be swallowed as "nothing saved", so the save went
    // ahead merged onto {} and dropped those keys. Now it fails the request
    // (outer catch → 500) and nothing is written.
    const { rows: existing } = await pool.query(
      `SELECT settings FROM company_settings WHERE company_id = $1 AND module = $2 LIMIT 1`,
      [cid, module]
    );
    const oldSettings = existing[0]?.settings ?? null;

    if (module === 'inventory' && companyOf(req) != null) return saveInventorySettings(req, res, oldSettings);

    // Payroll: two screens write this blob under different keys (Payroll
    // Settings vs Setup Wizard) and they had drifted — PT off on one, on in the
    // other. Write both key families with ONE value, and refuse a pay cycle
    // whose attendance cutoff falls on or after the pay day.
    let toSave = req.body;
    // Finance: lock_date belongs to Period Closing (periodClose.service.js
    // syncLockDate) — it is the end of the run of closed periods. The settings
    // form can no longer move it, so the two locks cannot disagree (1 Dec 26).
    //
    // Finance Settings rebuilt (2 Dec 26): the page offered ~40 keys and only
    // require_narration and gst_rounding were ever read by any code — the rest
    // (composition scheme, e-invoice, payroll auto-post, gateway KEY SECRETS in
    // clear JSONB, forex/Tally/bank-format switches, a second GSTIN/PAN/TAN…)
    // were saved and ignored, and several contradicted the switches that do
    // run things. Only the live keys are stored now; anything else is refused
    // by omission, never silently kept.
    if (module === 'finance') {
      const b = toSave && typeof toSave === 'object' ? toSave : {};
      const rounding = b.gst_rounding ?? oldSettings?.gst_rounding ?? 'round';
      if (!['round', 'floor', 'ceil', ''].includes(rounding)) {
        return res.status(422).json({ error: 'GST rounding must be round, floor or ceil' });
      }
      const narration = b.require_narration ?? oldSettings?.require_narration ?? false;
      toSave = {
        require_narration: narration === true || narration === 'true',
        gst_rounding: rounding || 'round',
        lock_date: oldSettings?.lock_date ?? '',
      };
    }
    // Tax & Compliance settings: only the keys the page offers, validated.
    // The due days drive the compliance calendar and the due-date alerts.
    if (module === 'tax_compliance') {
      const b = toSave || {};
      const day = (k, dflt) => {
        if (b[k] === undefined || b[k] === '' || b[k] === null) return dflt;
        const n = Number(b[k]);
        if (!Number.isInteger(n) || n < 1 || n > 28) throw Object.assign(new Error(`${k.replace(/_/g, ' ')} must be a day of the month from 1 to 28`), { status: 422 });
        return n;
      };
      try {
        const freq = b.gst_filing_frequency || 'Monthly';
        if (!['Monthly', 'Quarterly'].includes(freq)) return res.status(422).json({ error: 'Filing frequency must be Monthly or Quarterly' });
        toSave = {
          gst_filing_frequency: freq,
          gstr1_due_day:        day('gstr1_due_day', 11),
          gstr3b_due_day:       day('gstr3b_due_day', 20),
          tds_payment_due_day:  day('tds_payment_due_day', 7),
          einvoice_enabled:     !!b.einvoice_enabled,
          alert_gst_due:        !!b.alert_gst_due,
          alert_tds_due:        !!b.alert_tds_due,
        };
      } catch (e) {
        return res.status(e.status || 400).json({ error: e.message });
      }
    }
    if (module === 'payroll') {
      toSave = normalizeForSave(req.body, oldSettings || {});
      // PC-01 Q3 (04 Nov 26): the CTC switch and the statutory switches need
      // payroll_statutory_config:edit (admin, super_admin, payroll_admin), not
      // just payroll:edit. Compared on NORMALISED values, so the Setup Wizard's
      // key family (pt.enabled, pf.enabled, …) cannot route around it. Checked
      // before anything is written; other payroll settings are unaffected.
      const changed = changedStatutoryPayrollKeys(oldSettings || {}, toSave);
      if (changed.length && !(await can(req, 'payroll_statutory_config', 'edit'))) {
        return res.status(403).json({
          success: false, code: 'STATUTORY_CONFIG_PERMISSION', keys: changed,
          message: `Changing ${changed.join(', ')} needs the payroll statutory-configuration permission.`,
        });
      }
      const errors = validatePayCycle(normalizePayrollSettings(toSave).settings);
      if (errors.length) return res.status(400).json({ success: false, message: errors.join(' '), errors });
    }
    // Recruitment: merged onto the stored blob (Probation writes keys into it
    // too), dead keys dropped, numbers range-checked — recruitmentSettings.js.
    if (module === 'recruitment') {
      const { settings, errors } = normalizeRecruitmentSettings(req.body, oldSettings);
      if (errors.length) return res.status(400).json({ success: false, message: errors.join(' '), errors });
      toSave = settings;
    }

    await pool.query(
      `INSERT INTO company_settings (company_id, module, settings, updated_at)
       VALUES ($1, $2, $3::JSONB, NOW())
       ON CONFLICT (company_id, module)
       DO UPDATE SET settings = EXCLUDED.settings, updated_at = NOW()`,
      [cid, module, JSON.stringify(toSave)]
    );

    // Before-image for the audit trail. This used to INSERT into `audit_log`,
    // a table that does not exist, inside a swallowed .catch — so every
    // settings change (payroll pay day, PT, PF switches included) was recorded
    // by auditMutations WITHOUT the value it replaced. auditMutations writes
    // req._auditBefore as old_data (the captureBefore contract).
    req._auditBefore = oldSettings;

    // Sync SLA settings → sla_policies table so SLA Policies tab stays in-sync
    if (module === 'servicedesk') {
      const s = req.body;
      const priorities = [
        { priority: 'critical', name: 'Critical',  first_response_hours: Number(s.sla_response_critical) || 1,  resolution_hours: Number(s.sla_resolution_critical) || 4  },
        { priority: 'high',     name: 'High',       first_response_hours: Number(s.sla_response_high)     || 4,  resolution_hours: Number(s.sla_resolution_high)     || 24 },
        { priority: 'medium',   name: 'Medium',     first_response_hours: Number(s.sla_response_medium)   || 8,  resolution_hours: Number(s.sla_resolution_medium)   || 72 },
        { priority: 'low',      name: 'Low',        first_response_hours: Number(s.sla_response_low)      || 24, resolution_hours: Number(s.sla_resolution_low)      || 168 },
      ];
      const companyIdForSla = cid || null;
      for (const p of priorities) {
        pool.query(`
          WITH upd AS (
            UPDATE sla_policies
               SET name = $1, first_response_hours = $2, resolution_hours = $3
             WHERE ($4::int IS NULL OR company_id = $4)
               AND LOWER(priority) = LOWER($5)
             RETURNING id
          )
          INSERT INTO sla_policies (name, priority, first_response_hours, resolution_hours, escalation_hours, business_hours_only, company_id)
          SELECT $1, $5, $2, $3, 8, true, $4
          WHERE NOT EXISTS (SELECT 1 FROM upd)
        `, [p.name, p.first_response_hours, p.resolution_hours, companyIdForSla, p.priority]).catch(() => {});
      }
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
