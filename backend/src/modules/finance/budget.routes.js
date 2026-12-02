/**
 * budget.routes.js — Budget Management (mounted at /api/v1/budgets).
 * Rebuilt 1 Dec 26 after the page audit. Figures come from
 * services/budgetFigures.service.js (read its header for the rules).
 *
 * Life of a budget (one per department per financial year):
 *   draft ──submit──▶ submitted ──approve──▶ approved ──close──▶ closed
 *     ▲                  │reject                 │revise
 *     └──── edit ◀── rejected                    ▼
 *                                   new draft revision (revision_of = it);
 *                                   approving the revision supersedes it.
 *
 * Who (finance permission matrix, every role a user holds):
 *   view     see the page                     add   create / clone
 *   edit     edit drafts, submit, revise      delete delete a draft (own drafts: edit is enough)
 *   approve  approve / reject / close — never one you created or submitted
 *            (super admin exempt, same rule as journal posting).
 * Each row carries `allowed` so the page never guesses from a role name.
 *
 * Removed (1 Dec 26): /consolidated, /variance-analysis, /cashflow-projection,
 * /report/vs-actuals, /report/alerts, /actuals, /sync-actuals,
 * /approval-workflow, the second /:id/approve. Actuals are the posted ledger,
 * not typed-in rows; the cash projection treated the budget as cash coming in.
 */
import express from 'express';
import pool from '../../config/db.js';
import { requirePermission, permissionFor, hasRole } from '../../middlewares/auth.middleware.js';
import { logAudit } from '../../services/AuditService.js';
import { companyOf } from '../../shared/scope.js';
import {
  budgetPositions, budgetCheck, parseFy, currentFy, ALL_STATUSES,
} from './services/budgetFigures.service.js';
import { checkBudgetAlerts, financeApprovers, notifyUsers } from './services/budgetAlerts.service.js';

const router = express.Router();

const OPEN = ['draft', 'rejected'];                       // still being written
const uid = (req) => req.user?.userId ?? req.user?.id ?? null;
const isOwner = (req) => hasRole(req, 'super_admin', 'superadmin');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const fail = (res, status, error, extra = {}) => res.status(status).json({ error, ...extra });

// ── Budget check for purchase requests / orders (warn only) ──────────────────
// Mounted before the finance:view gate: buyers raise PRs and POs without
// holding Finance rights. It returns only the department's headline position.
router.get('/check', async (req, res) => {
  try {
    const [fin, proc] = await Promise.all([permissionFor(req, 'finance'), permissionFor(req, 'procurement')]);
    if (!fin?.can_view && !proc?.can_view && !isOwner(req)) return fail(res, 403, 'Forbidden');
    const companyId = companyOf(req);
    // Department: given, else the PO's cost centre, else its PR (or the PR's requester).
    let department = String(req.query.department || '').trim();
    if (!department && req.query.cost_center_id) {
      const { rows: [cc] } = await pool.query(
        `SELECT department FROM cost_centers WHERE id = $1 AND ($2::int IS NULL OR company_id = $2::int)`,
        [parseInt(req.query.cost_center_id, 10) || 0, companyId ?? null]);
      department = String(cc?.department || '').trim();
    }
    if (!department && req.query.pr_id) {
      const { rows: [pr] } = await pool.query(
        `SELECT COALESCE(NULLIF(pr.department, ''), e.department) AS department FROM purchase_requests pr
           LEFT JOIN employees e ON e.id = pr.requested_by_employee_id
          WHERE pr.id = $1 AND ($2::int IS NULL OR pr.company_id = $2::int)`,
        [parseInt(req.query.pr_id, 10) || 0, companyId ?? null]);
      department = String(pr?.department || '').trim();
    }
    const out = await budgetCheck({
      companyId, department, amount: req.query.amount,
      date: req.query.date || new Date(), excludePoId: req.query.exclude_po_id || null,
    });
    return res.json(out);
  } catch (err) {
    return fail(res, 500, err.message);
  }
});

router.use(requirePermission('finance', 'view'));

