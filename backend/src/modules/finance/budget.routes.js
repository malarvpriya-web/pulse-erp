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
import { requirePermission, permissionFor, hasRole, rolesOf } from '../../middlewares/auth.middleware.js';
import { logAudit } from '../../services/AuditService.js';
import { companyOf, employeeOf } from '../../shared/scope.js';
import {
  budgetPositions, budgetCheck, parseFy, currentFy, ALL_STATUSES,
} from './services/budgetFigures.service.js';
import { checkBudgetAlerts, financeApprovers, notifyUsers } from './services/budgetAlerts.service.js';
import { getBudgetPool, setBudgetPool, checkAllocation } from './services/budgetPool.service.js';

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

// ── GET /my-department — a department head's own budget, read-only ─────────
// (Finance review, 2 Dec 26; owner: department heads see their department's
// budget.) Mounted before the finance:view gate, because a head holds no
// Finance rights. Only approved / closed budgets, only the departments the
// caller heads — mapped on HR → Department Heads, or their own department when
// they hold the department_head role. Figures are the same budgetPositions()
// the Budgets page shows; nothing here can change a budget.
// Last year's budget and spend for each department shown (3 Dec 26) — the head
// sees how much they were given and how much they used, year on year.
async function withLastYear(companyId, fyLabel, budgets) {
  const prev = parseFy(fyLabel); if (!prev) return budgets;
  const last = `${prev.startYear - 1}-${prev.startYear}`;
  const out = [];
  for (const b of budgets) {
    const p = await budgetPositions({ companyId, financialYear: last, department: b.department });
    const lb = (p.budgets || []).find(x => !x.superseded_by);
    out.push({ ...b, last_year: { financial_year: last, budget: lb ? r2(Number(lb.total_amount) + Number(lb.carried_in || 0)) : null, spent: lb ? lb.actual : null } });
  }
  return out;
}

