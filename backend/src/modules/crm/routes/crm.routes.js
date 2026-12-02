import express from 'express';
import multer from 'multer';
import pool from '../../shared/db.js';
import leadsRepository from '../repositories/leads.repository.js';
import opportunitiesRepository from '../repositories/opportunities.repository.js';
import { requirePermission, allowRoles } from '../../../middlewares/auth.middleware.js';
import * as drive from '../../../services/googleDrive.service.js';
import { logAudit } from '../../../services/AuditService.js';
import path from 'path';
import fs from 'fs';
import { uploadFile, deleteFile, LOCAL_UPLOAD_DIR } from '../../../services/StorageService.js';
import { cleanPoints as cleanRdPoints, insertPoints as insertRdPoints, notifyRd } from '../../rd/rdInputs.routes.js';
import { companyOf, callerIdentity } from '../../../shared/scope.js';
import { nextProjectCode, nextLifecycleNumber } from '../../../shared/docNumber.js';
import { resolveAutoAssignee, resolveAssignment } from '../services/leadAssignment.service.js';
import { convertOpportunityToProject } from '../services/opportunityConversion.service.js';
import { ProjectSetupError, setupErrorBody } from '../../projects/services/projectCreation.service.js';
import notificationsRepository from '../../notifications/repositories/notifications.repository.js';
import { respondError } from '../../../shared/pgErrors.js';
import {
  sqlLeadConverted, sqlOpportunityWon, sqlOpportunityLost, sqlOpportunityOpen,
  sqlOpportunityClosed, sqlSalesOrderBooked, isIn, LEAD_CLOSED, canonicalState,
} from '../../../shared/statusSets.js';
import {
  resolveCustomer, resolveOrCreateContact, findLikelyDuplicates, normalizeOrgName,
} from '../services/customerIdentity.service.js';
import { mergeAccounts } from '../services/customerMerge.service.js';
import { validateOpportunity } from '../services/opportunityValidation.js';
import { dispatch as dispatchWorkflows } from '../../../services/workflowEngine.js';
import { validate as validateRules } from '../../../services/ValidationEngineService.js';
import { timelineFor, customerTimeline, TIMELINE_KEYS } from '../services/activityTimeline.service.js';
import { captureBefore } from '../../../middlewares/captureBefore.js';
import { toCsv } from '../../../shared/csv.js';
import { openTravelForOpportunity } from '../../travel/travel.routes.js';

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

// assigned_to on leads/opportunities FKs employees, not users — resolve to a login
// via users.employee_id (set on every login addEmployee auto-creates). NOT by
// company_email: that is an editable HR field, and matching on it routed an
// employee's notifications to whichever account held the address (2026-10-12).
async function resolveEmployeeUserId(employeeId) {
  if (!employeeId) return null;
  const { rows } = await pool.query(
    `SELECT u.id
       FROM employees e
       JOIN users u ON u.employee_id = e.id
      WHERE e.id = $1 AND u.is_active = true
      ORDER BY u.id
      LIMIT 1`,
    [employeeId]
  );
  return rows[0]?.id || null;
}

async function notifyAutoAssignment({ userId, referenceId, recordType, label }) {
  if (!userId) return;
  await notificationsRepository.create({
    user_id: userId,
    title: `New ${recordType} Assigned`,
    message: `${label} was auto-assigned to you.`,
    module_name: 'crm',
    reference_id: referenceId,
    notification_type: `${recordType.toLowerCase()}_auto_assigned`,
  });
}

// ── Accounts ──────────────────────────────────────────────────────────────────
router.get('/accounts', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const cid  = companyOf(req);
    const type = (req.query.type   || '').toLowerCase();
    const srch = (req.query.search || '').trim();

    // Aggregates come from correlated subqueries, NOT from joining both child
    // tables. Joining contacts AND opportunities to the same account row
    // multiplies the row set, and while COUNT(DISTINCT …) survived that, the
    // SUM did not — an account with 3 contacts and ₹2,00,000 of pipeline
    // reported ₹6,00,000 (audit C-09, reproduced live). Soft-deleted children
    // are excluded here too; the old joins counted them.
    const { rows } = await pool.query(
      `SELECT
         a.id,
         COALESCE(a.name, a.account_name) AS name,
         a.industry, a.account_type, a.phone, a.website,
         NULL::text AS city,
         a.annual_revenue, a.employees_count AS employee_count,
         (a.status = 'active') AS is_active, a.status, a.logo_url, a.created_at,
         a.party_id,
         (SELECT COUNT(*) FROM contacts c
           WHERE c.account_id = a.id AND c.deleted_at IS NULL)          AS contacts_count,
         (SELECT COUNT(*) FROM opportunities o
           WHERE o.account_id = a.id AND o.deleted_at IS NULL)          AS opportunities_count,
         (SELECT COALESCE(SUM(o.expected_value), 0) FROM opportunities o
           WHERE o.account_id = a.id AND o.deleted_at IS NULL
             AND ${sqlOpportunityOpen('o.stage')})                      AS open_pipeline_value
       FROM accounts a
       WHERE (a.deleted_at IS NULL)
         AND ($1::int IS NULL OR a.company_id = $1)
         AND ($2 = '' OR LOWER(a.account_type) = $2)
         AND ($3 = '' OR
              COALESCE(a.name, a.account_name) ILIKE '%' || $3 || '%' OR
              a.industry ILIKE '%' || $3 || '%')
       ORDER BY COALESCE(a.name, a.account_name) ASC`,
      [cid, type, srch]
    );
    res.json({ accounts: rows });
  } catch (error) { respondError(res, error); }
});

// ── Account stats ─────────────────────────────────────────────────────────────
router.get('/accounts/stats', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { rows } = await pool.query(
      `SELECT
         COUNT(*)                                                  AS total,
         COUNT(*) FILTER (WHERE LOWER(account_type)='customer')   AS customers,
         COUNT(*) FILTER (WHERE LOWER(account_type)='prospect')   AS prospects,
         COUNT(*) FILTER (WHERE LOWER(account_type)='partner')    AS partners,
         COUNT(*) FILTER (WHERE LOWER(account_type)='competitor') AS competitors,
         COUNT(*) FILTER (WHERE account_type IS NULL
           OR LOWER(account_type) NOT IN
             ('customer','prospect','partner','competitor'))       AS other,
         COALESCE(SUM(annual_revenue),0) AS total_revenue
       FROM accounts
       WHERE (deleted_at IS NULL)
         AND ($1::int IS NULL OR company_id = $1)`,
      [cid]
    );
    res.json(rows[0] || {});
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ── Account search for combobox autocomplete ──────────────────────────────────
router.get('/accounts/search', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const srch = (req.query.q || '').trim();
    const cid  = companyOf(req);
    const { rows } = await pool.query(
      `SELECT id,
              COALESCE(name, account_name) AS name,
              industry, account_type AS type
       FROM accounts
       WHERE (deleted_at IS NULL)
         AND ($1::int IS NULL OR company_id = $1)
         AND ($2 = '' OR COALESCE(name, account_name) ILIKE '%' || $2 || '%')
       ORDER BY COALESCE(name, account_name) ASC LIMIT 10`,
      [cid, srch]
    );
    res.json(rows);
  } catch (error) { respondError(res, error); }
});

// GET /accounts/duplicate-check?name=… — surfaces likely duplicates BEFORE the
// user commits, so near-matches are a conversation rather than a 409.
// MUST stay above `/accounts/:id`: Express matches in registration order, and a
// literal segment registered after a param route is unreachable (the same fault
// that made /opportunities/export 500 — audit C-13).
router.get('/accounts/duplicate-check', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const matches = await findLikelyDuplicates(pool, {
      name: req.query.name || '', company_id: companyOf(req),
      excludeId: req.query.exclude_id ? parseInt(req.query.exclude_id, 10) : null,
    });
    res.json({ duplicates: matches });
  } catch (error) { respondError(res, error); }
});

// POST /accounts/merge — fold a duplicate into a survivor.
// Deleting one of a duplicate pair loses its quotes, orders and invoices; this
// repoints every child reference across both id spaces first, then retires the
// loser with a soft delete (audit C-21 — no merge existed at all).
router.post('/accounts/merge', allowRoles('manager', 'admin', 'super_admin'), async (req, res) => {
  const client = await pool.connect();
  try {
    const { survivor_id, duplicate_id } = req.body;
    if (!survivor_id || !duplicate_id) {
      return res.status(400).json({ error: 'survivor_id and duplicate_id are required' });
    }
    const userId = req.user?.userId ?? req.user?.id ?? null;

    await client.query('BEGIN');
    const result = await mergeAccounts(client, {
      survivorAccountId: parseInt(survivor_id, 10),
      loserAccountId: parseInt(duplicate_id, 10),
      company_id: companyOf(req),
    });
    await client.query('COMMIT');

    logAudit({ userId, module: 'CRM', recordId: survivor_id, recordType: 'account', action: 'merge',
               oldData: { merged_account_id: duplicate_id, name: result.loser.account_name },
               newData: { moved: result.moved }, req });
    res.json({
      message: `Merged "${result.loser.account_name}" into "${result.survivor.account_name}"`,
      moved: result.moved,
      account: result.survivor,
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.status) return res.status(error.status).json({ error: error.message });
    respondError(res, error);
  } finally { client.release(); }
});

router.get('/accounts/:id', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { rows: accRows } = await pool.query(
      `SELECT a.*, COALESCE(a.name, a.account_name) AS name
       FROM accounts a
       WHERE a.id = $1 AND (a.deleted_at IS NULL)
         AND ($2::int IS NULL OR a.company_id = $2)`,
      [req.params.id, cid]
    );
    if (!accRows[0]) return res.status(404).json({ error: 'Account not found' });

    const [contactsRes, oppsRes, activitiesRes] = await Promise.allSettled([
      pool.query(`SELECT * FROM contacts WHERE account_id=$1 AND (deleted_at IS NULL) ORDER BY created_at DESC`, [req.params.id]),
      pool.query(`SELECT * FROM opportunities WHERE account_id=$1 AND (deleted_at IS NULL) ORDER BY created_at DESC`, [req.params.id]),
      pool.query(`SELECT * FROM crm_activities WHERE account_id=$1 ORDER BY created_at DESC LIMIT 30`, [req.params.id]).catch(() => ({ rows: [] })),
    ]);

    res.json({
      account:       accRows[0],
      contacts:      contactsRes.status === 'fulfilled'   ? contactsRes.value.rows   : [],
      opportunities: oppsRes.status === 'fulfilled'       ? oppsRes.value.rows       : [],
      activities:    activitiesRes.status === 'fulfilled' ? activitiesRes.value.rows : [],
    });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

router.post('/accounts', requirePermission('crm', 'add'), async (req, res) => {
  const client = await pool.connect();
  try {
    const cid = companyOf(req);
    const userId = req.user?.userId ?? req.user?.id ?? null;
    const { name, industry, website, phone, email, account_type,
            annual_revenue, employee_count, status, gstin } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: 'Account name is required' });

    await client.query('BEGIN');

    // Duplicate detection is now normalised, so "ABC Engineering Pvt Ltd",
    // "ABC Engineering Private Limited" and "ABC Engineering Pvt. Ltd." collide
    // instead of creating three accounts (audit C-23 — reproduced live). The old
    // check was exact-match only, and was skipped entirely when cid was null.
    const dup = await client.query(
      `SELECT id, COALESCE(name, account_name) AS name FROM accounts
        WHERE (company_id IS NOT DISTINCT FROM $1)
          AND crm_norm_name(COALESCE(name, account_name)) = crm_norm_name($2)
          AND deleted_at IS NULL
        LIMIT 1`,
      [cid, name.trim()]
    );
    if (dup.rowCount > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: `An account for this organisation already exists: "${dup.rows[0].name}"`,
        account_id: dup.rows[0].id,
      });
    }

    // Goes through the identity resolver so the account is born attached to a
    // canonical party — the invariant the audit found broken on 6 of 7 rows.
    const { party, account, createdParty } = await resolveCustomer(client, {
      name: name.trim(), company_id: cid,
      email: email || null, phone: phone || null,
      website: website || null, industry: industry || null,
      gstin: gstin || null, account_type: account_type || 'Customer',
    });

    // Attributes that live only on the CRM extension.
    const { rows } = await client.query(
      `UPDATE accounts
          SET annual_revenue  = COALESCE($1, annual_revenue),
              employees_count = COALESCE($2, employees_count),
              status          = COALESCE($3, status),
              updated_at      = NOW()
        WHERE id = $4
      RETURNING *, COALESCE(name, account_name) AS name`,
      [annual_revenue || null, employee_count || null, status || null, account.id]
    );

    await client.query('COMMIT');
    logAudit({ userId, module: 'CRM', recordId: account.id, recordType: 'account', action: 'create',
               newData: { name: party.name, party_id: party.id, party_created: createdParty }, req });
    res.status(201).json({ ...rows[0], party_id: party.id, party_code: party.party_code });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    respondError(res, error);
  } finally { client.release(); }
});