// ── helpers ──────────────────────────────────────────────────────────────────
async function callerPerms(req) {
  const p = await permissionFor(req, 'finance');
  const owner = isOwner(req);
  return {
    add: owner || !!p?.can_add, edit: owner || !!p?.can_edit,
    delete: owner || !!p?.can_delete, approve: owner || !!p?.can_approve,
  };
}

function allowedFor(b, perms, req, openRevisionFor) {
  const st = String(b.status);
  const me = String(uid(req));
  const mine = String(b.created_by) === me || String(b.submitted_by) === me;
  const checkerOk = !mine || isOwner(req);
  return {
    edit:    OPEN.includes(st) && perms.edit,
    submit:  OPEN.includes(st) && perms.edit,
    delete:  OPEN.includes(st) && (perms.delete || (perms.edit && String(b.created_by) === me)),
    approve: st === 'submitted' && perms.approve && checkerOk,
    reject:  st === 'submitted' && perms.approve && checkerOk,
    close:   st === 'approved' && perms.approve,
    revise:  st === 'approved' && perms.edit && !openRevisionFor.has(b.id),
    clone:   ['approved', 'closed', 'superseded'].includes(st) && perms.add,
    self_blocked: st === 'submitted' && perms.approve && !checkerOk,
  };
}

async function openRevisions(companyId) {
  const { rows } = await pool.query(
    `SELECT revision_of FROM budgets WHERE revision_of IS NOT NULL AND deleted_at IS NULL
        AND status IN ('draft','submitted','rejected') AND ($1::int IS NULL OR company_id = $1::int)`, [companyId ?? null]);
  return new Set(rows.map(r => r.revision_of));
}

async function loadBudget(id, companyId, db = pool) {
  const n = parseInt(id, 10);
  if (!Number.isInteger(n)) return null;
  const { rows: [b] } = await db.query(
    `SELECT * FROM budgets WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2::int)`, [n, companyId ?? null]);
  return b || null;
}

/** Expense accounts this company can post to: id (uuid) → row. */
async function expenseAccounts(companyId, db = pool) {
  const { rows } = await db.query(
    `SELECT id::text AS id, code, name, sub_type FROM chart_of_accounts
      WHERE LOWER(account_type) = 'expense' AND COALESCE(is_active, TRUE) = TRUE
        AND (company_id IS NULL OR company_id = $1::int)
      ORDER BY code, name`, [companyId ?? null]);
  return rows;
}

/**
 * Validate and normalise line items. Returns { lines, error }.
 * Each line: { account_id (uuid of an expense account), description, q1..q4 ≥ 0 }.
 */
async function cleanLines(input, companyId) {
  if (input == null) return { lines: null };
  if (!Array.isArray(input)) return { error: 'lines must be a list.' };
  const accounts = new Map((await expenseAccounts(companyId)).map(a => [a.id, a]));
  const lines = [];
  const seen = new Set();
  for (const [i, l] of input.entries()) {
    const acc = accounts.get(String(l?.account_id || ''));
    if (!acc) return { error: `Line ${i + 1}: pick an expense account.` };
    if (seen.has(acc.id)) return { error: `Line ${i + 1}: ${acc.code} ${acc.name} is already on another line — put it on one line.` };
    seen.add(acc.id);
    const q = ['q1', 'q2', 'q3', 'q4'].map(k => Number(l?.[k] ?? l?.[`${k}_amount`] ?? 0));
    if (q.some(v => !Number.isFinite(v) || v < 0)) return { error: `Line ${i + 1}: quarter amounts must be zero or more.` };
    lines.push({ account_id: acc.id, account_code: acc.code, category: acc.name, sub_category: acc.sub_type || null,
      description: String(l?.description || '').trim() || null, q: q.map(r2) });
  }
  return { lines };
}

async function writeLines(client, budgetId, companyId, lines) {
  await client.query('DELETE FROM budget_line_items WHERE budget_id = $1', [budgetId]);
  for (const l of lines) {
    await client.query(`
      INSERT INTO budget_line_items (budget_id, category, sub_category, account_code, account_id, description,
                                     q1_amount, q2_amount, q3_amount, q4_amount, company_id, updated_at)
      VALUES ($1,$2,$3,$4,$5::uuid,$6,$7,$8,$9,$10,$11,NOW())`,
      [budgetId, l.category, l.sub_category, l.account_code, l.account_id, l.description, ...l.q, companyId]);
  }
}