router.get('/my-department', async (req, res) => {
  try {
    const companyId = companyOf(req);
    const fyPick = parseFy(req.query.financial_year) || currentFy();
    // The super admin may open any department, to see the page exactly as that
    // department's head sees it (owner, 3 Dec 26). ?department= picks it;
    // without one, the first department that has an approved budget.
    if (isOwner(req)) {
      const { rows: depts } = await pool.query(
        `SELECT TRIM(name) AS name FROM master_departments WHERE is_active = true AND TRIM(COALESCE(name, '')) <> '' ORDER BY name`);
      const all = depts.map(r => r.name);
      const { rows: heads } = await pool.query(
        `SELECT md.name, TRIM(CONCAT(e.first_name, ' ', COALESCE(e.last_name, ''))) AS head
           FROM department_heads dh JOIN master_departments md ON md.id = dh.department_id
           JOIN employees e ON e.id = dh.head_employee_id
          WHERE dh.ended_at IS NULL AND ($1::int IS NULL OR dh.company_id = $1)`, [companyId ?? null]);
      const headOf = Object.fromEntries(heads.map(h => [String(h.name).trim().toLowerCase(), h.head]));
      let pick = String(req.query.department || '').trim();
      if (!pick) {
        const counted = await budgetPositions({ companyId, financialYear: fyPick.label });
        pick = counted.budgets?.[0]?.department || all[0] || '';
      }
      const pos = pick ? await budgetPositions({ companyId, financialYear: fyPick.label, department: pick }) : { budgets: [] };
      return res.json({
        financial_year: fyPick.label, departments: pick ? [pick] : [], budgets: await withLastYear(companyId, fyPick.label, (pos.budgets || []).map(b => ({ ...b, allowed: {} }))),
        can_pick: true, all_departments: all, selected: pick, head: headOf[pick.toLowerCase()] || null, message: null,
      });
    }
    const me = await employeeOf(req, pool);
    const roles = rolesOf(req);
    if (!me) return res.json({ departments: [], budgets: [], message: 'Your login is not linked to an employee record.' });
    const { rows } = await pool.query(
      `SELECT md.name
         FROM department_heads dh JOIN master_departments md ON md.id = dh.department_id
        WHERE dh.head_employee_id = $1 AND dh.ended_at IS NULL AND md.is_active
          AND ($2::int IS NULL OR dh.company_id = $2)
       UNION
       SELECT e.department FROM employees e
        WHERE e.id = $1 AND e.department IS NOT NULL AND $3::boolean`,
      [me, companyId ?? null, roles.includes('department_head')]);
    const departments = [...new Set(rows.map(r => String(r.name || '').trim()).filter(Boolean))];
    const fy = parseFy(req.query.financial_year) || currentFy();
    const out = [];
    for (const d of departments) {
      const pos = await budgetPositions({ companyId, financialYear: fy.label, department: d });
      for (const b of pos.budgets || []) out.push({ ...b, allowed: {} });
    }
    return res.json({
      financial_year: fy.label, departments, budgets: await withLastYear(companyId, fy.label, out),
      message: departments.length ? null : 'You are not the head of any department.',
    });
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

// ── Profit pool (3 Dec 26) ───────────────────────────────────────────────────
// GET  /pool?financial_year=   — last year's profit × share %, approved / proposed / left
// PUT  /pool                   — super admin sets the share % (and, optionally, the profit)
router.get('/pool', async (req, res) => {
  try {
    const fy = parseFy(req.query.financial_year) || currentFy();
    return res.json({ ...(await getBudgetPool(companyOf(req), fy.label)), can_edit: isOwner(req) });
  } catch (err) { return fail(res, err.status || 500, err.message); }
});
router.put('/pool', async (req, res) => {
  try {
    if (!isOwner(req)) return fail(res, 403, 'Only the super admin sets the profit pool.');
    const out = await setBudgetPool(companyOf(req), req.body || {}, uid(req));
    logAudit({ userId: uid(req), module: 'budgets', recordId: out.financial_year, recordType: 'budget_pool', action: 'update', newData: out, req });
    return res.json({ ...out, can_edit: true });
  } catch (err) { return fail(res, err.status || 500, err.message); }
});

// ── Year end (3 Dec 26): unused money lapses; only open orders and ongoing
// projects move to next year, each approved by the super admin. ──────────────
const nextFyLabel = (label) => { const f = parseFy(label); return f ? `${f.startYear + 1}-${f.startYear + 2}` : null; };

async function yearEndOf(b, companyId) {
  const pos = await budgetPositions({ companyId, financialYear: b.financial_year, department: b.department, statuses: ['approved', 'closed'] });
  const me = (pos.budgets || []).find(x => x.id === b.id) || null;
  const { rows: carried } = await pool.query(
    `SELECT cf.id, cf.kind, cf.po_id, po.po_number, cf.description, cf.amount::float AS amount, cf.to_financial_year, cf.created_at
       FROM budget_carry_forwards cf LEFT JOIN purchase_orders po ON po.id = cf.po_id
      WHERE cf.from_budget_id = $1 AND cf.cancelled_at IS NULL ORDER BY cf.id`, [b.id]).catch(() => ({ rows: [] }));
  const carriedOrder = new Map();
  for (const c of carried) if (c.kind === 'order' && c.po_id) carriedOrder.set(c.po_id, (carriedOrder.get(c.po_id) || 0) + c.amount);
  const carriedProjects = carried.filter(c => c.kind === 'project').reduce((t, c) => t + c.amount, 0);
  const unused = me ? r2(Math.max(0, me.available)) : 0;
  // Overspent = posted spend beyond the budget (fresh + carried in). Orders not
  // yet billed are not overspend until they are billed. (3 Dec 26)
  const overspent = me ? r2(Math.max(0, Number(me.actual) - Number(me.total_amount) - Number(me.carried_in || 0))) : 0;
  const deducted = carried.filter(c => c.kind === 'overspend').reduce((t, c) => t + c.amount, 0);
  return {
    budget_id: b.id, department: b.department, financial_year: b.financial_year, next_financial_year: nextFyLabel(b.financial_year),
    budget: me ? r2(Number(me.total_amount) + Number(me.carried_in || 0)) : r2(b.total_amount),
    spent: me?.actual ?? 0, ordered: me?.committed ?? 0, unused,
    open_orders: (me?.committed_pos || []).map(p => ({ ...p, already_carried: r2(carriedOrder.get(p.id) || 0), can_carry: r2(Math.max(0, p.open_amount - (carriedOrder.get(p.id) || 0))) })),
    project_room: r2(Math.max(0, unused - carriedProjects)),
    carried: carried.map(c => ({ ...c, amount: r2(c.amount) })),
    lapses: r2(Math.max(0, unused - carriedProjects)),
    overspent, overspend_deducted: r2(deducted), can_deduct: r2(Math.max(0, overspent - deducted)),
  };
}

router.get('/:id/year-end', async (req, res) => {
  try {
    const b = await loadBudget(req.params.id, companyOf(req));
    if (!b) return fail(res, 404, 'Budget not found');
    if (!['approved', 'closed'].includes(b.status)) return fail(res, 409, 'Only an approved or closed budget has a year end.');
    return res.json({ ...(await yearEndOf(b, companyOf(req))), can_approve: isOwner(req) });
  } catch (err) { return fail(res, 500, err.message); }
});

// body: { items: [{ kind: 'order', po_id, amount } | { kind: 'project', description, amount }] }
router.post('/:id/carry-forward', async (req, res) => {
  const client = await pool.connect();
  try {
    if (!isOwner(req)) return fail(res, 403, 'Only the super admin approves what moves to next year.');
    const companyId = companyOf(req);
    const b = await loadBudget(req.params.id, companyId);
    if (!b) return fail(res, 404, 'Budget not found');
    if (!['approved', 'closed'].includes(b.status)) return fail(res, 409, 'Only an approved or closed budget can carry anything forward.');
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!items.length) return fail(res, 422, 'Choose at least one open order or project to carry forward.');
    const ye = await yearEndOf(b, companyId);
    let projectRoom = ye.project_room;
    const rows = [];
    for (const it of items) {
      const amt = r2(it.amount);
      if (!(amt > 0)) return fail(res, 422, 'Each amount must be more than zero.');
      if (it.kind === 'order') {
        const o = ye.open_orders.find(p => String(p.id) === String(it.po_id));
        if (!o) return fail(res, 422, 'That purchase order is not an open order of this budget.');
        if (amt > o.can_carry + 0.005) return fail(res, 422, `${o.po_number}: at most ${o.can_carry} can be carried (its unbilled value).`);
        rows.push({ kind: 'order', po_id: o.id, description: `Open order ${o.po_number}`, amount: amt });
      } else if (it.kind === 'project') {
        const d = String(it.description || '').trim();
        if (d.length < 3) return fail(res, 422, 'Describe the project being carried forward.');
        if (amt > projectRoom + 0.005) return fail(res, 422, `At most ${projectRoom} of unused budget is left to carry for projects.`);
        projectRoom = r2(projectRoom - amt);
        rows.push({ kind: 'project', po_id: null, description: d, amount: amt });
      } else if (it.kind === 'overspend') {
        if (amt > ye.can_deduct + 0.005) return fail(res, 422, `At most ${ye.can_deduct} was overspent and not yet deducted.`);
        rows.push({ kind: 'overspend', po_id: null, description: `Overspent in FY ${b.financial_year} — deducted from next year's allocation`, amount: amt });
      } else return fail(res, 422, 'Each item is an open order, a project or an overspend deduction.');
    }
    await client.query('BEGIN');
    for (const r of rows) {
      await client.query(
        `INSERT INTO budget_carry_forwards (company_id, from_budget_id, department, from_financial_year, to_financial_year, kind, po_id, description, amount, approved_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [b.company_id ?? companyId, b.id, b.department, b.financial_year, ye.next_financial_year, r.kind, r.po_id, r.description, r.amount, uid(req)]);
    }
    await client.query('COMMIT');
    await audit(req, b, 'carry_forward', { items: rows, to: ye.next_financial_year });
    return res.json(await yearEndOf(b, companyId));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    return fail(res, 500, err.message);
  } finally { client.release(); }
});

router.delete('/carry-forward/:cfId', async (req, res) => {
  try {
    if (!isOwner(req)) return fail(res, 403, 'Only the super admin cancels a carry-forward.');
    const { rows: [c] } = await pool.query(
      `UPDATE budget_carry_forwards SET cancelled_at = NOW(), cancelled_by = $3
        WHERE id = $1 AND cancelled_at IS NULL AND ($2::int IS NULL OR company_id = $2::int) RETURNING *`,
      [parseInt(req.params.cfId, 10) || 0, companyOf(req) ?? null, uid(req)]);
    if (!c) return fail(res, 404, 'Carry-forward not found');
    logAudit({ userId: uid(req), module: 'budgets', recordId: String(c.from_budget_id), recordType: 'budget', action: 'carry_forward_cancel', newData: c, req });
    return res.json({ cancelled: c.id });
  } catch (err) { return fail(res, 500, err.message); }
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
    // Within the department's share of the profit pool (3 Dec 26).
    const overAlloc = await checkAllocation(companyId, b);
    if (overAlloc) return fail(res, 422, overAlloc, { code: 'OVER_ALLOCATION' });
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
      const overAlloc = await checkAllocation(companyId, b, client);
      if (overAlloc) { await client.query('ROLLBACK'); return fail(res, 422, overAlloc, { code: 'OVER_ALLOCATION' }); }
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