router.put('/accounts/:id', requirePermission('crm', 'edit'), captureBefore('accounts'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { name, industry, website, phone, email, city, account_type, annual_revenue, employee_count, status } = req.body;
    const { rows } = await pool.query(
      `UPDATE accounts
       SET name=$1, industry=$2, website=$3, phone=$4,
           email=$5, account_type=$6, annual_revenue=$7,
           employees_count=$8, status=$9, updated_at=NOW()
       WHERE id=$10 AND (deleted_at IS NULL)
         AND ($11::int IS NULL OR company_id=$11)
       RETURNING *, COALESCE(name, account_name) AS name`,
      [name||null, industry||null, website||null, phone||null,
       email||null, account_type||null,
       annual_revenue||null, employee_count||null,
       status||null, req.params.id, cid]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Account not found' });
    res.json(rows[0]);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

router.delete('/accounts/:id', requirePermission('crm', 'delete'), captureBefore('accounts'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { rows: deps } = await pool.query(
      `SELECT
         (SELECT COUNT(*) FROM contacts      WHERE account_id=$1 AND deleted_at IS NULL) AS contacts,
         (SELECT COUNT(*) FROM opportunities WHERE account_id=$1 AND deleted_at IS NULL) AS opps`,
      [req.params.id]
    );
    if (parseInt(deps[0]?.contacts) > 0 || parseInt(deps[0]?.opps) > 0) {
      return res.status(409).json({ error: 'Remove all contacts and opportunities before deleting this account' });
    }
    await pool.query(
      `UPDATE accounts SET deleted_at=NOW() WHERE id=$1 AND ($2::int IS NULL OR company_id=$2)`,
      [req.params.id, cid]
    );
    res.json({ message: 'Account deleted' });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ── Contacts ──────────────────────────────────────────────────────────────────
router.get('/contacts', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const cid    = companyOf(req);
    const search = (req.query.search || '').trim();
    const params = [cid, req.query.account_id || null, search];

    const { rows } = await pool.query(
      `SELECT
         c.id, c.first_name, c.last_name, c.title,
         c.designation, c.department, c.email, c.phone, c.mobile,
         c.linkedin, c.notes, c.is_primary, c.account_id, c.created_at,
         COALESCE(a.name, a.account_name) AS account_name
       FROM contacts c
       LEFT JOIN accounts a ON a.id = c.account_id
       WHERE c.deleted_at IS NULL
         AND ($1::int IS NULL OR c.company_id = $1)
         AND ($2::int IS NULL OR c.account_id = $2::int)
         AND ($3 = '' OR
              c.first_name  ILIKE '%' || $3 || '%' OR
              c.last_name   ILIKE '%' || $3 || '%' OR
              c.email       ILIKE '%' || $3 || '%' OR
              COALESCE(a.name, a.account_name) ILIKE '%' || $3 || '%')
       ORDER BY c.first_name ASC, c.last_name ASC`,
      params
    );
    res.json({ contacts: rows });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

router.get('/contacts/stats', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { rows } = await pool.query(
      `SELECT
         COUNT(*)                                      AS total,
         COUNT(*) FILTER (WHERE is_primary = true)    AS primary_contacts,
         COUNT(DISTINCT account_id)
           FILTER (WHERE account_id IS NOT NULL)       AS accounts_with_contacts
       FROM contacts
       WHERE deleted_at IS NULL
         AND ($1::int IS NULL OR company_id = $1)`,
      [cid]
    );
    res.json(rows[0] || {});
  } catch (error) { res.status(500).json({ error: error.message }); }
});

router.get('/contacts/:id', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { rows } = await pool.query(
      `SELECT c.*,
              COALESCE(a.name, a.account_name) AS account_name
       FROM contacts c
       LEFT JOIN accounts a ON a.id = c.account_id
       WHERE c.id = $1 AND c.deleted_at IS NULL
         AND ($2::int IS NULL OR c.company_id = $2)`,
      [req.params.id, cid]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Contact not found' });
    res.json(rows[0]);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

router.post('/contacts', requirePermission('crm', 'add'), async (req, res) => {
  const client = await pool.connect();
  try {
    const cid = companyOf(req);
    const {
      first_name, last_name, title, designation, department,
      email, phone, mobile, linkedin, notes, account_id, is_primary,
    } = req.body;

    if (!first_name?.trim()) return res.status(400).json({ error: 'first_name is required' });

    await client.query('BEGIN');

    if (is_primary && account_id) {
      await client.query(
        `UPDATE contacts SET is_primary = false
         WHERE account_id = $1 AND company_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL`,
        [account_id, cid]
      );
    }

    const full = `${first_name.trim()} ${(last_name || '').trim()}`.trim();

    // Pre-flight the duplicate so the caller gets a 409 naming the existing
    // person instead of a 500 carrying a raw Postgres constraint name (audit
    // C-24). The partial unique indexes on (company_id, email) and
    // (company_id, normalised mobile) remain the backstop against races.
    const digits = String(mobile ?? '').replace(/[^0-9]/g, '');
    const dupe = await client.query(
      `SELECT id, full_name, account_id FROM contacts
        WHERE deleted_at IS NULL
          AND (company_id IS NOT DISTINCT FROM $1)
          AND ( ($2::text IS NOT NULL AND $2 <> '' AND LOWER(email) = LOWER($2))
             OR ($3::text <> '' AND regexp_replace(COALESCE(mobile,''), '[^0-9]', '', 'g') = $3) )
        LIMIT 1`,
      [cid, email || null, digits]
    );
    if (dupe.rowCount > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: `This person already exists as "${dupe.rows[0].full_name}" — edit that contact or link it to this account instead.`,
        contact_id: dupe.rows[0].id,
        account_id: dupe.rows[0].account_id,
      });
    }

    const { rows } = await client.query(
      `INSERT INTO contacts
         (first_name, last_name, title, full_name, designation, department,
          email, phone, mobile, linkedin, notes, account_id, is_primary, company_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       RETURNING *`,
      [
        first_name.trim(), (last_name || '').trim(), title || null, full,
        designation || null, department || null,
        email || null, phone || null, mobile || null,
        linkedin || null, notes || null,
        account_id || null, is_primary ?? false, cid,
      ]
    );
    await client.query('COMMIT');
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'CRM', recordId: rows[0].id,
               recordType: 'contact', action: 'create', newData: { full_name: full, account_id }, req });
    res.status(201).json(rows[0]);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    respondError(res, error);
  } finally { client.release(); }
});

router.put('/contacts/:id', requirePermission('crm', 'edit'), captureBefore('contacts'), async (req, res) => {
  const client = await pool.connect();
  try {
    const cid = companyOf(req);
    const {
      first_name, last_name, title, designation, department,
      email, phone, mobile, linkedin, notes, account_id, is_primary,
    } = req.body;

    await client.query('BEGIN');

    if (is_primary && account_id) {
      await client.query(
        `UPDATE contacts SET is_primary = false
         WHERE account_id = $1 AND id <> $2
           AND company_id IS NOT DISTINCT FROM $3 AND deleted_at IS NULL`,
        [account_id, req.params.id, cid]
      );
    }

    const full = `${(first_name || '').trim()} ${(last_name || '').trim()}`.trim();
    const { rows } = await client.query(
      `UPDATE contacts
       SET first_name=$1, last_name=$2, title=$3, full_name=$4,
           designation=$5, department=$6, email=$7, phone=$8,
           mobile=$9, linkedin=$10, notes=$11,
           account_id=$12, is_primary=$13, updated_at=NOW()
       WHERE id=$14 AND deleted_at IS NULL
         AND ($15::int IS NULL OR company_id=$15)
       RETURNING *`,
      [
        (first_name || '').trim(), (last_name || '').trim(),
        title || null, full,
        designation || null, department || null,
        email || null, phone || null, mobile || null,
        linkedin || null, notes || null,
        account_id || null, is_primary ?? false,
        req.params.id, cid,
      ]
    );
    await client.query('COMMIT');
    if (!rows[0]) return res.status(404).json({ error: 'Contact not found' });
    res.json(rows[0]);
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally { client.release(); }
});

router.delete('/contacts/:id', requirePermission('crm', 'delete'), captureBefore('contacts'), async (req, res) => {
  try {
    const cid = companyOf(req);
    await pool.query(
      `UPDATE contacts SET deleted_at=NOW()
       WHERE id=$1 AND ($2::int IS NULL OR company_id=$2)`,
      [req.params.id, cid]
    );
    res.json({ message: 'Contact deleted' });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ── Leads ─────────────────────────────────────────────────────────────────────

router.get('/leads/stats', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const stats = await leadsRepository.getStats(companyOf(req));
    res.json({ data: stats });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/leads', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const leads = await leadsRepository.findAll({
      ...req.query,
      company_id: companyOf(req),
    });
    res.json(leads);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// IEM summary matrix — Count / Value / Estimate per bucket, plus conversion rate.
// Registered above '/leads/:id': Express matches in registration order, so any
// literal /leads/<word> route declared after the :id route is dead. That is
// exactly what had happened to /leads/export (see below).
router.get('/leads/summary', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const summary = await leadsRepository.getSummary(
      companyOf(req),
      { assigned_to: req.query.assigned_to, fy: req.query.fy }
    );
    res.json(summary);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Filter dropdown options for the IEM toolbar: owners, partners, zones, FYs.
// Only values that actually occur on an enquiry — an "all employees" list would
// let the user pick a name that filters the grid to empty.
router.get('/leads/filters', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);

    const [users, partners, zones, years] = await Promise.all([
      pool.query(
        `SELECT DISTINCT e.id, e.name
           FROM leads l
           JOIN employees e ON e.id = COALESCE(l.assigned_to, l.owner_id)
          WHERE l.deleted_at IS NULL
            AND ($1::int IS NULL OR l.company_id = $1)
            AND e.name IS NOT NULL
          ORDER BY e.name`, [cid]),
      // Partners are listed from the IPU master, not from what leads reference,
      // so a freshly created partner is selectable before it has any enquiry.
      // sales_partners is soft-deleted (migration 20260717000004), so an archived
      // partner must be excluded or it reappears in the filter.
      pool.query(
        `SELECT id, name, ipu_number FROM sales_partners
          WHERE ($1::int IS NULL OR company_id = $1)
            AND deleted_at IS NULL
            AND LOWER(COALESCE(status, 'active')) = 'active'
          ORDER BY name`, [cid]),
      pool.query(
        `SELECT DISTINCT zone FROM leads
          WHERE deleted_at IS NULL AND zone IS NOT NULL AND TRIM(zone) <> ''
            AND ($1::int IS NULL OR company_id = $1)
          ORDER BY zone`, [cid]),
      pool.query(
        `SELECT DISTINCT
                CASE WHEN EXTRACT(MONTH FROM created_at) >= 4
                     THEN EXTRACT(YEAR FROM created_at)::int
                     ELSE EXTRACT(YEAR FROM created_at)::int - 1 END AS fy
           FROM leads
          WHERE deleted_at IS NULL
            AND ($1::int IS NULL OR company_id = $1)
          ORDER BY fy DESC`, [cid]),
    ]);

    res.json({
      users:    users.rows,
      partners: partners.rows,
      zones:    zones.rows.map(r => r.zone),
      fiscal_years: years.rows.map(r => ({
        value: r.fy,
        label: `FY ${r.fy}-${String((r.fy + 1) % 100).padStart(2, '0')}`,
      })),
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// IEM grid export. Honours the same filters as the grid.
//
// This replaces the /leads/export handler that used to sit ~1300 lines below,
// after '/leads/:id'. Because Express matches routes in registration order, that
// one was unreachable: GET /leads/export resolved to findById('export'), which
// returned 404 "Lead not found" (or 500 on the int cast). It was dead the day it
// was written, which is why the Leads grid never had an export button.
router.get('/leads/export', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const rows = await leadsRepository.findAll({
      ...req.query,
      company_id: companyOf(req),
    });

    const d = v => (v ? new Date(v).toISOString().split('T')[0] : '');
    const data = rows.map(r => ({
      'IEM No':      r.iem_no || '',
      Customer:      r.company_name || '',
      Partner:       r.partner_name || '',
      Contact:       r.contact_person || '',
      'Source Type': r.lead_source || '',
      Phone:         r.phone || '',
      Email:         r.email || '',
      Zone:          r.zone || '',
      Status:        r.status || '',
      'Probability %': r.probability ?? '',
      'Value (₹)':   Number(r.lead_value || 0),
      'Estimate (₹)': Number(r.estimated_value || 0),
      Owner:         r.assigned_to_name || '',
      'Created On':  d(r.created_at),
    }));
    const totalValue = rows.reduce((s, r) => s + (parseFloat(r.lead_value) || 0), 0);
    const totalEst   = rows.reduce((s, r) => s + (parseFloat(r.estimated_value) || 0), 0);
    data.push({
      'IEM No': '', Customer: '', Partner: '', Contact: '', 'Source Type': '',
      Phone: '', Email: '', Zone: '', Status: 'TOTAL', 'Probability %': '',
      'Value (₹)': totalValue, 'Estimate (₹)': totalEst, Owner: '', 'Created On': '',
    });

    const XLSX = (await import('xlsx')).default;
    const ws = XLSX.utils.json_to_sheet(data);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'IEM Enquiries');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="iem_enquiries_${Date.now()}.xlsx"`);
    res.send(buf);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/leads/:id', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const lead = await leadsRepository.findById(req.params.id, companyOf(req));
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    res.json(lead);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/leads', requirePermission('crm', 'add'), async (req, res) => {
  try {
    const userId     = req.user?.userId ?? req.user?.id;
    const company_id = companyOf(req);

    // Configurable per-tenant rules from validation_rules (module 'crm').
    // These sit ON TOP of the unconditional checks below and in the repository:
    // the rule table is where a company expresses its own policy, and it was
    // empty for this module until migration 20260904000002.
    const ruleCheck = await validateRules('crm', req.body, { partial: false, companyId: company_id });
    if (!ruleCheck.valid) {
      return res.status(422).json({ error: 'Validation failed', code: 'VALIDATION_ERROR', errors: ruleCheck.errors });
    }

    // 409 on duplicate email within the same company
    if (req.body.email && company_id) {
      const dup = await pool.query(
        `SELECT id FROM leads
         WHERE company_id = $1 AND email = $2 AND deleted_at IS NULL LIMIT 1`,
        [company_id, req.body.email]
      );
      if (dup.rowCount > 0) {
        return res.status(409).json({ error: 'A lead with this email already exists.' });
      }
    }

    // Load CRM settings to check automation flags
    let crmSettings = {};
    if (company_id) {
      try {
        const sr = await pool.query(
          `SELECT auto_assign_owner, auto_score_on_create, lead_assignment_method
           FROM crm_settings WHERE company_id = $1`,
          [company_id]
        );
        crmSettings = sr.rows[0] || {};
      } catch (_) {}
    }

    // Resolve owner AND territory. resolveAssignment() runs
    // crm_assignment_rules, then sales_territories, then round-robin /
    // load-balanced rotation across active sales_exec/sales_manager employees.
    //
    // The territory is stamped even when the lead was assigned by hand and even
    // when auto_assign_owner is off — territory performance reporting needs to
    // know where a lead landed, and re-deriving it later from today's territory
    // definitions would silently rewrite history every time someone edits a
    // territory boundary.
    let assignedTo = req.body.assigned_to;
    let autoAssignedId = null;
    let territoryId = req.body.territory_id ?? null;
    if (company_id) {
      try {
        const resolved = await resolveAssignment(
          company_id,
          assignedTo ? 'manual' : crmSettings.lead_assignment_method,
          req.body
        );
        if (territoryId == null) territoryId = resolved.territory_id;
        if (!assignedTo && crmSettings.auto_assign_owner && resolved.assigned_to) {
          autoAssignedId = resolved.assigned_to;
          assignedTo = autoAssignedId;
        }
      } catch (err) {
        // Assignment is an enrichment, not a precondition — a lead must still be
        // capturable if territory lookup fails. Logged, never swallowed silently.
        console.warn(JSON.stringify({
          ts: new Date().toISOString(), level: 'WARN', event: 'lead_assignment_failed',
          companyId: company_id, message: err.message,
        }));
      }
    }
    // assigned_to FKs employees (see leadAssignment.service.js), not users — userId
    // here is a users.id and would silently break every downstream employees-join
    // read of this lead's owner (same bug class as stock_ledger.created_by).
    // req.user.employee_id is null for logins with no linked employee (e.g. the
    // superadmin/admin system accounts), in which case leaving it unowned is
    // correct — a wrong owner is worse than none.
    assignedTo = assignedTo || (req.user?.employee_id ?? null);

    // Compute lead score from scoring rules when auto_score_on_create is enabled
    let lead_score = parseInt(req.body.lead_score) || 0;
    if (crmSettings.auto_score_on_create && company_id) {
      try {
        const scoringRules = await pool.query(
          `SELECT * FROM crm_lead_scoring_rules WHERE company_id = $1 AND is_active = true`,
          [company_id]
        );
        for (const rule of scoringRules.rows) {
          const fieldVal = (req.body[rule.field] || '').toString().toLowerCase();
          const ruleVal  = (rule.value || '').toString().toLowerCase();
          let match = false;
          if (rule.operator === 'equals')       match = fieldVal === ruleVal;
          else if (rule.operator === 'contains') match = fieldVal.includes(ruleVal);
          else if (rule.operator === 'not_empty') match = fieldVal.length > 0;
          if (match) lead_score = Math.max(0, Math.min(100, lead_score + (parseInt(rule.score_delta) || 0)));
        }
      } catch (_) {}
    }

    const lead = await leadsRepository.create({
      ...req.body,
      lead_score,
      created_by:  userId,
      company_id,
      assigned_to: assignedTo,
      territory_id: territoryId,
    });

    if (autoAssignedId) {
      const assigneeUserId = await resolveEmployeeUserId(autoAssignedId);
      await notifyAutoAssignment({
        userId: assigneeUserId,
        referenceId: lead.id,
        recordType: 'Lead',
        label: `${lead.iem_no || lead.company_name || 'A lead'}`,
      }).catch(() => {});
    }

    res.status(201).json(lead);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/leads/:id', requirePermission('crm', 'edit'), async (req, res) => {
  try {
    const userId = req.user?.userId ?? req.user?.id ?? null;
    const ruleCheck = await validateRules('crm', req.body, { partial: true, companyId: companyOf(req) });
    if (!ruleCheck.valid) {
      return res.status(422).json({ error: 'Validation failed', code: 'VALIDATION_ERROR', errors: ruleCheck.errors });
    }
    const before = await leadsRepository.findById(req.params.id, companyOf(req));
    if (!before) return res.status(404).json({ error: 'Lead not found' });
    const lead = await leadsRepository.update(req.params.id, req.body, companyOf(req));
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    logAudit({ userId, module: 'CRM', recordId: req.params.id, recordType: 'lead', action: 'update',
               oldData: before, newData: lead, req });
    res.json(lead);
  } catch (error) {
    respondError(res, error);
  }
});

router.delete('/leads/:id', requirePermission('crm', 'delete'), async (req, res) => {
  try {
    const userId = req.user?.userId ?? req.user?.id ?? null;
    const gone = await leadsRepository.delete(req.params.id, companyOf(req));
    if (!gone) return res.status(404).json({ error: 'Lead not found' });
    logAudit({ userId, module: 'CRM', recordId: req.params.id, recordType: 'lead', action: 'delete', req });
    res.json({ message: 'Lead deleted' });
  } catch (error) {
    respondError(res, error);
  }
});

// PATCH /leads/:id/assign — re-assign owner (managers/admins only)
router.patch('/leads/:id/assign', allowRoles('manager', 'admin', 'super_admin', 'hr'), captureBefore('leads'), async (req, res) => {
  try {
    const { owner_id } = req.body;
    if (!owner_id) return res.status(400).json({ error: 'owner_id required' });
    const result = await pool.query(
      `UPDATE leads SET assigned_to = $1, updated_at = NOW()
       WHERE id = $2 AND deleted_at IS NULL
         AND ($3::int IS NULL OR company_id = $3) RETURNING *`,
      [owner_id, req.params.id, companyOf(req)]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Lead not found' });
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'CRM', recordId: req.params.id,
               recordType: 'lead', action: 'reassign', newData: { assigned_to: owner_id }, req });
    res.json(result.rows[0]);
  } catch (error) {
    respondError(res, error);
  }
});

// PATCH /leads/:id/score — manual score override
router.patch('/leads/:id/score', requirePermission('crm', 'edit'), captureBefore('leads'), async (req, res) => {
  try {
    const score = parseInt(req.body.lead_score);
    if (isNaN(score) || score < 0 || score > 100) {
      return res.status(400).json({ error: 'lead_score must be 0–100' });
    }
    const result = await pool.query(
      `UPDATE leads SET lead_score = $1, updated_at = NOW()
       WHERE id = $2 AND deleted_at IS NULL
         AND ($3::int IS NULL OR company_id = $3) RETURNING *`,
      [score, req.params.id, companyOf(req)]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Lead not found' });
    res.json(result.rows[0]);
  } catch (error) {
    respondError(res, error);
  }
});

// POST /leads/bulk-assign — bulk re-assign multiple leads
router.post('/leads/bulk-assign', allowRoles('manager', 'admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const { lead_ids, owner_id } = req.body;
    if (!Array.isArray(lead_ids) || !lead_ids.length || !owner_id) {
      return res.status(400).json({ error: 'lead_ids (array) and owner_id required' });
    }
    const company_id = companyOf(req);
    await pool.query(
      `UPDATE leads SET assigned_to = $1, updated_at = NOW()
       WHERE id = ANY($2::int[])
         AND deleted_at IS NULL
         AND ($3::int IS NULL OR company_id = $3)`,
      [owner_id, lead_ids, company_id]
    );
    res.json({ updated: lead_ids.length });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// POST /leads/import — CSV import with duplicate detection
router.post('/leads/import', requirePermission('crm', 'add'), upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'CSV file required (field: file)' });

    const userId     = req.user?.userId ?? req.user?.id;
    const company_id = companyOf(req);
    const text       = req.file.buffer.toString('utf8');

    // RFC4180-shaped CSV parser. The previous one split data rows on a bare
    // `line.split(',')`, so a quoted field containing a comma — "Acme, Inc." —
    // shifted every subsequent column on that row and silently imported garbage
    // (audit C-25). Handles quoted fields, escaped quotes ("") and embedded
    // newlines by scanning character-by-character rather than splitting lines.
    const parseCSV = (raw) => {
      const rows = [];
      let row = [], field = '', inQuotes = false;
      const text = raw.replace(/^﻿/, ''); // strip BOM
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inQuotes) {
          if (ch === '"') {
            if (text[i + 1] === '"') { field += '"'; i++; }
            else inQuotes = false;
          } else field += ch;
        } else if (ch === '"') {
          inQuotes = true;
        } else if (ch === ',') {
          row.push(field); field = '';
        } else if (ch === '\n' || ch === '\r') {
          if (ch === '\r' && text[i + 1] === '\n') i++;
          row.push(field); field = '';
          if (row.some(c => c.trim() !== '')) rows.push(row);
          row = [];
        } else field += ch;
      }
      row.push(field);
      if (row.some(c => c.trim() !== '')) rows.push(row);
      if (!rows.length) return [];

      const headers = rows[0].map(h => h.trim().toLowerCase());
      return rows.slice(1).map(cells =>
        Object.fromEntries(headers.map((h, i) => [h, (cells[i] ?? '').trim()]))
      );
    };

    const rows = parseCSV(text);
    let imported   = 0;
    let skipped    = 0;
    let duplicates = 0;
    const errors   = [];

    // Previously always self-assigned to the importer, bypassing auto_assign_owner
    // entirely — fetched once since it's the same setting for the whole file.
    let crmSettings = {};
    if (company_id) {
      try {
        const sr = await pool.query(
          `SELECT auto_assign_owner, lead_assignment_method FROM crm_settings WHERE company_id = $1`,
          [company_id]
        );
        crmSettings = sr.rows[0] || {};
      } catch (_) {}
    }

    // ── Duplicate detection, batched ────────────────────────────────────────
    // Was one SELECT per row against the pool. On a 5,000-row file that is 5,000
    // round trips before a single insert. Two queries now fetch every existing
    // key at once, and matching happens in memory.
    const rowKey = r => ({
      email: (r.email || '').trim().toLowerCase(),
      name:  (r.company_name || r.company || '').trim(),
    });
    const emails = [...new Set(rows.map(r => rowKey(r).email).filter(Boolean))];
    const names  = [...new Set(rows.map(r => rowKey(r).name).filter(Boolean))];

    const [existingEmails, existingNames] = await Promise.all([
      emails.length
        ? pool.query(
            `SELECT LOWER(email) AS k FROM leads
              WHERE (company_id IS NOT DISTINCT FROM $1)
                AND deleted_at IS NULL AND LOWER(email) = ANY($2::text[])`,
            [company_id, emails]
          )
        : Promise.resolve({ rows: [] }),
      names.length
        ? pool.query(
            `SELECT crm_norm_name(company_name) AS k FROM leads
              WHERE (company_id IS NOT DISTINCT FROM $1)
                AND deleted_at IS NULL
                AND crm_norm_name(company_name) = ANY(
                      SELECT crm_norm_name(n) FROM unnest($2::text[]) AS n)`,
            [company_id, names]
          )
        : Promise.resolve({ rows: [] }),
    ]);
    const seenEmails = new Set(existingEmails.rows.map(r => r.k));
    const seenNames  = new Set(existingNames.rows.map(r => r.k));
    // Also guards duplicates *within the same file*, which the per-row version
    // could not see — two identical rows both passed their own lookup.
    const normName = n => normalizeOrgName(n);

    // ── One transaction for the whole file ──────────────────────────────────
    // A mid-file failure used to leave every row before it committed, with no
    // way to tell how far it got. Either the file imports or nothing does.
    const client = await pool.connect();
    const pendingNotifications = [];
    try {
      await client.query('BEGIN');

      for (const row of rows) {
        const { email, name: companyName } = rowKey(row);
        try {
          if (email) {
            if (seenEmails.has(email)) { duplicates++; continue; }
            seenEmails.add(email);
          } else if (companyName) {
            const key = normName(companyName);
            if (seenNames.has(key)) { duplicates++; continue; }
            seenNames.add(key);
          }

          let autoAssignedId = null;
          if (crmSettings.auto_assign_owner && company_id) {
            try {
              autoAssignedId = await resolveAutoAssignee(company_id, crmSettings.lead_assignment_method, row);
            } catch (_) {}
          }

          const lead = await leadsRepository.create({
            company_name:   row.company_name   || row.company   || '',
            contact_person: row.contact_name   || row.contact   || '',
            email:          email || null,
            phone:          row.phone          || null,
            lead_source:    row.source         || row.lead_source || 'Manual',
            industry:       row.industry       || null,
            location:       row.city           || row.location  || null,
            lead_score:     parseInt(row.lead_score) || 0,
            status:         row.status         || 'New',
            created_by:     userId,
            company_id,
            // assigned_to FKs employees, not users — see the same fix in POST /leads.
            assigned_to:    autoAssignedId || (req.user?.employee_id ?? null),
          }, client);

          // Notifications are queued, not sent inside the transaction: they are
          // not rollback-able, and firing them for rows that later roll back
          // would tell people about leads that do not exist.
          if (autoAssignedId) {
            pendingNotifications.push({ autoAssignedId, lead });
          }

          imported++;
        } catch (err) {
          skipped++;
          errors.push({ row: row.company_name || email || '(unnamed)', error: err.message });
        }
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    // Fire-and-forget, after the data is durable.
    for (const { autoAssignedId, lead } of pendingNotifications) {
      resolveEmployeeUserId(autoAssignedId)
        .then(assigneeUserId => notifyAutoAssignment({
          userId: assigneeUserId,
          referenceId: lead.id,
          recordType: 'Lead',
          label: `${lead.iem_no || lead.company_name || 'A lead'}`,
        }))
        .catch(() => {});
    }

    if (imported > 0) {
      logAudit({ userId, module: 'CRM', recordType: 'lead', action: 'import',
                 newData: { imported, duplicates, skipped, total_rows: rows.length }, req });
    }

    // `duplicates` is reported separately from `skipped`: re-running the same
    // file should read as "nothing new", not as a partial failure.
    res.json({
      imported,
      duplicates,
      skipped,
      total_rows: rows.length,
      errors: errors.slice(0, 10),
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/leads/:id/activities', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const activities = await leadsRepository.getActivities(req.params.id);
    res.json(activities);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/leads/:id/activities', requirePermission('crm', 'add'), async (req, res) => {
  try {
    const activity = await leadsRepository.addActivity({
      ...req.body,
      lead_id: req.params.id,
      // employee_id, not userId: lead_activities.created_by FKs employees (which is
      // what getActivities has always joined). Passing a users.id here is the
      // stock_ledger.created_by bug. NULL for logins with no linked employee.
      created_by: req.user?.employee_id ?? null,
    });
    if (!activity) return res.status(404).json({ error: 'Lead not found' });
    res.status(201).json(activity);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// POST /leads/:id/convert — atomic lead-to-opportunity conversion
// Runs in a single transaction: validates lead, prevents duplicate conversion,
// creates opportunity, marks lead converted, writes activity history.
router.post('/leads/:id/convert', requirePermission('crm', 'add'), async (req, res) => {
  const leadId = req.params.id;
  const userId = req.user?.userId ?? req.user?.id;
  const {
    opportunity_name,
    expected_value,
    probability_percentage,
    expected_closing_date,
    stage: rawStage,
    assigned_to,
  } = req.body;

  // Canonical stored spelling (crm_pipeline_stages.stage_key). The default was
  // 'Qualification', which the pipeline GROUP BY drew as a second stage beside
  // the 'qualification' rows every other path writes; a client-supplied stage
  // was stored verbatim, which did the same for any stage it named.
  const stage = canonicalState(rawStage) || 'qualification';

  if (!opportunity_name || !opportunity_name.trim()) {
    return res.status(400).json({ error: 'opportunity_name is required' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Lock the lead row to prevent concurrent double-conversion
    const leadRes = await client.query(
      'SELECT * FROM leads WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
      [leadId]
    );
    if (leadRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Lead not found' });
    }
    const lead = leadRes.rows[0];
    if ((lead.status || '').toLowerCase() === 'converted') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Lead has already been converted to an opportunity' });
    }

    // Prevent duplicate opportunities for the same lead
    const dupRes = await client.query(
      'SELECT id FROM opportunities WHERE lead_id = $1 AND deleted_at IS NULL LIMIT 1',
      [leadId]
    );
    if (dupRes.rowCount > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'An opportunity already exists for this lead',
        opportunity_id: dupRes.rows[0].id,
      });
    }

    // Carry the enquiry forward rather than making the user retype it. Anything
    // the caller supplied wins; otherwise the value already captured on the IEM
    // is inherited. Previously only lead_id/company_id crossed this boundary, so
    // an enquiry with a value and a zone produced an opportunity with neither.
    //
    // zone -> region matters most: opportunities.region was left NULL on every
    // converted enquiry, which silently broke regional reporting downstream of IPM.
    const value = expected_value === undefined || expected_value === null || expected_value === ''
      ? (lead.estimated_value != null ? parseFloat(lead.estimated_value) : null)
      : parseFloat(expected_value);
    if (value == null || Number.isNaN(value)) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: 'expected_value is required — this enquiry has no estimated value to carry forward',
      });
    }

    const prob = probability_percentage === undefined || probability_percentage === null || probability_percentage === ''
      ? (lead.probability ?? 50)
      : parseInt(probability_percentage, 10);

    // Conversion creates an opportunity, so it must satisfy the same configured
    // requirements as POST /opportunities. It did not, which is one of the two
    // routes by which opportunities with no expected_closing_date entered this
    // database — and a deal with no close date belongs to no period, so it is
    // absent from every forecast and ageing report without ever erroring.
    const convCheck = await validateOpportunity(client, lead.company_id, {
      opportunity_name,
      expected_value: value,
      estimate_value: lead.estimated_value,
      expected_closing_date,
      probability_percentage: prob,
      stage,
      account_id: lead.id,   // conversion always materialises an account below
    });
    if (!convCheck.ok) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: convCheck.errors.join('; '), errors: convCheck.errors });
    }

    // Only reached when the lead itself had no owner either — a normal
    // conversion just carries the lead's existing assigned_to forward.
    let autoAssignedId = null;
    let finalAssignedTo = assigned_to || lead.assigned_to || null;
    if (!finalAssignedTo && lead.company_id) {
      try {
        const sr = await client.query(
          `SELECT auto_assign_owner, lead_assignment_method FROM crm_settings WHERE company_id = $1`,
          [lead.company_id]
        );
        const s = sr.rows[0] || {};
        if (s.auto_assign_owner) {
          autoAssignedId = await resolveAutoAssignee(lead.company_id, s.lead_assignment_method, lead);
          finalAssignedTo = autoAssignedId;
        }
      } catch (_) {}
    }

    // ── Materialise the customer ──────────────────────────────────────────
    // Conversion used to create an Opportunity and nothing else: no Account, no
    // Contact, and account_id left NULL on every row. That is precisely where
    // the commercial chain was severed — a converted lead produced a deal that
    // no customer owned, so Customer 360, revenue-by-customer and every
    // CRM→Sales join found nothing (audit C-05, 0 of 7 opportunities linked).
    //
    // resolveCustomer() is idempotent on the normalised organisation name, so
    // converting a second lead from the same company attaches to the existing
    // account rather than minting a duplicate.
    let account = null, party = null;
    if ((lead.company_name || '').trim()) {
      const resolved = await resolveCustomer(client, {
        name: lead.company_name.trim(),
        company_id: lead.company_id || null,
        email: lead.email || null,
        phone: lead.phone || null,
        industry: lead.industry || null,
        assigned_to: finalAssignedTo || null,
      });
      account = resolved.account;
      party   = resolved.party;

      // The person on the enquiry becomes a contact under that account.
      if ((lead.contact_person || '').trim()) {
        await resolveOrCreateContact(client, {
          account_id: account.id,
          company_id: lead.company_id || null,
          full_name: lead.contact_person.trim(),
          email: lead.email || null,
          phone: lead.phone || null,
          mobile: lead.phone || null,
          is_primary: true,
        });
      }
    }

    // Create the opportunity — inherit company_id AND territory from the lead.
    //
    // territory_id is carried forward rather than re-derived. Re-matching the
    // territory rules at conversion time would let an edit to a territory
    // boundary silently move historical deals between territories, which makes
    // territory revenue unreproducible; the lead recorded where it landed, and
    // the opportunity inherits that fact.
    const oppRes = await client.query(
      `INSERT INTO opportunities
         (lead_id, opportunity_name, expected_value, probability_percentage,
          expected_closing_date, stage, assigned_to, created_by, company_id,
          region, notes, estimate_value, account_id, territory_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       RETURNING *`,
      [
        leadId,
        opportunity_name.trim(),
        value,
        Math.min(100, Math.max(0, Number.isNaN(prob) ? 50 : prob)),
        expected_closing_date || null,
        stage,
        finalAssignedTo,
        userId,
        lead.company_id || null,
        lead.zone || null,
        lead.notes || null,
        // The enquiry's original estimate, preserved alongside the (possibly
        // revalued) expected_value so the IEM summary can show the spread.
        lead.estimated_value ?? null,
        account?.id ?? null,
        lead.territory_id ?? null,
      ]
    );
    const opportunity = oppRes.rows[0];

    // Opening stage row so time-in-stage and sales-cycle have a t0. Without it
    // every velocity metric reads 0 forever (audit C-16).
    await client.query(
      `INSERT INTO opportunity_stage_history
         (opportunity_id, company_id, from_stage, to_stage, changed_by, notes)
       VALUES ($1, $2, NULL, $3, $4, 'Created by lead conversion')`,
      [opportunity.id, lead.company_id || null, opportunity.stage, userId]
    );

    // Mark lead as converted
    const updatedLeadRes = await client.query(
      `UPDATE leads SET status = 'converted', updated_at = NOW() WHERE id = $1 RETURNING *`,
      [leadId]
    );

    // Write immutable activity history for the conversion.
    // created_by is the actor's EMPLOYEE id — the column FKs employees, and
    // passing req.user.userId here would be the stock_ledger.created_by bug.
    // company_id is derived from the lead so it can never be NULL.
    await client.query(
      `INSERT INTO lead_activities
         (lead_id, company_id, activity_type, activity_date, notes, created_by)
       VALUES ($1, $2, 'conversion', NOW(), $3, $4)`,
      [
        leadId,
        lead.company_id || null,
        `Converted to opportunity: "${opportunity_name.trim()}"`,
        req.user?.employee_id ?? null,
      ]
    );

    await client.query('COMMIT');

    logAudit({ userId, module: 'CRM', recordId: leadId, recordType: 'lead', action: 'convert',
               newData: { opportunity_id: opportunity.id, account_id: account?.id ?? null, party_id: party?.id ?? null }, req });
    // An employees.id, not a users.id — notifyWorkflowEvent resolves recipientIds
    // through its own resolveEmployeeUserId(). It was named `assignedUserId`,
    // which is the exact confusion that left `opportunities.assigned_to` carrying
    // both id spaces until 20260827000002 put a foreign key on it.
    const assignedEmployeeId = opportunity.assigned_to || null;
    import('../../../services/WorkflowNotificationService.js').then(({ notifyWorkflowEvent }) => {
      notifyWorkflowEvent('submitted', { module: 'CRM', recordId: opportunity.id, submitterId: userId, recipientIds: assignedEmployeeId ? [assignedEmployeeId] : [] }).catch(() => {});
    }).catch(() => {});

    if (autoAssignedId) {
      resolveEmployeeUserId(autoAssignedId).then((assigneeUserId) => notifyAutoAssignment({
        userId: assigneeUserId,
        referenceId: opportunity.id,
        recordType: 'Opportunity',
        label: opportunity.opportunity_name || 'An opportunity',
      })).catch(() => {});
    }

    res.status(201).json({
      opportunity,
      lead: updatedLeadRes.rows[0],
      account,
      party,
      message: 'Lead successfully converted to opportunity',
    });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Opportunities
router.get('/opportunities', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const opportunities = await opportunitiesRepository.findAll({ ...req.query, company_id: companyOf(req) });
    res.json(opportunities);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/opportunities/kanban', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const board = await opportunitiesRepository.getKanbanBoard(companyOf(req));
    res.json(board);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/opportunities/stats', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const params = cid != null ? [cid] : [];
    const cidClause = cid != null ? 'AND company_id = $1' : '';
    // `avg_deal_size` used to mean "mean of OPEN opportunities" here and "mean
    // of WON opportunities" in /analytics/avg-deal-size — one name, two
    // definitions, both on screen at once (audit C-14). Both are legitimate
    // questions, so both are returned under explicit names and `avg_deal_size`
    // is now unambiguously the won figure, matching the industry meaning.
    const { rows } = await pool.query(`
      SELECT
        COUNT(*)                                                                        AS total,
        COALESCE(SUM(expected_value), 0)                                               AS total_value,
        COALESCE(SUM(expected_value) FILTER (WHERE ${sqlOpportunityOpen('stage')}), 0) AS open_pipeline_value,
        COALESCE(SUM(expected_value * probability_percentage / 100.0)
          FILTER (WHERE ${sqlOpportunityOpen('stage')}), 0)                            AS weighted_pipeline_value,
        COUNT(*) FILTER (WHERE ${sqlOpportunityWon('stage')})                          AS won_count,
        COALESCE(SUM(expected_value) FILTER (WHERE ${sqlOpportunityWon('stage')}), 0)  AS won_value,
        COUNT(*) FILTER (WHERE ${sqlOpportunityLost('stage')})                         AS lost_count,
        COALESCE(SUM(expected_value) FILTER (WHERE ${sqlOpportunityLost('stage')}), 0) AS lost_value,
        COUNT(*) FILTER (
          WHERE expected_closing_date < CURRENT_DATE
            AND ${sqlOpportunityOpen('stage')}
        )                                                                               AS overdue_count,
        COALESCE(AVG(expected_value) FILTER (WHERE ${sqlOpportunityWon('stage')}), 0)  AS avg_deal_size,
        COALESCE(AVG(expected_value) FILTER (WHERE ${sqlOpportunityOpen('stage')}), 0) AS avg_open_deal_size,
        COALESCE(AVG(sales_cycle_days) FILTER (
          WHERE ${sqlOpportunityWon('stage')} AND sales_cycle_days IS NOT NULL
        ), 0)                                                                           AS avg_sales_cycle_days,
        ROUND(
          COUNT(*) FILTER (WHERE ${sqlOpportunityWon('stage')})::numeric /
          NULLIF(COUNT(*) FILTER (WHERE ${sqlOpportunityClosed('stage')}), 0) * 100, 1
        )                                                                               AS win_rate
      FROM opportunities
      WHERE deleted_at IS NULL ${cidClause}
    `, params);
    const r = rows[0];
    res.json({
      total:                   parseInt(r.total)                          || 0,
      total_value:             parseFloat(r.total_value)                  || 0,
      open_pipeline_value:     parseFloat(r.open_pipeline_value)          || 0,
      weighted_pipeline_value: parseFloat(r.weighted_pipeline_value)      || 0,
      won_count:               parseInt(r.won_count)                      || 0,
      won_value:               parseFloat(r.won_value)                    || 0,
      lost_count:              parseInt(r.lost_count)                     || 0,
      lost_value:              parseFloat(r.lost_value)                   || 0,
      overdue_count:           parseInt(r.overdue_count)                  || 0,
      avg_deal_size:           parseFloat(r.avg_deal_size)                || 0,
      avg_open_deal_size:      parseFloat(r.avg_open_deal_size)           || 0,
      avg_sales_cycle_days:    Math.round(parseFloat(r.avg_sales_cycle_days) || 0),
      win_rate:                parseFloat(r.win_rate)                     || 0,
    });
  } catch (error) {
    respondError(res, error);
  }
});

router.get('/opportunities/win-loss', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const params = companyId != null ? [companyId] : [];
    const cw = companyId != null ? 'AND company_id = $1' : '';

    const summaryResult = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE LOWER(stage) IN ('won','lost'))                AS total,
        COUNT(*) FILTER (WHERE LOWER(stage) = 'won')                          AS won,
        COUNT(*) FILTER (WHERE LOWER(stage) = 'lost')                         AS lost,
        COALESCE(AVG(expected_value) FILTER (WHERE LOWER(stage) = 'won'), 0)  AS avg_deal_size,
        COALESCE(AVG(EXTRACT(EPOCH FROM (closed_date - created_at)) / 86400)
          FILTER (WHERE LOWER(stage) = 'won' AND closed_date IS NOT NULL), 0) AS avg_cycle_days
      FROM opportunities
      WHERE deleted_at IS NULL ${cw}
    `, params);
    const s = summaryResult.rows[0];

    const lossResult = await pool.query(`
      SELECT COALESCE(notes, 'Other') AS reason, COUNT(*) AS count
      FROM opportunity_stage_history
      WHERE LOWER(to_stage) = 'lost' ${cw ? 'AND company_id = $1' : ''}
      GROUP BY COALESCE(notes, 'Other') ORDER BY count DESC LIMIT 20
    `, params).catch(() => ({ rows: [] }));
    const totalLost = parseInt(s.lost) || 1;
    const loss_reasons = lossResult.rows.map(r => ({
      reason: r.reason, count: parseInt(r.count),
      pct: parseFloat(((parseInt(r.count) / totalLost) * 100).toFixed(1)),
    }));

    const monthlyResult = await pool.query(`
      SELECT TO_CHAR(DATE_TRUNC('month', COALESCE(closed_date, updated_at)), 'Mon YYYY') AS month,
             DATE_TRUNC('month', COALESCE(closed_date, updated_at)) AS month_start,
             COUNT(*) FILTER (WHERE LOWER(stage) = 'won')  AS won,
             COUNT(*) FILTER (WHERE LOWER(stage) = 'lost') AS lost
      FROM opportunities
      WHERE deleted_at IS NULL AND LOWER(stage) IN ('won','lost')
        AND COALESCE(closed_date, updated_at) >= NOW() - INTERVAL '12 months' ${cw}
      GROUP BY DATE_TRUNC('month', COALESCE(closed_date, updated_at))
      ORDER BY month_start ASC
    `, params).catch(() => ({ rows: [] }));
    const monthly = monthlyResult.rows.map(r => {
      const won = parseInt(r.won) || 0; const lost = parseInt(r.lost) || 0;
      const total = won + lost;
      return { month: r.month, won, lost, rate: total > 0 ? parseFloat(((won / total) * 100).toFixed(1)) : 0 };
    });

    res.json({
      summary: {
        total: parseInt(s.total) || 0, won: parseInt(s.won) || 0, lost: parseInt(s.lost) || 0,
        avg_deal_size: parseFloat(s.avg_deal_size) || 0,
        avg_cycle_days: parseFloat(s.avg_cycle_days) || 0,
        win_rate: parseInt(s.total) > 0 ? parseFloat(((parseInt(s.won) / parseInt(s.total)) * 100).toFixed(1)) : 0,
      },
      loss_reasons,
      monthly,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /opportunities/export — MUST be registered before `/opportunities/:id`.
// Express matches in registration order, so while this sat lower in the file
// the param route captured it and Postgres was handed the literal string
// "export" as an integer id (audit C-13: 500 invalid input syntax).
router.get('/opportunities/export', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);

    const { rows } = await pool.query(
      `SELECT o.id, o.opportunity_name, o.stage, o.expected_value, o.probability_percentage,
              o.expected_closing_date, o.closed_date, o.notes, o.created_at,
              e.name AS assigned_to,
              COALESCE(a.name, a.account_name) AS account_name
       FROM opportunities o
       LEFT JOIN employees e ON e.id = o.assigned_to
       LEFT JOIN accounts  a ON a.id = o.account_id AND a.deleted_at IS NULL
       WHERE o.deleted_at IS NULL
         AND ($1::int IS NULL OR o.company_id = $1)
       ORDER BY o.created_at DESC`,
      [cid]
    );

    const headers = ['ID','Opportunity Name','Account','Stage','Expected Value','Probability %','Expected Close','Closed Date','Assigned To','Notes','Created At'];
    const toRow = r => [
      r.id, r.opportunity_name, r.account_name, r.stage,
      r.expected_value, r.probability_percentage,
      r.expected_closing_date ? new Date(r.expected_closing_date).toISOString().split('T')[0] : '',
      r.closed_date           ? new Date(r.closed_date).toISOString().split('T')[0] : '',
      r.assigned_to, (r.notes || '').replace(/[\r\n,]/g, ' '),
      new Date(r.created_at).toISOString().split('T')[0],
    ];

    // Opportunity and account names are user-entered. See shared/csv.js.
    const csv = toCsv(headers, rows.map(toRow));

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="opportunities_${Date.now()}.csv"`);
    res.send(csv);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

router.get('/opportunities/:id', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const opportunity = await opportunitiesRepository.findById(req.params.id, companyOf(req));
    if (!opportunity) return res.status(404).json({ error: 'Opportunity not found' });
    res.json(opportunity);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/opportunities', requirePermission('crm', 'add'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { lead_id, opportunity_name, expected_value, probability_percentage, expected_closing_date, stage, assigned_to, notes, estimate_value, held_by, follow_up_date } = req.body;
    const userId     = req.user?.userId ?? req.user?.id;
    const company_id = companyOf(req);

    // Enforce crm_settings.required_fields_to_close through the shared validator.
    // This used to honour only 'expected_close_date' (ignoring the configured
    // 'value') and swallowed any error reading crm_settings, so a failed lookup
    // silently passed validation.
    const check = await validateOpportunity(client, company_id, req.body);
    if (!check.ok) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: check.errors.join('; '), errors: check.errors });
    }
    // Configurable rules (module 'sales') on top of the invariants above.
    const oppRules = await validateRules('sales', req.body, { partial: false, companyId: company_id });
    if (!oppRules.valid) {
      await client.query('ROLLBACK');
      return res.status(422).json({ error: 'Validation failed', code: 'VALIDATION_ERROR', errors: oppRules.errors });
    }

    // Prevent duplicate opportunities for the same lead when lead_id is supplied
    if (lead_id) {
      const dup = await client.query(
        `SELECT id FROM opportunities WHERE lead_id = $1 AND deleted_at IS NULL LIMIT 1`,
        [lead_id]
      );
      if (dup.rowCount > 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'An opportunity already exists for this lead',
          opportunity_id: dup.rows[0].id,
        });
      }
    }

    // Same auto-assign resolution as POST /leads, tried before the self-assign
    // fallback — previously this endpoint only ever self-assigned to the creator.
    let autoAssignedId = null;
    let finalAssignedTo = assigned_to;
    if (!finalAssignedTo && company_id) {
      try {
        const sr = await client.query(
          `SELECT auto_assign_owner, lead_assignment_method FROM crm_settings WHERE company_id = $1`,
          [company_id]
        );
        const s = sr.rows[0] || {};
        if (s.auto_assign_owner) {
          autoAssignedId = await resolveAutoAssignee(company_id, s.lead_assignment_method, req.body);
          finalAssignedTo = autoAssignedId;
        }
      } catch (_) {}
    }
    // assigned_to FKs employees, not users — see the same fix in POST /leads.
    finalAssignedTo = finalAssignedTo || (req.user?.employee_id ?? null);

    // ── Every opportunity must belong to a customer ────────────────────────
    // This endpoint never set account_id, which is how a deal could exist that
    // no customer owned — exactly the break the audit measured as 0 of 7
    // opportunities linked. Resolution order: an explicit account, else the
    // originating lead's company, else a company name typed on the form.
    let accountId = req.body.account_id ?? null;
    if (accountId) {
      const ok = await client.query(
        `SELECT id FROM accounts WHERE id = $1 AND deleted_at IS NULL
           AND ($2::int IS NULL OR company_id = $2)`,
        [accountId, company_id]
      );
      if (!ok.rowCount) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Account not found' });
      }
    } else {
      let sourceName = (req.body.company_name || '').trim();
      if (!sourceName && lead_id) {
        const l = await client.query(
          `SELECT company_name, email, phone, industry FROM leads
            WHERE id = $1 AND deleted_at IS NULL
              AND ($2::int IS NULL OR company_id = $2)`,
          [lead_id, company_id]
        );
        sourceName = (l.rows[0]?.company_name || '').trim();
        if (sourceName) {
          const { account } = await resolveCustomer(client, {
            name: sourceName, company_id,
            email: l.rows[0]?.email || null, phone: l.rows[0]?.phone || null,
            industry: l.rows[0]?.industry || null, assigned_to: finalAssignedTo,
          });
          accountId = account.id;
        }
      } else if (sourceName) {
        const { account } = await resolveCustomer(client, {
          name: sourceName, company_id, assigned_to: finalAssignedTo,
        });
        accountId = account.id;
      }
    }
    if (!accountId) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: 'An opportunity must belong to a customer — supply account_id, company_name, or a lead_id.',
      });
    }

    // Territory: inherit from the originating lead when there is one, otherwise
    // match on the geography supplied with the opportunity. Stamped regardless
    // of how the owner was chosen, so territory reporting sees every deal.
    let oppTerritoryId = req.body.territory_id ?? null;
    if (oppTerritoryId == null && company_id) {
      try {
        if (lead_id) {
          const { rows: lt } = await client.query(
            `SELECT territory_id FROM leads WHERE id = $1`, [lead_id]
          );
          oppTerritoryId = lt[0]?.territory_id ?? null;
        }
        if (oppTerritoryId == null) {
          const resolved = await resolveAssignment(company_id, 'manual', req.body);
          oppTerritoryId = resolved.territory_id;
        }
      } catch (err) {
        // Enrichment, not a precondition — an opportunity must still be
        // creatable if territory lookup fails. Logged, never swallowed silently.
        console.warn(JSON.stringify({
          ts: new Date().toISOString(), level: 'WARN', event: 'opportunity_territory_failed',
          companyId: company_id, message: err.message,
        }));
      }
    }

    const oppRes = await client.query(
      `INSERT INTO opportunities
         (lead_id, opportunity_name, expected_value, probability_percentage,
          expected_closing_date, stage, assigned_to, notes, created_by, company_id,
          estimate_value, held_by, follow_up_date, account_id, territory_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
      [lead_id || null, opportunity_name, expected_value, probability_percentage,
       expected_closing_date || null, stage, finalAssignedTo, notes || null, userId, company_id,
       estimate_value === '' || estimate_value == null ? null : estimate_value,
       held_by || null, follow_up_date || null, accountId, oppTerritoryId]
    );
    const opportunity = oppRes.rows[0];

    // Opening stage row, same as the conversion path — velocity metrics need a t0.
    await client.query(
      `INSERT INTO opportunity_stage_history
         (opportunity_id, company_id, from_stage, to_stage, changed_by, notes)
       VALUES ($1, $2, NULL, $3, $4, 'Opportunity created')`,
      [opportunity.id, company_id, opportunity.stage, userId]
    );

    // Atomically mark the lead converted if linked
    if (lead_id) {
      await client.query(
        `UPDATE leads SET status = 'converted', updated_at = NOW() WHERE id = $1 AND deleted_at IS NULL`,
        [lead_id]
      );
    }

    await client.query('COMMIT');

    if (autoAssignedId) {
      resolveEmployeeUserId(autoAssignedId).then((assigneeUserId) => notifyAutoAssignment({
        userId: assigneeUserId,
        referenceId: opportunity.id,
        recordType: 'Opportunity',
        label: opportunity.opportunity_name || 'An opportunity',
      })).catch(() => {});
    }

    res.status(201).json(opportunity);
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

// The stage change itself. `evidence` is set only by POST /opportunities/:id/close
// (§277): the close remarks, the uploaded file and the R&D points, written in the
// SAME transaction as the stage, so a deal can never be Won/Lost without them.
async function changeOpportunityStage(req, res, evidence = null) {
  const client = await pool.connect();
  try {
    const { stage: rawStage, notes: stageNotes, close_reason, competitor } = req.body;
    if (!rawStage) return res.status(400).json({ error: 'stage is required' });
    // The client's casing is a display choice, not a value. Storing it verbatim
    // is how this column ended up holding 'Qualification' and 'qualification'
    // as two stages — the Kanban sends 'Won', the conversion path wrote
    // 'Qualification', and every GROUP BY drew each spelling as its own column.
    const stage  = canonicalState(rawStage);
    const cid    = companyOf(req);
    const userId = req.user?.userId ?? req.user?.id ?? null;

    await client.query('BEGIN');

    // Fetch current stage for history
    const current = await client.query(
      `SELECT stage FROM opportunities WHERE id = $1 AND deleted_at IS NULL`,
      [req.params.id]
    );
    const prevStage = current.rows[0]?.stage || null;

    const params = [stage, req.params.id];
    let extraSet = '';
    const stageLc = stage; // already canonical — kept named for the branches below
    if (stageLc === 'won') {
      // sales_cycle_days is what makes "average sales cycle" computable; it was
      // never populated, so the KPI read 0 even once deals started closing.
      extraSet = `, closed_date = NOW(), probability_percentage = 100,
                   order_won_date = CURRENT_DATE,
                   sales_cycle_days = GREATEST(0, (CURRENT_DATE - created_at::date))`;
    } else if (stageLc === 'lost') {
      extraSet = `, closed_date = NOW(), probability_percentage = 0,
                   sales_cycle_days = GREATEST(0, (CURRENT_DATE - created_at::date))`;
    }
    // close_reason exists as of migration 20260819000002. Before it, this line
    // spliced a non-existent column into the UPDATE, so every Won/Lost close
    // carrying a reason threw 42703 and rolled the stage change back — which is
    // why no opportunity had ever reached Won (audit C-03).
    if (close_reason && (stageLc === 'won' || stageLc === 'lost')) {
      extraSet += `, close_reason = $${params.push(close_reason)}`;
      if (stageLc === 'lost') extraSet += `, lost_reason = $${params.length}`;
    }
    // `competitor` had no write path anywhere in the app, so the Top Competitors
    // panel on the Sales Command Center could only ever render its own empty
    // state telling the user to tag deals the UI gave them no way to tag.
    // Captured on both close stages: who you lost to drives loss analysis, and
    // who you beat is what makes win-rate-vs-competitor computable later.
    if (typeof competitor === 'string' && competitor.trim() &&
        (stageLc === 'won' || stageLc === 'lost')) {
      extraSet += `, competitor = $${params.push(competitor.trim())}`;
    }
    if (evidence && (stageLc === 'won' || stageLc === 'lost')) {
      extraSet += `, close_remarks = $${params.push(evidence.remarks)}`
                + `, close_file_url = $${params.push(evidence.fileUrl)}`
                + `, close_file_name = $${params.push(evidence.fileName)}`
                + `, closed_by = $${params.push(userId)}`;
    }
    const cidClause = cid != null ? ` AND company_id = $${params.push(cid)}` : '';

    const { rows } = await client.query(
      `UPDATE opportunities
       SET stage = $1, updated_at = NOW()${extraSet}
       WHERE id = $2 AND deleted_at IS NULL${cidClause}
       RETURNING *`,
      params
    );
    if (!rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Opportunity not found' });
    }

    // Stage history is not optional bookkeeping — it is the only source for
    // sales cycle, time-in-stage and funnel conversion. The previous
    // `.catch(() => {})` was actively dangerous: a failed INSERT aborts the
    // surrounding transaction, so Postgres downgrades the following COMMIT to a
    // ROLLBACK and the caller still receives 200 with the "updated" row. The
    // stage change would silently not have happened. Let it throw instead.
    //
    // `notes` records the reason on close so /win-loss-analysis can group by it;
    // it previously read a field the Kanban never sent, leaving loss_reasons
    // permanently empty (audit C-17).
    await client.query(
      `INSERT INTO opportunity_stage_history
         (opportunity_id, company_id, from_stage, to_stage, changed_by, notes)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [req.params.id, cid, prevStage, stage, userId, stageNotes || close_reason || null]
    );

    let rdInputs = [];
    if (evidence?.points?.length) {
      rdInputs = await insertRdPoints(client, evidence.points, {
        company_id: rows[0].company_id ?? cid,
        source: stageLc === 'won' ? 'sales_won' : 'sales_lost',
        opportunity_id: rows[0].id,
        customer_name: evidence.customerName ?? null,
        product_line: rows[0].product_line || rows[0].product_category || null,
        raised_by: userId,
        raised_by_name: evidence.raisedByName ?? null,
      });
    }

    await client.query('COMMIT');
    logAudit({ userId, module: 'CRM', recordId: req.params.id, recordType: 'opportunity',
               action: 'stage_change', oldData: { stage: prevStage },
               newData: { stage, close_reason: close_reason || null,
                          ...(evidence ? { close_file: evidence.fileName, rd_points: rdInputs.length } : {}) }, req });
    res.json(evidence ? { ...rows[0], rd_inputs: rdInputs } : rows[0]);
    if (rdInputs.length) notifyRd(rows[0].company_id ?? cid, rdInputs, userId);

    // Fire configured automation for this event. Deliberately AFTER the commit
    // and after the response: a workflow rule is an observer of the stage
    // change, not a participant in it, so a broken rule must not be able to
    // fail or slow the change it was watching. dispatch() never throws — every
    // outcome lands in workflow_run_logs.
    //
    // `previous` carries the before-image so a rule can use the `changed`
    // operator, which is otherwise unanswerable from the new row alone.
    dispatchWorkflows({
      companyId: cid,
      module: 'opportunity',
      event: 'stage_changed',
      entityId: Number(req.params.id),
      table: 'opportunities',
      record: rows[0],
      previous: { stage: prevStage },
      actorUserId: userId,
    });

    // Auto-convert on Won — mirrors the Sales Order path's auto-bootstrap
    // (sales.routes.js) so a Won opportunity gets a project regardless of
    // which path it reaches Won through, instead of depending on someone
    // clicking "Convert to Project" (Automation Opportunity Audit §13.3).
    // Fire-and-forget on its own connection, after the response is already
    // sent: project creation is a side effect of the stage change, not a
    // precondition for it, and convertOpportunityToProject()'s own
    // opportunity_id idempotency check makes this safe to layer on top of
    // the Sales Order path without risking a duplicate project.
    if (stageLc === 'won') {
      (async () => {
        // bgClient acquired inside the try — pool exhaustion throwing here
        // would otherwise reject outside any catch, and this IIFE is
        // intentionally not awaited by the caller, so nothing else would
        // handle it (Node treats an unhandled rejection as fatal).
        let bgClient;
        try {
          bgClient = await pool.connect();
          await bgClient.query('BEGIN');
          const result = await convertOpportunityToProject(bgClient, req.params.id, cid, {
            userId, employeeId: req.user?.employee_id ?? null, userEmail: req.user?.email ?? null, userName: req.user?.name ?? null,
          });
          await bgClient.query('COMMIT');
          if (result && !result.already_existed) {
            logAudit({ userId, module: 'CRM', recordId: req.params.id, recordType: 'opportunity', action: 'convert_to_project', newData: { project_id: result.project.id, project_code: result.project.project_code, auto: true }, req });
          }
        } catch (err) {
          if (bgClient) await bgClient.query('ROLLBACK').catch(() => {});
          console.error(`[crm.routes] auto-convert-to-project failed for opportunity ${req.params.id}:`, err.message);
        } finally {
          if (bgClient) bgClient.release();
        }
      })();
    }
  } catch (error) {
    await client.query('ROLLBACK');
    if (evidence?.fileUrl) deleteFile(evidence.fileUrl).catch(() => {});
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
}

const CLOSE_REQUIRED = {
  code: 'CLOSE_DETAILS_REQUIRED',
  error: 'Closing a bid as Won or Lost needs the reason, remarks, a file and R&D points. Use the close form.',
};
const isClosingStage = (v) => ['won', 'lost'].includes(canonicalState(v ?? ''));

// Open stages only. Won/Lost go through POST /opportunities/:id/close.
router.patch('/opportunities/:id/stage', requirePermission('crm', 'edit'), (req, res) => {
  if (isClosingStage(req.body?.stage)) return res.status(400).json(CLOSE_REQUIRED);
  return changeOpportunityStage(req, res);
});

// Evidence of the decision: PO / LOA / regret letter / comparison sheet. PDF,
// images, Word, Excel, e-mail — never HTML or SVG (served from this origin).
const CLOSE_FILE_TYPES = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.webp', '.doc', '.docx', '.xls', '.xlsx', '.csv', '.msg', '.eml']);
const closeUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (CLOSE_FILE_TYPES.has(ext)) return cb(null, true);
    const err = new Error('File type not allowed. Upload PDF, image, Word, Excel or e-mail.');
    err.status = 400;
    return cb(err);
  },
});
const closeUploadSingle = (req, res, next) => closeUpload.single('file')(req, res, (err) => {
  if (!err) return next();
  if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'File is larger than 10 MB' });
  return res.status(err.status || 400).json({ error: err.message });
});

async function opportunityCustomerName(id, cid) {
  const { rows } = await pool.query(
    `SELECT COALESCE(a.account_name, a.name, l.company_name) AS customer_name
       FROM opportunities o
       LEFT JOIN accounts a ON a.id = o.account_id
       LEFT JOIN leads l    ON l.id = o.lead_id
      WHERE o.id = $1 AND ($2::int IS NULL OR o.company_id = $2)`, [id, cid]);
  return rows[0]?.customer_name ?? null;
}

/**
 * POST /crm/opportunities/:id/close — multipart (§277).
 *   stage          Won | Lost (required)
 *   close_reason   from the win/loss reason master (required)
 *   close_remarks  what happened, in the salesperson's words (required)
 *   file           the evidence (required)
 *   competitor     optional
 *   rd_points      JSON [{ requirement, category, priority }] — inputs for R&D, at least one
 */
router.post('/opportunities/:id/close', requirePermission('crm', 'edit'), closeUploadSingle, async (req, res) => {
  const b = req.body || {};
  if (!isClosingStage(b.stage)) return res.status(400).json({ error: 'stage must be Won or Lost' });
  const reason  = String(b.close_reason ?? '').trim();
  const remarks = String(b.close_remarks ?? '').trim();
  let points;
  try { points = cleanRdPoints(b.rd_points); }
  catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  // Owner 2026-11-16: "something need to write" — at least one R&D point on
  // every close, won or lost.
  const missing = [!reason && 'reason', !remarks && 'remarks', !req.file && 'file',
                   !points.length && 'R&D points'].filter(Boolean);
  if (missing.length) {
    return res.status(400).json({ code: 'CLOSE_DETAILS_REQUIRED', missing,
      error: `To close the bid, add the ${missing.length > 1 ? `${missing.slice(0, -1).join(', ')} and ${missing[missing.length - 1]}` : missing[0]}.` });
  }

  try {
    const cid = companyOf(req);
    const exists = await pool.query(
      `SELECT id FROM opportunities WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)`,
      [req.params.id, cid]);
    if (!exists.rows[0]) return res.status(404).json({ error: 'Opportunity not found' });

    // Open travel on the bid (27 Nov 26): not a block — the closer sees the
    // trips / claims still open and confirms with ack_open_travel=true.
    const openTravel = await openTravelForOpportunity(cid, req.params.id);
    if (openTravel.count && String(b.ack_open_travel) !== 'true') {
      return res.status(409).json({ code: 'OPEN_TRAVEL', open_travel: openTravel,
        error: `This bid still has ${openTravel.trips.length} open trip(s) and ${openTravel.claims.length} unsettled expense claim(s). Confirm to close it anyway — the trips stay as they are; cancel them in Travel Desk if they are no longer needed.` });
    }

    const fileUrl = await uploadFile(req.file.buffer, req.file.originalname, req.file.mimetype);
    const who = await callerIdentity(req, pool, cid);
    const customerName = await opportunityCustomerName(req.params.id, cid);
    req.body = { stage: b.stage, close_reason: reason, competitor: b.competitor, notes: remarks };
    return await changeOpportunityStage(req, res, {
      remarks, fileUrl, fileName: req.file.originalname.slice(0, 255), points,
      customerName, raisedByName: who.name,
    });
  } catch (error) {
    respondError(res, error);
  }
});

// GET /crm/opportunities/:id/open-travel — what the close dialog lists.
router.get('/opportunities/:id/open-travel', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { rows: [o] } = await pool.query(
      `SELECT id FROM opportunities WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)`,
      [req.params.id, cid]);
    if (!o) return res.status(404).json({ error: 'Opportunity not found' });
    res.json(await openTravelForOpportunity(cid, o.id));
  } catch (error) { respondError(res, error); }
});

/**
 * POST /crm/opportunities/:id/close-file — add or replace the evidence (and
 * optionally the remarks) on a deal that is ALREADY closed: deals closed before
 * §277 have none, and a wrong file must be replaceable.
 */
router.post('/opportunities/:id/close-file', requirePermission('crm', 'edit'), closeUploadSingle, async (req, res) => {
  try {
    const cid = companyOf(req);
    const { rows: [opp] } = await pool.query(
      `SELECT id, stage, close_file_url FROM opportunities
        WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)`, [req.params.id, cid]);
    if (!opp) return res.status(404).json({ error: 'Opportunity not found' });
    if (!isClosingStage(opp.stage)) return res.status(409).json({ error: 'Only a Won or Lost bid carries a close file' });
    const remarks = req.body?.close_remarks != null ? String(req.body.close_remarks).trim() : null;
    if (!req.file && remarks == null) return res.status(400).json({ error: 'Send a file or remarks' });
    if (remarks === '') return res.status(400).json({ error: 'Remarks cannot be empty' });

    const params = [req.params.id];
    let set = 'updated_at = NOW()';
    let fileUrl = null;
    if (req.file) {
      fileUrl = await uploadFile(req.file.buffer, req.file.originalname, req.file.mimetype);
      set += `, close_file_url = $${params.push(fileUrl)}, close_file_name = $${params.push(req.file.originalname.slice(0, 255))}`;
    }
    if (remarks != null) set += `, close_remarks = $${params.push(remarks)}`;
    const { rows } = await pool.query(`UPDATE opportunities SET ${set} WHERE id = $1 RETURNING *`, params);
    if (fileUrl && opp.close_file_url) deleteFile(opp.close_file_url).catch(() => {});
    logAudit({ userId: req.user?.userId, module: 'CRM', recordId: req.params.id, recordType: 'opportunity',
               action: 'close_evidence', oldData: { close_file_url: opp.close_file_url },
               newData: { close_file_name: req.file?.originalname ?? undefined, remarks_changed: remarks != null }, req });
    res.json(rows[0]);
  } catch (error) {
    respondError(res, error);
  }
});

/** GET /crm/opportunities/:id/close-file — the evidence, to anyone who can see the deal. */
router.get('/opportunities/:id/close-file', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { rows: [opp] } = await pool.query(
      `SELECT close_file_url, close_file_name FROM opportunities
        WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)`, [req.params.id, cid]);
    if (!opp?.close_file_url) return res.status(404).json({ error: 'No close file on this bid' });
    const url = opp.close_file_url;
    if (/^https?:\/\//i.test(url)) return res.redirect(url);
    const abs = path.join(LOCAL_UPLOAD_DIR, path.basename(url));
    if (!fs.existsSync(abs)) return res.status(404).json({ error: 'The file is missing from storage' });
    const ext = path.extname(abs).toLowerCase();
    const inline = req.query.disposition === 'inline' && ['.pdf', '.png', '.jpg', '.jpeg', '.webp'].includes(ext);
    logAudit({ userId: req.user?.userId, module: 'CRM', recordId: req.params.id, recordType: 'opportunity',
               action: inline ? 'view_close_file' : 'download_close_file', req });
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition',
      `${inline ? 'inline' : 'attachment'}; filename="${encodeURIComponent(opp.close_file_name || path.basename(abs))}"`);
    return res.sendFile(abs);
  } catch (error) {
    respondError(res, error);
  }
});

router.put('/opportunities/:id', requirePermission('crm', 'edit'), async (req, res) => {
  try {
    const userId = req.user?.userId ?? req.user?.id ?? null;
    const before = await opportunitiesRepository.findById(req.params.id, companyOf(req));
    if (!before) return res.status(404).json({ error: 'Opportunity not found' });
    // An open deal cannot be edited into Won/Lost — that skips the close form.
    if (req.body?.stage !== undefined && isClosingStage(req.body.stage) && !isClosingStage(before.stage)) {
      return res.status(400).json(CLOSE_REQUIRED);
    }
    const opportunity = await opportunitiesRepository.update(req.params.id, req.body, companyOf(req));
    if (!opportunity) return res.status(404).json({ error: 'Opportunity not found' });

    // Amount and owner changes are exactly what an audit trail exists for —
    // neither was recorded anywhere before (audit C-22).
    logAudit({ userId, module: 'CRM', recordId: req.params.id, recordType: 'opportunity', action: 'update',
               oldData: { expected_value: before.expected_value, assigned_to: before.assigned_to, stage: before.stage },
               newData: { expected_value: opportunity.expected_value, assigned_to: opportunity.assigned_to, stage: opportunity.stage },
               req });
    res.json(opportunity);
  } catch (error) {
    respondError(res, error);
  }
});

router.delete('/opportunities/:id', requirePermission('crm', 'delete'), async (req, res) => {
  try {
    const userId = req.user?.userId ?? req.user?.id ?? null;
    const gone = await opportunitiesRepository.delete(req.params.id, companyOf(req));
    if (!gone) return res.status(404).json({ error: 'Opportunity not found' });
    logAudit({ userId, module: 'CRM', recordId: req.params.id, recordType: 'opportunity', action: 'delete', req });
    res.json({ message: 'Opportunity deleted' });
  } catch (error) {
    respondError(res, error);
  }
});

// POST /opportunities/:id/create-quotation — convert opportunity to quotation
router.post('/opportunities/:id/create-quotation', requirePermission('sales', 'add'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cid_val   = companyOf(req);
    const userId    = req.user?.userId ?? req.user?.id ?? null;

    // party_id is what quotations.customer_id actually FKs (uuid → parties).
    // The old code passed o.account_id — an integer — straight into that uuid
    // column, so a quotation either 42804'd (account set) or was created with a
    // NULL customer and no way back to a customer at all (audit C-02). Live
    // proof at the time: 0 quotations had ever been created from an opportunity.
    const oppRes = await client.query(
      `SELECT o.*,
              COALESCE(a.name, a.account_name, l.company_name) AS customer_name,
              a.party_id
       FROM opportunities o
       LEFT JOIN accounts a ON a.id = o.account_id AND a.deleted_at IS NULL
       LEFT JOIN leads    l ON l.id = o.lead_id
       WHERE o.id=$1 AND o.deleted_at IS NULL AND ($2::int IS NULL OR o.company_id=$2)
       FOR UPDATE OF o`,
      [req.params.id, cid_val]
    );
    if (!oppRes.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Opportunity not found' });
    }
    const opp = oppRes.rows[0];

    // Prevent duplicate quotation creation
    if (opp.quotation_id) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'A quotation already exists for this opportunity',
        quotation_id: opp.quotation_id,
      });
    }

    // A quotation must name a customer, so an opportunity that never got one
    // resolves (or creates) its identity here rather than producing an orphan.
    let partyId = opp.party_id ?? null;
    let customerName = opp.customer_name ?? null;
    if (!partyId) {
      if (!customerName) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: 'This opportunity has no customer. Link it to an account before raising a quotation.',
        });
      }
      const { party, account } = await resolveCustomer(client, {
        name: customerName, company_id: cid_val,
      });
      partyId = party.id;
      customerName = party.name;
      // Backfill the link so the next document doesn't have to guess again.
      await client.query(`UPDATE opportunities SET account_id = $1 WHERE id = $2`, [account.id, opp.id]);
    }

    // Quotation number came from COUNT(*)+1 against a UNIQUE column: it races
    // under concurrency and reuses numbers after a delete (audit C-37). A
    // sequence is monotonic and concurrency-safe.
    const seqRes = await client.query(`SELECT nextval('quotation_number_seq')::bigint AS n`);
    const seq = String(seqRes.rows[0].n).padStart(4, '0');
    const yr  = new Date().getFullYear();
    const qNo = `QT-${yr}-${seq}`;

    const validityDate = req.body.validity_date || null;
    const { rows: qRows } = await client.query(
      `INSERT INTO quotations
         (quotation_number, company_id, customer_id, customer_name, opportunity_id,
          quotation_date, validity_date, subtotal, tax_amount, total_amount, notes, status, created_by)
       VALUES ($1,$2,$3,$4,$5,CURRENT_DATE,$6,$7,0,$7,$8,'draft',$9) RETURNING *`,
      [qNo, cid_val, partyId, customerName, opp.id,
       validityDate, opp.expected_value || 0,
       req.body.notes || `From opportunity: ${opp.opportunity_name}`,
       userId]
    );

    // Link opportunity → quotation. Not swallowed: if this fails the quotation
    // exists with no back-reference, and the duplicate guard above (which reads
    // opp.quotation_id) would let a second one be raised.
    await client.query(
      `UPDATE opportunities SET quotation_id=$1, stage='negotiation', updated_at=NOW() WHERE id=$2`,
      [qRows[0].id, opp.id]
    );

    await client.query('COMMIT');

    logAudit({ userId, module: 'CRM', recordId: qRows[0].id, recordType: 'quotation', action: 'create', newData: { quotation_number: qRows[0].quotation_number, opportunity_id: opp.id }, req });
    import('../../../services/WorkflowNotificationService.js').then(({ notifyWorkflowEvent }) => {
      notifyWorkflowEvent('submitted', { module: 'CRM', recordId: qRows[0].id, submitterId: userId, recipientIds: [] }).catch(() => {});
    }).catch(() => {});

    res.status(201).json({ quotation: qRows[0], opportunity_id: opp.id });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

// POST /opportunities/:id/convert-to-project — "Convert to Project" on a Won
// opportunity previously only created an Operations `lifecycle_instances` stub
// (project_id always null) — no row was ever written to `projects`, so Sales
// saw a success toast but nothing existed for Projects/Finance to act on. Now
// creates a real `projects` row via the `opportunity_id` bridge column (see
// Project Master / delivery-tracker), then still creates the lifecycle
// instance for Operations tracking — but linked to the new project this time.
// Computation lives in opportunityConversion.service.js so PATCH
// /opportunities/:id/stage can auto-fire the same logic when an opportunity
// reaches 'won' (Automation Opportunity Audit §13.3) instead of this needing
// to be triggered by hand.
router.post('/opportunities/:id/convert-to-project', requirePermission('projects', 'add'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cid_val = companyOf(req);
    const userId  = req.user?.userId ?? req.user?.id ?? null;

    const result = await convertOpportunityToProject(client, req.params.id, cid_val, {
      userId, employeeId: req.user?.employee_id ?? null, userEmail: req.user?.email ?? null, userName: req.user?.name ?? null,
    });
    if (!result) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Opportunity not found' });
    }
    await client.query('COMMIT');

    if (result.already_existed) {
      return res.status(200).json(result);
    }
    logAudit({ userId, module: 'CRM', recordId: req.params.id, recordType: 'opportunity', action: 'convert_to_project', newData: { project_id: result.project.id, project_code: result.project.project_code }, req });
    res.status(201).json({ project: result.project });
  } catch (err) {
    await client.query('ROLLBACK');
    // 422 OPPORTUNITY_NOT_WON: only a Won opportunity becomes a delivery project.
    if (err instanceof ProjectSetupError) return res.status(err.status).json(setupErrorBody(err));
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

// Stats summary for CRM dashboard
router.get('/stats', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const cp  = cid != null ? [cid] : [];
    const cw  = cid != null ? 'AND company_id = $1' : '';

    const [leadsRow, oppsRow, thisMonthRow, acctRow, contactRow, prevMonthRow] = await Promise.all([
      // A lead counts as converted whether it was pushed to an opportunity
      // ('converted') or closed as business directly ('won'). Keying only on
      // 'converted' pinned this KPI to 0% forever while 4 Won leads worth
      // ₹2.8 Cr sat in the table (audit C-06). Vocabulary now comes from
      // shared/statusSets.js so it cannot drift again.
      pool.query(
        `SELECT COUNT(*) AS total_leads,
           COUNT(*) FILTER (WHERE ${sqlLeadConverted('status')}) AS converted_leads,
           COUNT(*) FILTER (WHERE ${isIn('status', LEAD_CLOSED)})  AS decided_leads
         FROM leads WHERE deleted_at IS NULL ${cw}`,
        cp
      ),
      pool.query(
        `SELECT
           COUNT(*) FILTER (WHERE ${sqlOpportunityWon('stage')}) AS won_deals,
           COALESCE(SUM(expected_value) FILTER (WHERE ${sqlOpportunityOpen('stage')}), 0) AS pipeline_value,
           COALESCE(SUM(expected_value * probability_percentage / 100.0)
             FILTER (WHERE ${sqlOpportunityOpen('stage')}), 0) AS weighted_pipeline_value,
           COALESCE(SUM(expected_value) FILTER (
             WHERE ${sqlOpportunityOpen('stage')}
               AND created_at >= DATE_TRUNC('month', NOW())
           ), 0) AS pipeline_this_month
         FROM opportunities WHERE deleted_at IS NULL ${cw}`,
        cp
      ),
      pool.query(
        `SELECT COUNT(*) AS leads_this_month
         FROM leads WHERE deleted_at IS NULL ${cw}
           AND created_at >= DATE_TRUNC('month', NOW())`,
        cp
      ),
      pool.query(
        `SELECT COUNT(*) AS total_accounts FROM accounts WHERE deleted_at IS NULL ${cw}`,
        cp
      ),
      pool.query(
        `SELECT COUNT(*) AS total_contacts FROM contacts WHERE deleted_at IS NULL ${cw}`,
        cp
      ),
      pool.query(
        `SELECT COALESCE(SUM(expected_value) FILTER (
           WHERE ${sqlOpportunityOpen('stage')}
             AND created_at >= DATE_TRUNC('month', NOW() - INTERVAL '1 month')
             AND created_at <  DATE_TRUNC('month', NOW())
         ), 0) AS pipeline_prev_month
         FROM opportunities WHERE deleted_at IS NULL ${cw}`,
        cp
      ),
    ]);

    const totalLeads        = parseInt(leadsRow.rows[0].total_leads)          || 0;
    const convertedLeads    = parseInt(leadsRow.rows[0].converted_leads)      || 0;
    const wonDeals          = parseInt(oppsRow.rows[0].won_deals)             || 0;
    const pipelineValue     = parseFloat(oppsRow.rows[0].pipeline_value)      || 0;
    const pipelineThisMonth = parseFloat(oppsRow.rows[0].pipeline_this_month) || 0;
    const pipelinePrevMonth = parseFloat(prevMonthRow.rows[0].pipeline_prev_month) || 0;
    // Denominator is DECIDED leads (converted + lost), not all leads — a lead
    // still in flight is not a failed conversion, and counting it as one
    // understates the rate. This must stay identical to
    // leadsRepository.getConversionRate(), which /analytics/conversion-rate
    // serves: publishing the same KPI under two different denominators is the
    // defect this remediation exists to remove, not to reintroduce.
    const decidedLeads = parseInt(leadsRow.rows[0].decided_leads) || 0;
    const convRate = decidedLeads > 0
      ? parseFloat((convertedLeads / decidedLeads * 100).toFixed(1))
      : null;
    const pipelineChange = pipelinePrevMonth > 0
      ? parseFloat(((pipelineThisMonth - pipelinePrevMonth) / pipelinePrevMonth * 100).toFixed(1))
      : null;

    res.json({
      total_leads:      totalLeads,
      leads_this_month: parseInt(thisMonthRow.rows[0].leads_this_month) || 0,
      won_deals:        wonDeals,
      pipeline_value:   pipelineValue,
      weighted_pipeline_value: parseFloat(oppsRow.rows[0].weighted_pipeline_value) || 0,
      conversion_rate:  convRate,
      pipeline_change:  pipelineChange,
      total_accounts:   parseInt(acctRow.rows[0].total_accounts)        || 0,
      total_contacts:   parseInt(contactRow.rows[0].total_contacts)     || 0,
    });
  } catch (error) { respondError(res, error); }
});

// Analytics
router.get('/analytics/leads-by-source', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const data = await leadsRepository.getLeadsBySource(companyOf(req));
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/analytics/conversion-rate', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const data = await leadsRepository.getConversionRate(companyOf(req));
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/analytics/pipeline-value', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const data = await opportunitiesRepository.getPipelineValue(companyOf(req));
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/analytics/avg-deal-size', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const data = await opportunitiesRepository.getAverageDealSize(companyOf(req));
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * Lead analytics for the CRM dashboard — every widget in one round trip.
 *
 * Query: ?fy=<FY start year>&assigned_to=<employee id>
 * The financial year runs from crm_settings.fiscal_year_start_month (India: April),
 * so FY 2026 = 01 Apr 2026 → 31 Mar 2027.
 *
 * A lead's value is COALESCE(estimated_value, sum of its linked opportunities, 0):
 * leads captured before `estimated_value` existed still price off their opportunity.
 */
router.get('/analytics/lead-dashboard', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);

    let fyStartMonth = 4;
    if (cid != null) {
      const { rows } = await pool
        .query('SELECT fiscal_year_start_month FROM crm_settings WHERE company_id = $1', [cid])
        .catch(() => ({ rows: [] }));
      const m = parseInt(rows[0]?.fiscal_year_start_month, 10);
      if (m >= 1 && m <= 12) fyStartMonth = m;
    }

    const now = new Date();
    const currentFy = (now.getMonth() + 1) >= fyStartMonth ? now.getFullYear() : now.getFullYear() - 1;

    // Financial years that actually carry pipeline, newest first. Drives the
    // selector, and picks the default: the current FY when it has data, else the
    // most recent FY that does — otherwise the dashboard opens blank whenever the
    // FY has just rolled over.
    const { rows: fyRows } = await pool.query(
      `SELECT DISTINCT
              EXTRACT(YEAR FROM (d - make_interval(months => $2::int - 1)))::int AS fy
         FROM (
           SELECT created_at::date AS d FROM leads
            WHERE deleted_at IS NULL AND ($1::int IS NULL OR company_id = $1)
           UNION ALL
           SELECT created_at::date FROM opportunities
            WHERE deleted_at IS NULL AND ($1::int IS NULL OR company_id = $1)
         ) x
        ORDER BY 1 DESC`,
      [cid, fyStartMonth]
    ).catch(() => ({ rows: [] }));

    const fyOptions = fyRows.map(r => r.fy);

    const fyRaw = parseInt(req.query.fy, 10);
    const fy = fyRaw >= 1990 && fyRaw <= 2999
      ? fyRaw
      : (fyOptions.includes(currentFy) ? currentFy : (fyOptions[0] ?? currentFy));

    let assignedTo = null;
    if (req.query.assigned_to) {
      if (!/^\d+$/.test(String(req.query.assigned_to))) {
        return res.status(400).json({ error: 'assigned_to must be an employee id' });
      }
      assignedTo = parseInt(req.query.assigned_to, 10);
    }

    const params = [cid, fy, fyStartMonth, assignedTo];

    const { rows } = await pool.query(
      `
      WITH b AS (
        SELECT make_date($2::int, $3::int, 1)                               AS fy_start,
               (make_date($2::int, $3::int, 1) + INTERVAL '1 year')::date   AS fy_end
      ),
      months AS (
        SELECT generate_series(
                 (SELECT fy_start FROM b)::timestamp,
                 (SELECT fy_end   FROM b)::timestamp - INTERVAL '1 day',
                 INTERVAL '1 month'
               )::date AS m
      ),
      lv AS (
        SELECT l.id,
               l.status,
               l.zone,
               l.created_at,
               COALESCE(l.assigned_to, l.owner_id)                          AS owner,
               COALESCE(l.estimated_value, o.opp_value, 0)::numeric         AS lead_value
          FROM leads l
          LEFT JOIN LATERAL (
                 SELECT SUM(o2.expected_value) AS opp_value
                   FROM opportunities o2
                  WHERE o2.lead_id = l.id AND o2.deleted_at IS NULL
               ) o ON TRUE
         WHERE l.deleted_at IS NULL
           AND ($1::int IS NULL OR l.company_id = $1)
           AND l.created_at >= (SELECT fy_start FROM b)
           AND l.created_at <  (SELECT fy_end   FROM b)
           AND ($4::int IS NULL OR COALESCE(l.assigned_to, l.owner_id) = $4::int)
      ),
      opp AS (
        SELECT o.stage, o.expected_value
          FROM opportunities o
         WHERE o.deleted_at IS NULL
           AND ($1::int IS NULL OR o.company_id = $1)
           AND o.created_at >= (SELECT fy_start FROM b)
           AND o.created_at <  (SELECT fy_end   FROM b)
           AND ($4::int IS NULL OR o.assigned_to = $4::int)
      )
      SELECT
        (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
           SELECT s.stage,
                  COUNT(opp.stage)::int                          AS count,
                  COALESCE(SUM(opp.expected_value), 0)::float8   AS value
             FROM (VALUES ('Prospecting',1),('Qualification',2),
                          ('Proposal',3),('Negotiation',4)) AS s(stage, ord)
             LEFT JOIN opp ON LOWER(opp.stage) = LOWER(s.stage)
            GROUP BY s.stage, s.ord
            ORDER BY s.ord
        ) t) AS funnel,

        (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
           SELECT to_char(m.m, 'Mon YY')                         AS month,
                  COUNT(lv.id)::int                              AS count,
                  COALESCE(SUM(lv.lead_value), 0)::float8        AS value
             FROM months m
             LEFT JOIN lv ON date_trunc('month', lv.created_at)::date = m.m
            GROUP BY m.m
            ORDER BY m.m
        ) t) AS monthly,

        (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
           SELECT COALESCE(e.name, 'Unassigned')                 AS name,
                  COUNT(lv.id)::int                              AS count,
                  COALESCE(SUM(lv.lead_value), 0)::float8        AS value
             FROM lv
             LEFT JOIN employees e ON e.id = lv.owner
            GROUP BY COALESCE(e.name, 'Unassigned')
            ORDER BY 2 DESC
            LIMIT 12
        ) t) AS by_user,

        (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
           SELECT to_char(m.m, 'Mon YY') AS month,
                  COUNT(lv.id) FILTER (WHERE LOWER(lv.status) IN ('converted','won'))::int        AS won_count,
                  COUNT(lv.id) FILTER (WHERE LOWER(lv.status) IN ('lost','unqualified'))::int     AS lost_count,
                  COALESCE(SUM(lv.lead_value) FILTER (WHERE LOWER(lv.status) IN ('converted','won')), 0)::float8    AS won_value,
                  COALESCE(SUM(lv.lead_value) FILTER (WHERE LOWER(lv.status) IN ('lost','unqualified')), 0)::float8 AS lost_value
             FROM months m
             LEFT JOIN lv ON date_trunc('month', lv.created_at)::date = m.m
            GROUP BY m.m
            ORDER BY m.m
        ) t) AS won_lost,

        (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
           SELECT r.bucket,
                  COUNT(lv.id)::int                              AS count,
                  COALESCE(SUM(lv.lead_value), 0)::float8        AS value
             FROM (VALUES ('0-10L',1),('10-25L',2),('25-50L',3),
                          ('50L+',4),('Unvalued',5)) AS r(bucket, ord)
             LEFT JOIN lv ON r.bucket = (CASE
                    WHEN lv.lead_value <= 0       THEN 'Unvalued'
                    WHEN lv.lead_value < 1000000  THEN '0-10L'
                    WHEN lv.lead_value < 2500000  THEN '10-25L'
                    WHEN lv.lead_value < 5000000  THEN '25-50L'
                    ELSE '50L+' END)
            GROUP BY r.bucket, r.ord
            ORDER BY r.ord
        ) t) AS by_range,

        (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
           SELECT COALESCE(NULLIF(TRIM(lv.zone), ''), 'Unassigned') AS zone,
                  COUNT(lv.id)::int                                 AS count,
                  COALESCE(SUM(lv.lead_value), 0)::float8           AS value
             FROM lv
            GROUP BY 1
            ORDER BY 2 DESC
        ) t) AS by_zone,

        -- Enquiry status breakdown. Grouped on the status column as it actually
        -- is rather than against a fixed list, because the live data carries
        -- statuses the UI never offered (Won / Lost / Negotiation) and a fixed
        -- list would silently drop them from the chart.
        (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
           SELECT INITCAP(COALESCE(NULLIF(TRIM(lv.status), ''), 'Unknown')) AS status,
                  COUNT(lv.id)::int                                         AS count,
                  COALESCE(SUM(lv.lead_value), 0)::float8                   AS value
             FROM lv
            GROUP BY 1
            ORDER BY 2 DESC
        ) t) AS by_status
      `,
      params
    );

    // Owners that actually carry pipeline — an "All" list of every employee
    // would be unusable, and a name with no leads filters to an empty dashboard.
    const { rows: owners } = await pool.query(
      `SELECT DISTINCT e.id, e.name
         FROM employees e
        WHERE ($1::int IS NULL OR e.company_id = $1)
          AND LOWER(COALESCE(e.status, 'active')) IN ('active','probation')
          AND (
            EXISTS (SELECT 1 FROM leads l
                     WHERE COALESCE(l.assigned_to, l.owner_id) = e.id
                       AND l.deleted_at IS NULL
                       AND ($1::int IS NULL OR l.company_id = $1))
            OR
            EXISTS (SELECT 1 FROM opportunities o
                     WHERE o.assigned_to = e.id
                       AND o.deleted_at IS NULL
                       AND ($1::int IS NULL OR o.company_id = $1))
          )
        ORDER BY e.name`,
      [cid]
    ).catch(() => ({ rows: [] }));

    const r = rows[0] || {};
    res.json({
      fy,
      current_fy: currentFy,
      fy_options: fyOptions,
      fiscal_year_start_month: fyStartMonth,
      owners,
      funnel:    r.funnel    || [],
      monthly:   r.monthly   || [],
      by_user:   r.by_user   || [],
      won_lost:  r.won_lost  || [],
      by_range:  r.by_range  || [],
      by_zone:   r.by_zone   || [],
      by_status: r.by_status || [],
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ── Marketing dashboard views ─────────────────────────────────────────────────
router.get('/delivery-tracker', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    // The column is `order_status`, not `status` — this referenced a column
    // that does not exist on sales_orders, and the failure was swallowed twice
    // (a `.catch()` on the query AND a bare `catch { res.json([]) }`), so the
    // Delivery Tracker has always rendered an empty list. Status vocabulary now
    // comes from statusSets rather than an inline literal.
    const { rows } = await pool.query(
      `SELECT so.id, so.order_number, so.order_status AS status, so.total_amount,
              p.name AS customer_name, so.delivery_date, so.created_at
       FROM sales_orders so
       LEFT JOIN parties p ON p.id = so.customer_id
       WHERE ($1::int IS NULL OR so.company_id=$1)
         AND so.deleted_at IS NULL
         AND ${sqlSalesOrderBooked('so.order_status')}
       ORDER BY so.delivery_date NULLS LAST LIMIT 200`,
      [cid]
    );
    res.json(rows);
  } catch (error) { respondError(res, error); }
});

router.get('/marketing-dashboard', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const [leadRows, campRows] = await Promise.all([
      pool.query(
        `SELECT source, status, COUNT(*) AS count, COALESCE(SUM(estimated_value),0) AS value
         FROM leads WHERE ($1::int IS NULL OR company_id=$1)
         GROUP BY source, status ORDER BY count DESC LIMIT 50`,
        [cid]
      ).catch(() => ({ rows: [] })),
      pool.query(
        `SELECT name, status, budget, actual_cost, leads_generated, created_at
         FROM marketing_campaigns WHERE ($1::int IS NULL OR company_id=$1)
         ORDER BY created_at DESC LIMIT 20`,
        [cid]
      ).catch(() => ({ rows: [] })),
    ]);
    res.json({ leads: leadRows.rows, campaigns: campRows.rows });
  } catch { res.json({ leads: [], campaigns: [] }); }
});

router.get('/orders-won-lost', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { rows } = await pool.query(
      `SELECT o.id, o.opportunity_name AS title, o.stage, o.expected_value AS value,
              o.expected_closing_date, o.closed_date,
              COALESCE(a.name, a.account_name) AS customer_name,
              e.first_name || ' ' || COALESCE(e.last_name,'') AS owner_name
       FROM opportunities o
       LEFT JOIN accounts a  ON a.id = o.account_id AND a.deleted_at IS NULL
       LEFT JOIN employees e ON e.id = o.assigned_to
       WHERE ($1::int IS NULL OR o.company_id=$1)
         AND LOWER(o.stage) IN ('won','lost')
         AND o.deleted_at IS NULL
       ORDER BY o.closed_date DESC NULLS LAST LIMIT 200`,
      [cid]
    ).catch(() => ({ rows: [] }));
    res.json(rows);
  } catch { res.json([]); }
});

router.get('/pursuit-list', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { rows } = await pool.query(
      `SELECT o.id, o.opportunity_name AS title, o.stage, o.expected_value AS value,
              o.expected_closing_date, o.probability_percentage,
              COALESCE(a.name, a.account_name) AS customer_name,
              e.first_name || ' ' || COALESCE(e.last_name,'') AS owner_name
       FROM opportunities o
       LEFT JOIN accounts a  ON a.id = o.account_id AND a.deleted_at IS NULL
       LEFT JOIN employees e ON e.id = o.assigned_to
       WHERE ($1::int IS NULL OR o.company_id=$1)
         AND LOWER(o.stage) NOT IN ('won','lost')
         AND o.deleted_at IS NULL
       ORDER BY o.expected_value DESC NULLS LAST LIMIT 200`,
      [cid]
    ).catch(() => ({ rows: [] }));
    res.json(rows);
  } catch { res.json([]); }
});

router.get('/user-performance', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { rows } = await pool.query(
      `SELECT e.first_name || ' ' || COALESCE(e.last_name,'') AS name,
              e.department,
              COUNT(o.id)                                                     AS total_opportunities,
              COUNT(o.id) FILTER (WHERE LOWER(o.stage)='won')               AS won,
              COALESCE(SUM(o.expected_value) FILTER (WHERE LOWER(o.stage)='won'), 0) AS revenue_won,
              ROUND(COUNT(o.id) FILTER (WHERE LOWER(o.stage)='won')::numeric /
                    NULLIF(COUNT(o.id),0) * 100, 1)                          AS win_rate,
              COUNT(o.id) FILTER (WHERE LOWER(o.stage)='lost')              AS lost,
              COALESCE(SUM(o.expected_value)
                FILTER (WHERE LOWER(o.stage) NOT IN ('won','lost')), 0)      AS active_pipeline
       FROM employees e
       LEFT JOIN opportunities o
         ON o.assigned_to = e.id
         AND o.deleted_at IS NULL
         AND ($1::int IS NULL OR o.company_id=$1)
       WHERE LOWER(COALESCE(e.status,'active')) IN ('active','probation')
         AND ($1::int IS NULL OR e.company_id=$1)
       GROUP BY e.id, e.first_name, e.last_name, e.department
       HAVING COUNT(o.id) > 0
       ORDER BY revenue_won DESC LIMIT 50`,
      [cid]
    ).catch(() => ({ rows: [] }));
    res.json(rows);
  } catch { res.json([]); }
});

// ── CRM Settings ──────────────────────────────────────────────────────────────
router.get('/settings', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const result = await pool.query(
      'SELECT * FROM crm_settings WHERE company_id = $1',
      [companyId]
    );
    res.json({ data: result.rows[0] ?? null });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/settings', allowRoles('admin', 'super_admin'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    if (!companyId) return res.status(400).json({ error: 'company_id required' });

    const {
      default_currency, deal_scoring_enabled, lead_lifetime_days, auto_assign_owner,
      duplicate_detection, activity_reminders,
      lead_sources, lead_statuses, default_lead_score, auto_score_on_create,
      fiscal_year_start, deal_probability_auto_update, show_lost_reasons, show_win_reasons,
      required_fields_to_close,
      email_tracking_enabled, email_open_tracking, email_click_tracking, bcc_crm_email,
      lead_assignment_method, stale_lead_alert_days, auto_close_lost_after_days,
      default_report_period, include_lost_in_pipeline,
    } = req.body;

    const result = await pool.query(`
      INSERT INTO crm_settings (
        company_id,
        default_currency, deal_scoring_enabled, lead_lifetime_days, auto_assign_owner,
        duplicate_detection, activity_reminders,
        lead_sources, lead_statuses, default_lead_score, auto_score_on_create,
        fiscal_year_start, deal_probability_auto_update, show_lost_reasons, show_win_reasons,
        required_fields_to_close,
        email_tracking_enabled, email_open_tracking, email_click_tracking, bcc_crm_email,
        lead_assignment_method, stale_lead_alert_days, auto_close_lost_after_days,
        default_report_period, include_lost_in_pipeline,
        updated_at
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,NOW()
      )
      ON CONFLICT (company_id) DO UPDATE SET
        default_currency            = EXCLUDED.default_currency,
        deal_scoring_enabled        = EXCLUDED.deal_scoring_enabled,
        lead_lifetime_days          = EXCLUDED.lead_lifetime_days,
        auto_assign_owner           = EXCLUDED.auto_assign_owner,
        duplicate_detection         = EXCLUDED.duplicate_detection,
        activity_reminders          = EXCLUDED.activity_reminders,
        lead_sources                = EXCLUDED.lead_sources,
        lead_statuses               = EXCLUDED.lead_statuses,
        default_lead_score          = EXCLUDED.default_lead_score,
        auto_score_on_create        = EXCLUDED.auto_score_on_create,
        fiscal_year_start           = EXCLUDED.fiscal_year_start,
        deal_probability_auto_update = EXCLUDED.deal_probability_auto_update,
        show_lost_reasons           = EXCLUDED.show_lost_reasons,
        show_win_reasons            = EXCLUDED.show_win_reasons,
        required_fields_to_close    = EXCLUDED.required_fields_to_close,
        email_tracking_enabled      = EXCLUDED.email_tracking_enabled,
        email_open_tracking         = EXCLUDED.email_open_tracking,
        email_click_tracking        = EXCLUDED.email_click_tracking,
        bcc_crm_email               = EXCLUDED.bcc_crm_email,
        lead_assignment_method      = EXCLUDED.lead_assignment_method,
        stale_lead_alert_days       = EXCLUDED.stale_lead_alert_days,
        auto_close_lost_after_days  = EXCLUDED.auto_close_lost_after_days,
        default_report_period       = EXCLUDED.default_report_period,
        include_lost_in_pipeline    = EXCLUDED.include_lost_in_pipeline,
        updated_at                  = NOW()
      RETURNING *
    `, [
      companyId,
      default_currency          ?? 'INR',
      deal_scoring_enabled      ?? true,
      lead_lifetime_days        ?? 90,
      auto_assign_owner         ?? false,
      duplicate_detection       ?? true,
      activity_reminders        ?? true,
      lead_sources              ?? ['Website','Referral','LinkedIn','Cold Call','Exhibition','Direct'],
      lead_statuses             ?? ['New','Contacted','Qualified','Unqualified','Converted'],
      default_lead_score        ?? 0,
      auto_score_on_create      ?? true,
      fiscal_year_start         ?? 4,
      deal_probability_auto_update ?? true,
      show_lost_reasons         ?? true,
      show_win_reasons          ?? true,
      required_fields_to_close  ?? ['value','expected_close_date'],
      email_tracking_enabled    ?? false,
      email_open_tracking       ?? false,
      email_click_tracking      ?? false,
      bcc_crm_email             ?? null,
      lead_assignment_method    ?? 'manual',
      stale_lead_alert_days     ?? 7,
      auto_close_lost_after_days ?? 0,
      default_report_period     ?? 'this_month',
      include_lost_in_pipeline  ?? false,
    ]);

    res.json({ data: result.rows[0] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ── CSV Exports ───────────────────────────────────────────────────────────────
// The leads export lives with the other /leads routes, above '/leads/:id' — it
// cannot be registered here or the :id route swallows it.

// ── IEM Won / Lost Leads report ─────────────────────────────────────────────────
// A closed-enquiry grid: leads whose linked opportunity closed Won or Lost (or the
// lead itself was marked Unqualified). "IEM No" is a deterministic display number
// derived from the fiscal year of creation + the lead id — leads carry no number
// column of their own. Value prefers the won opportunity's expected_value, then the
// lead's own estimated_value / value, then any linked opportunity value.
//
// Filters (all optional): user (assigned_to), status (won|lost|all), min_value /
// max_value (in LAKHS), fy (fiscal-year start year, e.g. 2025 → 01 Apr 2025…31 Mar 2026).
// Everything is company-scoped via req.scope.company_id (NULL for superadmin = all).
const buildWonLostLeadsQuery = (cid, q) => {
  const params = [cid];                         // $1 = company id
  const inner  = [];                            // conditions applied before deriving status/value
  const outer  = [];                            // conditions applied on the derived columns

  if (q.user) { params.push(parseInt(q.user, 10)); inner.push(`AND l.assigned_to = $${params.length}`); }

  if (q.fy) {
    const y = parseInt(q.fy, 10);
    params.push(`${y}-04-01`);      const s = params.length;
    params.push(`${y + 1}-04-01`);  const e = params.length;
    inner.push(`AND l.created_at >= $${s} AND l.created_at < $${e}`);
  }

  const status = (q.status || '').toLowerCase();
  if (status === 'won' || status === 'lost') {
    params.push(status.charAt(0).toUpperCase() + status.slice(1));
    outer.push(`AND status = $${params.length}`);
  }

  // min/max are lakhs → convert to rupees for comparison against the derived value.
  if (q.min_value !== undefined && q.min_value !== '') {
    params.push(parseFloat(q.min_value) * 100000); outer.push(`AND value >= $${params.length}`);
  }
  if (q.max_value !== undefined && q.max_value !== '') {
    params.push(parseFloat(q.max_value) * 100000); outer.push(`AND value <= $${params.length}`);
  }

  const sql = `
    WITH o_agg AS (
      SELECT lead_id,
             BOOL_OR(LOWER(stage) = 'won')  AS has_won,
             BOOL_OR(LOWER(stage) = 'lost') AS has_lost,
             SUM(expected_value) FILTER (WHERE LOWER(stage) = 'won')  AS won_value,
             SUM(expected_value)                                      AS opp_value,
             MAX(closed_date) FILTER (WHERE LOWER(stage) IN ('won','lost')) AS closed_date
        FROM opportunities
       WHERE deleted_at IS NULL AND lead_id IS NOT NULL
       GROUP BY lead_id
    ),
    base AS (
      SELECT
        l.id,
        'IEM/' ||
          CASE WHEN EXTRACT(MONTH FROM l.created_at) >= 4
               THEN EXTRACT(YEAR FROM l.created_at)::int
               ELSE EXTRACT(YEAR FROM l.created_at)::int - 1 END
          || '/' || LPAD(l.id::text, 4, '0')                                    AS iem_no,
        l.company_name                                                          AS customer,
        l.contact_person                                                        AS contact,
        l.phone,
        l.email,
        l.lead_source                                                           AS channel,
        CASE WHEN COALESCE(o.has_won, false) OR LOWER(l.status) = 'won'
             THEN 'Won' ELSE 'Lost' END                                         AS status,
        COALESCE(NULLIF(o.won_value, 0), NULLIF(l.estimated_value, 0),
                 o.opp_value, 0)                                                AS value,
        l.created_at,
        o.closed_date,
        l.assigned_to,
        e.name                                                                  AS assigned_to_name,
        l.industry, l.location, l.zone, l.lead_score, l.notes
      FROM leads l
      LEFT JOIN o_agg     o ON o.lead_id    = l.id
      LEFT JOIN employees e ON e.id         = l.assigned_to
      WHERE l.deleted_at IS NULL
        AND ($1::int IS NULL OR l.company_id = $1)
        AND (COALESCE(o.has_won, false) OR COALESCE(o.has_lost, false)
             OR LOWER(l.status) IN ('won', 'lost', 'unqualified'))
        ${inner.join('\n        ')}
    )
    SELECT * FROM base
    WHERE 1 = 1
      ${outer.join('\n      ')}
    ORDER BY created_at DESC`;

  return { sql, params };
};

router.get('/won-lost-leads', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { sql, params } = buildWonLostLeadsQuery(cid, req.query);
    const { rows } = await pool.query(sql, params);
    const total_value = rows.reduce((s, r) => s + (parseFloat(r.value) || 0), 0);
    res.json({
      data: rows,
      total_value,
      count: rows.length,
      won_count:  rows.filter(r => r.status === 'Won').length,
      lost_count: rows.filter(r => r.status === 'Lost').length,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/won-lost-leads/filters', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);

    const users = await pool.query(
      `SELECT DISTINCT e.id, e.name
         FROM leads l
         JOIN employees e ON e.id = l.assigned_to
        WHERE l.deleted_at IS NULL
          AND ($1::int IS NULL OR l.company_id = $1)
          AND e.name IS NOT NULL
        ORDER BY e.name`,
      [cid]
    );

    const years = await pool.query(
      `SELECT DISTINCT
              CASE WHEN EXTRACT(MONTH FROM created_at) >= 4
                   THEN EXTRACT(YEAR FROM created_at)::int
                   ELSE EXTRACT(YEAR FROM created_at)::int - 1 END AS fy
         FROM leads
        WHERE deleted_at IS NULL
          AND ($1::int IS NULL OR company_id = $1)
        ORDER BY fy DESC`,
      [cid]
    );

    res.json({
      users: users.rows,
      fiscal_years: years.rows.map(r => ({ value: r.fy, label: `FY ${r.fy}-${String((r.fy + 1) % 100).padStart(2, '0')}` })),
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/won-lost-leads/export', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { sql, params } = buildWonLostLeadsQuery(cid, req.query);
    const { rows } = await pool.query(sql, params);

    const d = v => (v ? new Date(v).toISOString().split('T')[0] : '');
    const data = rows.map(r => ({
      'IEM No':     r.iem_no,
      Customer:     r.customer || '',
      'Created On': d(r.created_at),
      Status:       r.status,
      'Value (₹)':  Number(r.value || 0),
      Contact:      r.contact || '',
      Phone:        r.phone || 'NA',
      Email:        r.email || 'NA',
      Channel:      r.channel || '',
    }));
    // Footer total row summing Value.
    const total_value = rows.reduce((s, r) => s + (parseFloat(r.value) || 0), 0);
    data.push({ 'IEM No': '', Customer: '', 'Created On': '', Status: 'TOTAL', 'Value (₹)': total_value, Contact: '', Phone: '', Email: '', Channel: '' });

    const XLSX = (await import('xlsx')).default;
    const ws = XLSX.utils.json_to_sheet(data);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Won-Lost Leads');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="won_lost_leads_${Date.now()}.xlsx"`);
    res.send(buf);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ── CRM Activities CRUD ───────────────────────────────────────────────────────

router.get('/activities', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const cid         = companyOf(req);
    const type        = req.query.type        || '';
    const lead_id     = req.query.lead_id     || null;
    const opp_id      = req.query.opportunity_id || null;
    const account_id  = req.query.account_id  || null;
    const search      = req.query.search      || '';

    let q = `
      SELECT ca.*,
             e.name      AS performed_by_name,
             l.company_name AS lead_name,
             o.opportunity_name,
             COALESCE(a.name, a.account_name) AS account_name
      FROM crm_activities ca
      LEFT JOIN employees    e ON e.id  = ca.performed_by
      LEFT JOIN leads        l ON l.id  = ca.lead_id
      LEFT JOIN opportunities o ON o.id = ca.opportunity_id
      LEFT JOIN accounts      a ON a.id = ca.account_id AND a.deleted_at IS NULL
      WHERE ($1::int IS NULL OR ca.company_id = $1)
        AND ca.deleted_at IS NULL
    `;
    const params = [cid];
    let n = 2;

    if (type)       { q += ` AND ca.activity_type = $${n++}`;   params.push(type); }
    if (lead_id)    { q += ` AND ca.lead_id = $${n++}`;         params.push(lead_id); }
    if (opp_id)     { q += ` AND ca.opportunity_id = $${n++}`;  params.push(opp_id); }
    if (account_id) { q += ` AND ca.account_id = $${n++}`;      params.push(account_id); }
    if (search)     {
      q += ` AND (ca.subject ILIKE $${n} OR ca.description ILIKE $${n})`;
      params.push(`%${search}%`); n++;
    }

    q += ` ORDER BY ca.activity_date DESC NULLS LAST LIMIT 200`;

    // No `.catch(() => ({ rows: [] }))`. `crm_activities` did not exist in any
    // migration, and swallowing that error meant the endpoint returned 200 with
    // an empty list forever — indistinguishable from "nothing logged yet" — for
    // a feature with a complete CRUD UI on top of it (audit C-04). The table is
    // created by migration 20260819000002; a failure here must now surface.
    const { rows } = await pool.query(q, params);
    res.json({ activities: rows });
  } catch (error) { respondError(res, error); }
});