/** Another live budget for the same company + FY + department (not this one / its lineage). */
async function clash(db, companyId, fy, department, { excludeIds = [] } = {}) {
  const { rows: [c] } = await db.query(`
    SELECT id, name, status, department FROM budgets
     WHERE deleted_at IS NULL AND status <> 'superseded'
       AND ($1::int IS NULL OR company_id = $1::int) AND financial_year = $2
       AND LOWER(TRIM(department)) = LOWER(TRIM($3)) AND NOT (id = ANY($4::int[]))
     LIMIT 1`, [companyId ?? null, fy, department, excludeIds]);
  return c || null;
}

const clashMessage = (c, typed, fy, dept = c.department || typed) => c.status === 'approved' || c.status === 'closed'
  ? `${dept} already has an ${c.status} budget for FY ${fy} ("${c.name}"). Use Revise on it instead.`
  : `${dept} already has a ${c.status} budget for FY ${fy} ("${c.name}"). Open that one instead.`;

async function audit(req, b, action, newData) {
  logAudit({ userId: uid(req), module: 'budgets', recordId: String(b.id), recordType: 'budget', action, oldData: b, newData, req });
}

// ── GET /meta — what the page needs to draw its forms ───────────────────────
router.get('/meta', async (req, res) => {
  try {
    const companyId = companyOf(req);
    const now = currentFy();
    const fyOptions = [-2, -1, 0, 1].map(d => `${now.startYear + d}-${now.startYear + d + 1}`);
    const [accounts, perms, depts] = await Promise.all([
      expenseAccounts(companyId), callerPerms(req),
      pool.query(`SELECT DISTINCT TRIM(department) AS d FROM cost_centers
                   WHERE department IS NOT NULL AND TRIM(department) <> '' AND ($1::int IS NULL OR company_id = $1::int)`, [companyId ?? null]),
    ]);
    return res.json({
      current_fy: now.label, fy_options: fyOptions, accounts, permissions: perms,
      departments_with_cost_centres: depts.rows.map(r => r.d),
    });
  } catch (err) {
    return fail(res, 500, err.message);
  }
});

// ── GET / — budgets of one FY with live figures ─────────────────────────────
router.get('/', async (req, res) => {
  try {
    const companyId = companyOf(req);
    const fy = parseFy(req.query.financial_year) || currentFy();
    const status = String(req.query.status || '').toLowerCase();
    const statuses = status && ALL_STATUSES.includes(status) ? [status]
      : req.query.include === 'all' ? ALL_STATUSES : ALL_STATUSES.filter(s => s !== 'superseded');
    const [pos, perms, openRev] = await Promise.all([
      budgetPositions({ companyId, financialYear: fy.label, department: req.query.department || null, statuses }),
      callerPerms(req), openRevisions(companyId),
    ]);
    pos.budgets = pos.budgets.map(b => ({ ...b, counted: ['approved', 'closed'].includes(b.status), allowed: allowedFor(b, perms, req, openRev) }));
    pos.permissions = perms;
    // Keep alerts current for the running year without waiting for the cron.
    if (fy.label === currentFy().label) checkBudgetAlerts(companyId, fy.label).catch(() => {});
    return res.json(pos);
  } catch (err) {
    return fail(res, 500, err.message);
  }
});