router.post('/activities', requirePermission('crm', 'add'), async (req, res) => {
  try {
    const cid    = companyOf(req);
    const userId = req.user?.userId ?? req.user?.id;
    const {
      activity_type, subject, description, activity_date,
      duration_mins, lead_id, opportunity_id, account_id, contact_id,
    } = req.body;

    if (!activity_type) return res.status(400).json({ error: 'activity_type is required' });

    // performed_by FKs employees — the list query joins `employees e ON
    // e.id = ca.performed_by` for the display name, so writing a users.id here
    // is the stock_ledger.created_by bug in a new place.
    const { rows } = await pool.query(
      `INSERT INTO crm_activities
         (company_id, activity_type, subject, description, activity_date, duration_mins,
          lead_id, opportunity_id, account_id, contact_id, performed_by, created_by, next_followup_date)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING *`,
      [cid, activity_type, subject || null, description || null,
       activity_date || new Date().toISOString(), duration_mins || null,
       lead_id || null, opportunity_id || null, account_id || null, contact_id || null,
       req.user?.employee_id ?? null, userId, req.body.next_followup_date || null]
    );
    logAudit({ userId, module: 'CRM', recordId: rows[0].id, recordType: 'activity', action: 'create',
               newData: { activity_type, subject: subject || null }, req });
    res.status(201).json(rows[0]);
  } catch (error) { respondError(res, error); }
});