// ── GET /:id — one budget: figures, lines, history, revisions ───────────────
router.get('/:id', async (req, res) => {
  try {
    const companyId = companyOf(req);
    const b = await loadBudget(req.params.id, companyId);
    if (!b) return fail(res, 404, 'Budget not found');
    const [pos, perms, openRev] = await Promise.all([
      budgetPositions({ companyId, financialYear: b.financial_year, department: b.department, statuses: ALL_STATUSES }),
      callerPerms(req), openRevisions(companyId),
    ]);
    const row = pos.budgets.find(x => x.id === b.id);
    const { rows: people } = await pool.query(`
      SELECT u.id, COALESCE(NULLIF(TRIM(CONCAT(e.first_name, ' ', COALESCE(e.last_name, ''))), ''), u.email) AS name
        FROM users u LEFT JOIN employees e ON e.id = u.employee_id
       WHERE u.id = ANY($1::int[])`, [[b.created_by, b.submitted_by, b.approved_by, b.rejected_by].filter(Boolean)]);
    const who = (id) => people.find(p => String(p.id) === String(id))?.name || null;
    const history = [
      { at: b.created_at, what: b.revision_of ? `Revision ${b.revision_no} drafted` : 'Created', by: who(b.created_by), note: b.revision_reason || null },
      b.submitted_at && { at: b.submitted_at, what: 'Submitted for approval', by: who(b.submitted_by) },
      b.rejected_at && { at: b.rejected_at, what: 'Rejected', by: who(b.rejected_by), note: b.rejection_reason },
      b.approved_at && { at: b.approved_at, what: 'Approved', by: who(b.approved_by) },
      b.superseded_at && { at: b.superseded_at, what: 'Replaced by a revision', by: null },
      b.closed_at && { at: b.closed_at, what: 'Closed', by: null },
    ].filter(Boolean).sort((x, y) => new Date(x.at) - new Date(y.at));
    // The lineage: every version of this department-year.
    const versions = pos.budgets
      .map(x => ({ id: x.id, name: x.name, status: x.status, revision_no: x.revision_no, total_amount: x.total_amount, revision_reason: x.revision_reason, created_at: x.created_at }))
      .sort((x, y) => x.revision_no - y.revision_no || x.id - y.id);
    return res.json({ ...row, counted: ['approved', 'closed'].includes(row.status), allowed: allowedFor(row, perms, req, openRev), history, versions, as_of: pos.as_of, elapsed_months: pos.elapsed_months });
  } catch (err) {
    return fail(res, 500, err.message);
  }
});

// ── POST / — new draft ───────────────────────────────────────────────────────
router.post('/', requirePermission('finance', 'add'), async (req, res) => {
  const companyId = companyOf(req);
  const { name, department, notes } = req.body || {};
  const fy = parseFy(req.body?.financial_year);
  if (!fy) return fail(res, 422, 'Pick a financial year (e.g. 2026-2027).');
  const dept = String(department || '').trim();
  if (!dept) return fail(res, 422, 'Pick a department.');
  const alertPct = req.body?.alert_pct == null || req.body.alert_pct === '' ? 90 : Number(req.body.alert_pct);
  if (!Number.isInteger(alertPct) || alertPct < 1 || alertPct > 100) return fail(res, 422, 'Alert at % must be a whole number from 1 to 100.');
  const { lines, error } = await cleanLines(req.body?.lines, companyId);
  if (error) return fail(res, 422, error);
  const total = lines?.length ? r2(lines.reduce((s, l) => s + l.q.reduce((a, v) => a + v, 0), 0)) : Number(req.body?.total_amount);
  if (!Number.isFinite(total) || total < 0) return fail(res, 422, 'Total amount must be zero or more.');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const c = await clash(client, companyId, fy.label, dept);
    if (c) { await client.query('ROLLBACK'); return fail(res, 409, clashMessage(c, dept, fy.label), { existing_id: c.id }); }
    const { rows: [b] } = await client.query(`
      INSERT INTO budgets (name, financial_year, department, budget_type, total_amount, notes, alert_pct, status, created_by, company_id)
      VALUES ($1,$2,$3,'annual',$4,$5,$6,'draft',$7,$8) RETURNING *`,
      [String(name || '').trim() || `${dept} FY ${fy.label}`, fy.label, dept, total, notes || null, alertPct, uid(req), companyId]);
    if (lines?.length) await writeLines(client, b.id, companyId, lines);
    await client.query('COMMIT');
    return res.status(201).json(b);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') return fail(res, 409, 'Another budget for this department and year was saved at the same moment. Refresh and open it.');
    return fail(res, 500, err.message);
  } finally {
    client.release();
  }
});

// ── PUT /:id — edit a draft or rejected budget (header + lines) ─────────────
router.put('/:id', requirePermission('finance', 'edit'), async (req, res) => {
  const companyId = companyOf(req);
  const b = await loadBudget(req.params.id, companyId);
  if (!b) return fail(res, 404, 'Budget not found');
  if (!OPEN.includes(b.status)) return fail(res, 409, `A ${b.status} budget can't be edited${b.status === 'approved' ? ' — use Revise' : ''}.`);

  const body = req.body || {};
  const dept = body.department !== undefined ? String(body.department || '').trim() : b.department;
  if (!dept) return fail(res, 422, 'Pick a department.');
  if (b.revision_of && dept.toLowerCase() !== String(b.department).trim().toLowerCase()) return fail(res, 422, 'A revision keeps the department of the budget it revises.');
  const alertPct = body.alert_pct === undefined || body.alert_pct === '' ? b.alert_pct : Number(body.alert_pct);
  if (!Number.isInteger(alertPct) || alertPct < 1 || alertPct > 100) return fail(res, 422, 'Alert at % must be a whole number from 1 to 100.');
  const { lines, error } = await cleanLines(body.lines, companyId);
  if (error) return fail(res, 422, error);

  let total;
  if (lines) total = lines.length ? r2(lines.reduce((s, l) => s + l.q.reduce((a, v) => a + v, 0), 0)) : Number(body.total_amount ?? b.total_amount);
  else {
    const { rows: [{ n }] } = await pool.query('SELECT COUNT(*)::int AS n FROM budget_line_items WHERE budget_id = $1', [b.id]);
    total = n > 0 ? Number(b.total_amount) : Number(body.total_amount ?? b.total_amount);
  }
  if (!Number.isFinite(total) || total < 0) return fail(res, 422, 'Total amount must be zero or more.');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const c = await clash(client, companyId, b.financial_year, dept, { excludeIds: [b.id, b.revision_of].filter(Boolean) });
    if (c) { await client.query('ROLLBACK'); return fail(res, 409, clashMessage(c, dept, b.financial_year), { existing_id: c.id }); }
    const { rows: [u] } = await client.query(`
      UPDATE budgets SET name = $1, department = $2, total_amount = $3, notes = $4, alert_pct = $5, updated_at = NOW()
       WHERE id = $6 RETURNING *`,
      [String(body.name ?? b.name).trim() || b.name, dept, total, body.notes !== undefined ? (body.notes || null) : b.notes, alertPct, b.id]);
    if (lines) await writeLines(client, b.id, companyId, lines);
    await client.query('COMMIT');
    return res.json(u);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    return fail(res, 500, err.message);
  } finally {
    client.release();
  }
});

// ── DELETE /:id — draft / rejected only (soft) ───────────────────────────────
router.delete('/:id', requirePermission('finance', 'edit'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const b = await loadBudget(req.params.id, companyId);
    if (!b) return fail(res, 404, 'Budget not found');
    if (!OPEN.includes(b.status)) return fail(res, 409, `A ${b.status} budget can't be deleted.`);
    const perms = await callerPerms(req);
    if (!perms.delete && String(b.created_by) !== String(uid(req))) return fail(res, 403, 'Only the person who drafted it, or someone with Finance delete rights, can delete this budget.');
    await pool.query('UPDATE budgets SET deleted_at = NOW(), updated_at = NOW() WHERE id = $1', [b.id]);
    await audit(req, b, 'delete', { ...b, deleted: true });
    return res.json({ success: true });
  } catch (err) {
    return fail(res, 500, err.message);
  }
});

// ── POST /:id/submit ─────────────────────────────────────────────────────────
router.post('/:id/submit', requirePermission('finance', 'edit'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const b = await loadBudget(req.params.id, companyId);
    if (!b) return fail(res, 404, 'Budget not found');
    if (!OPEN.includes(b.status)) return fail(res, 409, `A ${b.status} budget can't be submitted.`);
    if (!(Number(b.total_amount) > 0)) return fail(res, 422, 'Enter an amount (or line items) before submitting.');
    const { rows: [u] } = await pool.query(`
      UPDATE budgets SET status = 'submitted', submitted_by = $1, submitted_at = NOW(),
             rejected_by = NULL, rejected_at = NULL, updated_at = NOW()
       WHERE id = $2 RETURNING *`, [uid(req), b.id]);
    await audit(req, b, 'submit', u);
    const approvers = (await financeApprovers(companyId)).filter(id => String(id) !== String(uid(req)));
    await notifyUsers(approvers, {
      title: `Budget to approve — ${b.department} FY ${b.financial_year}`,
      message: `${b.name}: ₹${Math.round(Number(b.total_amount)).toLocaleString('en-IN')}${b.revision_of ? ` (revision ${b.revision_no})` : ''}. Open Budget Management or the Approval Center.`,
      type: 'budget_submitted', referenceId: b.id,
    });
    return res.json(u);
  } catch (err) {
    return fail(res, 500, err.message);
  }
});