router.put('/activities/:id', requirePermission('crm', 'edit'), captureBefore('crm_activities'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const {
      activity_type, subject, description, activity_date, duration_mins,
    } = req.body;
    const { rows } = await pool.query(
      `UPDATE crm_activities
       SET activity_type  = COALESCE($1, activity_type),
           subject        = COALESCE($2, subject),
           description    = COALESCE($3, description),
           activity_date  = COALESCE($4, activity_date),
           duration_mins  = COALESCE($5, duration_mins),
           updated_at     = NOW()
       WHERE id = $6 AND ($7::int IS NULL OR company_id = $7)
       RETURNING *`,
      [activity_type || null, subject || null, description || null,
       activity_date || null, duration_mins || null, req.params.id, cid]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Activity not found' });
    res.json(rows[0]);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

router.delete('/activities/:id', requirePermission('crm', 'delete'), captureBefore('crm_activities'), async (req, res) => {
  try {
    const cid = companyOf(req);
    await pool.query(
      `UPDATE crm_activities SET deleted_at = NOW()
       WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`,
      [req.params.id, cid]
    );
    res.json({ message: 'Activity deleted' });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ── Customer 360 — single-call comprehensive account view ─────────────────────
/**
 * GET /api/crm/timeline — activities directly attached to one or more entities.
 *
 * Query keys are the entity columns themselves (lead_id, opportunity_id,
 * ticket_id, quotation_id, …) and are OR-ed: an activity on an opportunity
 * belongs to that opportunity's history whether or not it also names the
 * account. Requiring every supplied key to match would return almost nothing.
 */
router.get('/timeline', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const filters = {};
    for (const k of TIMELINE_KEYS) {
      if (req.query[k] !== undefined && req.query[k] !== '') filters[k] = req.query[k];
    }
    if (!Object.keys(filters).length) {
      // Refusing beats returning every activity in the tenant: an unfiltered
      // timeline is not a useful answer and is an expensive accident.
      return res.status(400).json({
        error: `Supply at least one of: ${TIMELINE_KEYS.join(', ')}`,
      });
    }
    const rows = await timelineFor(pool, {
      companyId: companyOf(req), filters,
      from: req.query.from, to: req.query.to, limit: req.query.limit,
      types: req.query.types ? String(req.query.types).split(',') : undefined,
    });
    res.json({ count: rows.length, filters, data: rows });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/**
 * GET /api/crm/timeline/customer/:accountId — the whole customer history.
 *
 * Resolves the account's opportunities, leads, quotations, orders and projects
 * first, then returns every activity attached to ANY of them. This is the
 * question Customer 360 asks and the one that could not be answered while the
 * seven activity tables had no common read model.
 */
router.get('/timeline/customer/:accountId', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const accountId = parseInt(req.params.accountId, 10);
    if (!Number.isInteger(accountId)) return res.status(400).json({ error: 'accountId must be an integer' });

    // Scope check before reading history: the timeline crosses tables whose own
    // company_id is inherited, so the account is the boundary to enforce.
    const cid = companyOf(req);
    const { rows: [acct] } = await pool.query(
      `SELECT id FROM accounts WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)`,
      [accountId, cid]
    );
    if (!acct) return res.status(404).json({ error: 'Account not found' });

    const result = await customerTimeline(pool, {
      companyId: cid, accountId,
      from: req.query.from, to: req.query.to, limit: req.query.limit,
      types: req.query.types ? String(req.query.types).split(',') : undefined,
    });
    res.json(result);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.get('/customer-360/:accountId', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const { accountId } = req.params;
    const cid = companyOf(req);

    // Every query below is company-scoped. Previously only the invoice lookup
    // was: the account, its contacts, its opportunities and its emails were
    // fetched on id alone, so any authenticated user could read another
    // tenant's customer by walking ids (audit C-07 — proven against a synthetic
    // second tenant).
    const accRes = await pool.query(
      `SELECT a.*, p.party_code, p.gstin, p.credit_limit, p.payment_terms
         FROM accounts a
         LEFT JOIN parties p ON p.id = a.party_id
        WHERE a.id = $1 AND a.deleted_at IS NULL
          AND ($2::int IS NULL OR a.company_id = $2)`,
      [accountId, cid]
    );
    if (!accRes.rows[0]) return res.status(404).json({ error: 'Account not found' });
    const account = accRes.rows[0];

    // Invoices join on the canonical customer id, not on a name string.
    // The old predicate was `LOWER(customer_name) = LOWER($2)` against a column
    // that does not exist on `invoices` (it is `party_name`), so the query threw
    // 42703 every time, Promise.allSettled swallowed it, and the Invoices panel
    // rendered an empty "no records" state permanently (audit C-11).
    const [contactsRes, oppsRes, emailsRes, activitiesRes, invoicesRes, quotesRes, ordersRes] =
      await Promise.all([
        pool.query(
          `SELECT * FROM contacts
            WHERE account_id = $1 AND deleted_at IS NULL
              AND ($2::int IS NULL OR company_id = $2)
            ORDER BY is_primary DESC, created_at DESC`,
          [accountId, cid]
        ),
        pool.query(
          `SELECT * FROM opportunities
            WHERE account_id = $1 AND deleted_at IS NULL
              AND ($2::int IS NULL OR company_id = $2)
            ORDER BY created_at DESC`,
          [accountId, cid]
        ),
        pool.query(
          `SELECT * FROM crm_emails
            WHERE account_id = $1
              AND ($2::int IS NULL OR company_id = $2)
            ORDER BY sent_at DESC LIMIT 10`,
          [accountId, cid]
        ),
        pool.query(
          `SELECT ca.*, e.name AS performed_by_name
             FROM crm_activities ca
             LEFT JOIN employees e ON e.id = ca.performed_by
            WHERE ca.account_id = $1 AND ca.deleted_at IS NULL
              AND ($2::int IS NULL OR ca.company_id = $2)
            ORDER BY ca.activity_date DESC LIMIT 20`,
          [accountId, cid]
        ),
        pool.query(
          `SELECT i.* FROM invoices i
            WHERE i.customer_id = $1 AND i.deleted_at IS NULL
              AND ($2::int IS NULL OR i.company_id = $2)
            ORDER BY i.invoice_date DESC LIMIT 20`,
          [account.party_id, cid]
        ),
        pool.query(
          `SELECT q.id, q.quotation_number, q.quotation_date, q.total_amount, q.status
             FROM quotations q
            WHERE q.customer_id = $1
              AND ($2::int IS NULL OR q.company_id = $2)
            ORDER BY q.quotation_date DESC LIMIT 20`,
          [account.party_id, cid]
        ),
        pool.query(
          `SELECT so.id, so.order_number, so.order_date, so.total_amount, so.order_status
             FROM sales_orders so
            WHERE so.customer_id = $1 AND so.deleted_at IS NULL
              AND ($2::int IS NULL OR so.company_id = $2)
            ORDER BY so.order_date DESC LIMIT 20`,
          [account.party_id, cid]
        ),
      ]);

    const contacts      = contactsRes.rows;
    const opportunities = oppsRes.rows;
    const emails        = emailsRes.rows;
    const activities    = activitiesRes.rows;
    const invoices      = invoicesRes.rows;
    const quotations    = quotesRes.rows;
    const sales_orders  = ordersRes.rows;

    const isWon    = o => /^won$/i.test(o.stage || '');
    const isClosed = o => /^(won|lost)$/i.test(o.stage || '');
    const wonOpps    = opportunities.filter(isWon);
    const activeOpps = opportunities.filter(o => !isClosed(o));

    const allDates = [
      ...emails.map(e => e.sent_at),
      ...activities.map(a => a.activity_date),
    ].filter(Boolean).sort().reverse();

    const num = v => parseFloat(v || 0);
    // Billed/collected come from the ledger, not from opportunity amounts —
    // pipeline value and revenue are different business concepts.
    const totalBilled    = invoices.reduce((s, i) => s + num(i.total_amount), 0);
    const totalCollected = invoices.reduce((s, i) => s + num(i.paid_amount), 0);

    res.json({
      account,
      contacts,
      opportunities,
      emails,
      activities,
      invoices,
      quotations,
      sales_orders,
      stats: {
        total_pipeline_value: activeOpps.reduce((s, o) => s + num(o.expected_value), 0),
        weighted_pipeline_value: activeOpps.reduce(
          (s, o) => s + num(o.expected_value) * (num(o.probability_percentage) / 100), 0),
        total_won_value:      wonOpps.reduce((s, o) => s + num(o.expected_value), 0),
        open_opportunities:   activeOpps.length,
        total_contacts:       contacts.length,
        total_billed:         totalBilled,
        total_collected:      totalCollected,
        outstanding:          totalBilled - totalCollected,
        last_contact_date:    allDates[0] || null,
        days_as_customer:     account.created_at
          ? Math.floor((Date.now() - new Date(account.created_at).getTime()) / 86400000)
          : 0,
        avg_deal_size: wonOpps.length
          ? wonOpps.reduce((s, o) => s + num(o.expected_value), 0) / wonOpps.length
          : 0,
      },
    });
  } catch (error) {
    respondError(res, error);
  }
});

export default router;