async function decide(req, res, decision) {
  const companyId = companyOf(req);
  const reason = String(req.body?.reason ?? req.body?.comment ?? '').trim();
  if (decision === 'reject' && !reason) return fail(res, 422, 'Give a reason for rejecting.');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const b = await loadBudget(req.params.id, companyId, client);
    if (!b) { await client.query('ROLLBACK'); return fail(res, 404, 'Budget not found'); }
    if (b.status !== 'submitted') { await client.query('ROLLBACK'); return fail(res, 409, `This budget is ${b.status}, not waiting for approval.`); }
    const me = String(uid(req));
    if ((String(b.created_by) === me || String(b.submitted_by) === me) && !isOwner(req)) {
      await client.query('ROLLBACK');
      return fail(res, 403, 'You drafted or submitted this budget, so someone else with approval rights must decide it.', { code: 'SELF_APPROVAL_BLOCKED' });
    }
    let u;
    if (decision === 'approve') {
      if (b.revision_of) {
        await client.query(`UPDATE budgets SET status = 'superseded', superseded_by = $1, superseded_at = NOW(), updated_at = NOW()
                             WHERE id = $2 AND status IN ('approved','closed')`, [b.id, b.revision_of]);
      }
      ({ rows: [u] } = await client.query(`
        UPDATE budgets SET status = 'approved', approved_by = $1, approved_at = NOW(), alerted_level = 0, updated_at = NOW()
         WHERE id = $2 RETURNING *`, [uid(req), b.id]));
    } else {
      ({ rows: [u] } = await client.query(`
        UPDATE budgets SET status = 'rejected', rejected_by = $1, rejected_at = NOW(), rejection_reason = $2, updated_at = NOW()
         WHERE id = $3 RETURNING *`, [uid(req), reason, b.id]));
    }
    await client.query('COMMIT');
    await audit(req, b, decision, u);
    await notifyUsers([b.created_by, b.submitted_by].filter(id => String(id) !== me), {
      title: decision === 'approve' ? `Budget approved — ${b.department} FY ${b.financial_year}` : `Budget rejected — ${b.department} FY ${b.financial_year}`,
      message: decision === 'approve' ? `${b.name} is approved and now counts against ${b.department}'s spend.` : `${b.name} was rejected: ${reason}. Edit it and submit again.`,
      type: decision === 'approve' ? 'budget_approved' : 'budget_rejected', referenceId: b.id,
    });
    if (decision === 'approve') checkBudgetAlerts(companyId, b.financial_year).catch(() => {});
    return res.json(u);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') return fail(res, 409, 'This department already has an approved budget for the year — revise that one instead.');
    return fail(res, 500, err.message);
  } finally {
    client.release();
  }
}
router.post('/:id/approve', requirePermission('finance', 'approve'), (req, res) => decide(req, res, 'approve'));
router.post('/:id/reject',  requirePermission('finance', 'approve'), (req, res) => decide(req, res, 'reject'));

// ── POST /:id/close — year end ───────────────────────────────────────────────
router.post('/:id/close', requirePermission('finance', 'approve'), async (req, res) => {
  try {
    const b = await loadBudget(req.params.id, companyOf(req));
    if (!b) return fail(res, 404, 'Budget not found');
    if (b.status !== 'approved') return fail(res, 409, `Only an approved budget can be closed (this one is ${b.status}).`);
    const { rows: [u] } = await pool.query(`UPDATE budgets SET status = 'closed', closed_at = NOW(), updated_at = NOW() WHERE id = $1 RETURNING *`, [b.id]);
    await audit(req, b, 'close', u);
    return res.json(u);
  } catch (err) {
    return fail(res, 500, err.message);
  }
});

async function copyBudget(client, src, { fy, revision, reason, userId, companyId }) {
  const { rows: [nb] } = await client.query(`
    INSERT INTO budgets (name, financial_year, department, budget_type, total_amount, notes, alert_pct, status,
                         created_by, company_id, revision_of, revision_no, revision_reason)
    VALUES ($1,$2,$3,'annual',$4,$5,$6,'draft',$7,$8,$9,$10,$11) RETURNING *`,
    [revision ? src.name : String(src.name).replace(/\bFY\s*\d{4}-\d{2,4}\b/i, `FY ${fy}`),
     fy, src.department, src.total_amount, src.notes, src.alert_pct || 90, userId, companyId,
     revision ? src.id : null, revision ? (Number(src.revision_no) || 0) + 1 : 0, revision ? reason : null]);
  const { rowCount } = await client.query(`
    INSERT INTO budget_line_items (budget_id, category, sub_category, account_code, account_id, description,
                                   q1_amount, q2_amount, q3_amount, q4_amount, company_id, updated_at)
    SELECT $1, category, sub_category, account_code, account_id, description, q1_amount, q2_amount, q3_amount, q4_amount, $2, NOW()
      FROM budget_line_items WHERE budget_id = $3 ORDER BY id`, [nb.id, companyId, src.id]);
  return { budget: nb, lines_copied: rowCount };
}

// ── POST /:id/revise — a new draft version of an approved budget ────────────
router.post('/:id/revise', requirePermission('finance', 'edit'), async (req, res) => {
  const companyId = companyOf(req);
  const reason = String(req.body?.revision_reason ?? req.body?.reason ?? '').trim();
  if (!reason) return fail(res, 422, 'Say why the budget is being revised.');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const b = await loadBudget(req.params.id, companyId, client);
    if (!b) { await client.query('ROLLBACK'); return fail(res, 404, 'Budget not found'); }
    if (b.status !== 'approved') { await client.query('ROLLBACK'); return fail(res, 409, `Only an approved budget can be revised (this one is ${b.status}).`); }
    const { rows: [open] } = await client.query(
      `SELECT id FROM budgets WHERE revision_of = $1 AND deleted_at IS NULL AND status IN ('draft','submitted','rejected')`, [b.id]);
    if (open) { await client.query('ROLLBACK'); return fail(res, 409, 'A revision of this budget is already open — finish or delete it first.', { existing_id: open.id }); }
    const out = await copyBudget(client, b, { fy: b.financial_year, revision: true, reason, userId: uid(req), companyId });
    await client.query('COMMIT');
    return res.status(201).json({ ...out.budget, lines_copied: out.lines_copied });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    return fail(res, 500, err.message);
  } finally {
    client.release();
  }
});

// ── POST /:id/clone — copy into the next (or a chosen) financial year ───────
router.post('/:id/clone', requirePermission('finance', 'add'), async (req, res) => {
  const companyId = companyOf(req);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const b = await loadBudget(req.params.id, companyId, client);
    if (!b) { await client.query('ROLLBACK'); return fail(res, 404, 'Budget not found'); }
    const src = parseFy(b.financial_year);
    const fy = parseFy(req.body?.financial_year) || parseFy(src.startYear + 1);
    if (fy.label === b.financial_year) { await client.query('ROLLBACK'); return fail(res, 422, 'Pick a different financial year to copy into.'); }
    const c = await clash(client, companyId, fy.label, b.department);
    if (c) { await client.query('ROLLBACK'); return fail(res, 409, clashMessage(c, b.department, fy.label), { existing_id: c.id }); }
    const out = await copyBudget(client, b, { fy: fy.label, revision: false, userId: uid(req), companyId });
    await client.query('COMMIT');
    return res.status(201).json({ ...out.budget, lines_copied: out.lines_copied });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    return fail(res, 500, err.message);
  } finally {
    client.release();
  }
});

export default router;
