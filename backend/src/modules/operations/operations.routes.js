import { Router } from 'express';
import pool from '../shared/db.js';
import { dimension } from '../../shared/dashboardFilters.js';
import { captureBefore } from '../../middlewares/captureBefore.js';
import { allowRoles, can, hasRole } from '../../middlewares/auth.middleware.js';
import { companyOf } from '../../shared/scope.js';

/**
 * Operations — company-wide views over the other modules (fix-all, 15 Dec 26).
 *
 *   GET  /bottlenecks                 real operational queues, late work only
 *   GET  /bottlenecks/:process/items  the late items behind one queue
 *   GET  /workload-chart              average delay per queue (the chart)
 *   GET  /department-workload         staff, open / overdue work and load per department
 *   GET  /filter-options              departments + queues for the filter bars
 *   GET  /pick-lists                  dropdown lists for the Operations forms
 *   GET|PUT /settings                 capacity + "late after" thresholds
 *   GET|PUT /workflows ...            the approval ENGINE's workflows (admin only;
 *                                     the screen lives in Settings → Workflow Builder)
 *
 * Before: "bottlenecks" were project tasks grouped by assignee department with
 * the age of the task as the "delay"; the chart endpoint filtered
 * employees.status = 'active' (the column stores 'Active') and returned
 * nothing; department workload showed every EMPTY department as 100 %
 * overloaded (LEAST(100, NULL) is 100) and listed the global department master
 * for every company; anyone logged in could switch the live Leave / Travel /
 * Project approval workflows off. /project-tracker is retired (Projects list).
 */
const router = Router();

// ── Access ───────────────────────────────────────────────────────────────────
// Read: anyone who can view one of the modules these views summarise.
const VIEW_MODULES = ['projects', 'production', 'procurement', 'servicedesk', 'sales', 'inventory', 'quality'];
async function opsAccess(req, res, next) {
  try {
    const co = companyOf(req);
    if (co == null && req.scope?.isGlobal !== true) {
      return res.status(403).json({ error: 'No company is assigned to this login.' });
    }
    for (const m of VIEW_MODULES) {
      if (await can(req, m, 'view')) return next();
    }
    return res.status(403).json({ error: 'You do not have access to Operations views.' });
  } catch (e) { return res.status(500).json({ error: e.message }); }
}
// Configuration of the approval engine and of Operations settings.
const canConfigure = allowRoles('admin', 'super_admin');

const co = (req) => companyOf(req);

// ── Settings (company_settings, module 'operations') ─────────────────────────
export const OPS_DEFAULTS = Object.freeze({
  tasks_per_person: 5,        // open tasks one person can carry = 100 % load
  grn_inspection_days: 2,     // goods waiting longer than this for inspection are late
  pr_approval_days: 3,        // requisitions waiting longer than this for approval are late
});
const OPS_LIMITS = { tasks_per_person: [1, 100], grn_inspection_days: [0, 60], pr_approval_days: [0, 60] };

async function opsSettings(companyId) {
  if (companyId == null) return { ...OPS_DEFAULTS };
  const { rows } = await pool.query(
    `SELECT settings FROM company_settings WHERE company_id = $1 AND module = 'operations' LIMIT 1`, [companyId]);
  const s = rows[0]?.settings || {};
  const out = { ...OPS_DEFAULTS };
  for (const k of Object.keys(OPS_DEFAULTS)) {
    const v = Number(s[k]);
    if (Number.isFinite(v)) out[k] = v;
  }
  return out;
}

router.get('/settings', opsAccess, async (req, res) => {
  try { res.json(await opsSettings(co(req))); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/settings', canConfigure, async (req, res) => {
  try {
    const companyId = co(req);
    if (companyId == null) return res.status(400).json({ error: 'Settings belong to a company; this login has none.' });
    const next = await opsSettings(companyId);
    for (const [k, [lo, hi]] of Object.entries(OPS_LIMITS)) {
      if (req.body?.[k] === undefined) continue;
      const v = Number(req.body[k]);
      if (!Number.isInteger(v) || v < lo || v > hi) {
        return res.status(400).json({ error: `${k.replace(/_/g, ' ')} must be a whole number from ${lo} to ${hi}` });
      }
      next[k] = v;
    }
    await pool.query(
      `INSERT INTO company_settings (company_id, module, settings, updated_at)
       VALUES ($1, 'operations', $2::jsonb, NOW())
       ON CONFLICT (company_id, module) DO UPDATE SET settings = company_settings.settings || EXCLUDED.settings, updated_at = NOW()`,
      [companyId, JSON.stringify(next)]);
    res.json(next);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Bottlenecks: the operational queues ──────────────────────────────────────
// Each queue: open items, the ones that are late, and how late on average.
// `module` gates the drill-down list; `page` is where the work is done.
const QUEUES = [
  {
    key: 'po_delivery', label: 'Purchase orders past delivery date', department: 'Procurement',
    module: 'procurement', page: 'PurchaseOrders',
    open: `SELECT po.id, po.po_number AS ref, COALESCE(v.vendor_name, v.name) AS party,
                  po.expected_delivery_date::date AS due, po.status
             FROM purchase_orders po
             LEFT JOIN vendors v ON v.id = po.supplier_id
            WHERE po.deleted_at IS NULL AND po.company_id = $1
              AND LOWER(po.status) IN ('approved','sent','issued','ordered','acknowledged','partial','partially_received')`,
    dueCol: 'due',
  },
  {
    key: 'production_late', label: 'Production orders behind plan', department: 'Production',
    module: 'production', page: 'ProductionOrders',
    open: `SELECT po.id, po.production_order_no AS ref, po.product_name AS party,
                  po.planned_end_date::date AS due, po.status
             FROM production_orders po
            WHERE po.company_id = $1
              AND LOWER(po.status) NOT IN ('completed','cancelled','closed','draft')`,
    dueCol: 'due',
  },
  {
    key: 'ticket_sla', label: 'Service tickets past SLA', department: 'Service',
    module: 'servicedesk', page: 'AllTickets',
    open: `SELECT st.id, st.ticket_number AS ref, st.title AS party,
                  st.sla_due_date::date AS due, st.status
             FROM support_tickets st
            WHERE st.deleted_at IS NULL AND st.company_id = $1
              AND st.status NOT IN ('Resolved','Closed','resolved','closed','Cancelled','cancelled')`,
    dueCol: 'due',
  },
  {
    key: 'grn_inspection', label: 'Goods waiting for inspection', department: 'Quality',
    module: 'quality', page: 'InspectionCenter',
    open: `SELECT g.id, g.grn_number AS ref, COALESCE(v.vendor_name, v.name) AS party,
                  (g.received_date::date + ($2::int * INTERVAL '1 day'))::date AS due, g.quality_status AS status
             FROM goods_receipt_notes g
             LEFT JOIN purchase_orders po ON po.id = g.po_id
             LEFT JOIN vendors v ON v.id = po.supplier_id
            WHERE g.deleted_at IS NULL AND g.company_id = $1
              AND LOWER(g.quality_status) IN ('pending','in_progress','on_hold')`,
    dueCol: 'due', setting: 'grn_inspection_days',
  },
  {
    key: 'pr_approval', label: 'Purchase requisitions waiting for approval', department: 'Procurement',
    module: 'procurement', page: 'PurchaseRequestDashboard',
    open: `SELECT pr.id, COALESCE(pr.pr_number, pr.request_number) AS ref, pr.department AS party,
                  (pr.request_date::date + ($2::int * INTERVAL '1 day'))::date AS due, pr.status
             FROM purchase_requests pr
            WHERE pr.deleted_at IS NULL AND pr.company_id = $1
              AND LOWER(pr.status) IN ('pending','pending_approval','submitted')`,
    dueCol: 'due', setting: 'pr_approval_days',
  },
  {
    key: 'so_delivery', label: 'Sales orders past promised delivery', department: 'Sales',
    module: 'sales', page: 'SalesOrders',
    open: `SELECT so.id, so.order_number AS ref, so.customer_name AS party,
                  COALESCE(so.promised_date, so.delivery_date)::date AS due, so.order_status AS status
             FROM sales_orders so
            WHERE so.deleted_at IS NULL AND so.company_id = $1
              AND LOWER(so.order_status) IN ('confirmed','accepted','approved','released','in_production','processing','ready')`,
    dueCol: 'due',
  },
  {
    key: 'task_overdue', label: 'Project tasks overdue', department: 'Projects',
    module: 'projects', page: 'KanbanBoard',
    open: `SELECT t.id, p.project_code AS ref, t.task_title AS party, t.due_date::date AS due, t.status
             FROM tasks t
             JOIN projects p ON p.id = t.project_id AND p.deleted_at IS NULL
            WHERE t.deleted_at IS NULL AND p.company_id = $1
              AND LOWER(t.status) NOT IN ('done','completed','cancelled')`,
    dueCol: 'due',
  },
  {
    key: 'field_visit', label: 'Field visits overdue', department: 'Service',
    module: 'servicedesk', page: 'FieldVisitScheduler',
    open: `SELECT fv.id, ('FV-' || fv.id) AS ref, fv.customer_name AS party, fv.visit_date::date AS due, fv.status
             FROM field_visits fv
            WHERE fv.company_id = $1
              AND LOWER(fv.status) IN ('scheduled','planned','active','pending','assigned')`,
    dueCol: 'due',
  },
];
const QUEUE_BY_KEY = Object.fromEntries(QUEUES.map(q => [q.key, q]));

function severityOf(late, avgDays) {
  if (!late) return 'ok';
  if (late >= 10 || avgDays >= 30) return 'critical';
  if (late >= 5 || avgDays >= 14) return 'high';
  if (late >= 2 || avgDays >= 7) return 'medium';
  return 'low';
}

async function queueSummary(companyId, q, settings) {
  const params = [companyId];
  if (q.setting) params.push(settings[q.setting]);
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS open,
            COUNT(*) FILTER (WHERE due < CURRENT_DATE)::int AS late,
            ROUND(AVG((CURRENT_DATE - due)) FILTER (WHERE due < CURRENT_DATE)::numeric, 1) AS avg_days_late,
            MAX(CURRENT_DATE - due) FILTER (WHERE due < CURRENT_DATE) AS max_days_late
       FROM (${q.open}) x`, params);
  const r = rows[0] || {};
  const avg = r.avg_days_late == null ? 0 : Number(r.avg_days_late);
  return {
    id: q.key, process: q.key, title: q.label, affected_dept: q.department, page: q.page,
    open: r.open || 0, late: r.late || 0,
    avg_days_late: avg, max_days_late: r.max_days_late == null ? 0 : Number(r.max_days_late),
    avg_delay_hours: Math.round(avg * 24),
    severity: severityOf(r.late || 0, avg),
  };
}

async function allQueues(req) {
  const companyId = co(req);
  const settings = await opsSettings(companyId);
  const dept = dimension(req.query, 'department');
  const proc = dimension(req.query, 'process');
  const picked = QUEUES.filter(q => (!dept || q.department === dept) && (!proc || q.key === proc));
  const out = [];
  for (const q of picked) {
    try { out.push(await queueSummary(companyId, q, settings)); }
    catch (e) { out.push({ id: q.key, process: q.key, title: q.label, affected_dept: q.department, page: q.page, open: 0, late: 0, avg_days_late: 0, max_days_late: 0, avg_delay_hours: 0, severity: 'ok', error: e.message }); }
  }
  return out;
}

const SEV_RANK = { critical: 0, high: 1, medium: 2, low: 3, ok: 4 };

// GET /api/operations/bottlenecks — every queue, worst first
router.get('/bottlenecks', opsAccess, async (req, res) => {
  try {
    const rows = await allQueues(req);
    rows.sort((a, b) => (SEV_RANK[a.severity] - SEV_RANK[b.severity]) || (b.late - a.late));
    res.json(rows.map(r => ({
      ...r,
      description: r.late
        ? `${r.late} of ${r.open} late — on average ${r.avg_days_late} day(s), oldest ${r.max_days_late} day(s)`
        : (r.open ? `${r.open} open, none late` : 'Nothing open'),
    })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/operations/bottlenecks/:process/items — the late items behind one queue
router.get('/bottlenecks/:process/items', opsAccess, async (req, res) => {
  try {
    const q = QUEUE_BY_KEY[req.params.process];
    if (!q) return res.status(404).json({ error: 'Unknown queue' });
    if (!(await can(req, q.module, 'view'))) {
      return res.status(403).json({ error: `You need ${q.module} access to see these items.` });
    }
    const settings = await opsSettings(co(req));
    const params = [co(req)];
    if (q.setting) params.push(settings[q.setting]);
    const onlyLate = req.query.all !== '1';
    const { rows } = await pool.query(
      `SELECT x.*, (CURRENT_DATE - x.due) AS days_late
         FROM (${q.open}) x
        ${onlyLate ? 'WHERE x.due < CURRENT_DATE' : ''}
        ORDER BY x.due ASC NULLS LAST
        LIMIT 200`, params);
    res.json({ process: q.key, title: q.label, page: q.page, rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/operations/workload-chart — average days late per queue (late queues only)
router.get('/workload-chart', opsAccess, async (req, res) => {
  try {
    const rows = await allQueues(req);
    res.json(rows.filter(r => r.late > 0).map(r => ({
      process: r.title, key: r.process, avg_days_late: r.avg_days_late, late: r.late,
    })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/operations/filter-options
router.get('/filter-options', opsAccess, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT DISTINCT department AS v FROM employees
        WHERE department IS NOT NULL AND TRIM(department) <> '' AND deleted_at IS NULL
          AND LOWER(status) IN ('active','probation','notice')
          AND company_id = $1
        ORDER BY v`, [co(req)]);
    const queueDepts = [...new Set(QUEUES.map(q => q.department))];
    res.json({
      departments: r.rows.map(x => x.v),
      queue_departments: queueDepts,
      processes: QUEUES.map(q => ({ value: q.key, label: q.label, department: q.department })),
    });
  } catch { res.json({ departments: [], queue_departments: [], processes: [] }); }
});

// GET /api/operations/department-workload
// Departments that have staff in THIS company, plus "No department" for staff
// with none. Load = open tasks + open tickets assigned ÷ (headcount × tasks per
// person). A department with no staff has no load figure (null), never 100 %.
router.get('/department-workload', opsAccess, async (req, res) => {
  try {
    const companyId = co(req);
    const settings = await opsSettings(companyId);
    const dept = dimension(req.query, 'department');
    const { rows } = await pool.query(`
      WITH staff AS (
        SELECT e.id, COALESCE(NULLIF(TRIM(e.department), ''), 'No department') AS department
          FROM employees e
         WHERE e.deleted_at IS NULL AND e.company_id = $1
           AND LOWER(e.status) IN ('active','probation','notice')
      ),
      t AS (
        SELECT t.assigned_to,
               COUNT(*)::int AS open_tasks,
               COUNT(*) FILTER (WHERE t.due_date < CURRENT_DATE)::int AS overdue_tasks
          FROM tasks t
          JOIN projects p ON p.id = t.project_id AND p.deleted_at IS NULL AND p.company_id = $1
         WHERE t.deleted_at IS NULL AND LOWER(t.status) NOT IN ('done','completed','cancelled')
         GROUP BY t.assigned_to
      ),
      k AS (
        SELECT st.assigned_to,
               COUNT(*)::int AS open_tickets,
               COUNT(*) FILTER (WHERE st.sla_due_date < NOW())::int AS overdue_tickets
          FROM support_tickets st
         WHERE st.deleted_at IS NULL AND st.company_id = $1
           AND st.status NOT IN ('Resolved','Closed','resolved','closed','Cancelled','cancelled')
         GROUP BY st.assigned_to
      )
      SELECT s.department AS id, s.department,
             COUNT(s.id)::int AS employee_count,
             COALESCE(SUM(t.open_tasks), 0)::int     AS active_tasks,
             COALESCE(SUM(t.overdue_tasks), 0)::int  AS overdue_tasks,
             COALESCE(SUM(k.open_tickets), 0)::int   AS open_tickets,
             COALESCE(SUM(k.overdue_tickets), 0)::int AS overdue_tickets
        FROM staff s
        LEFT JOIN t ON t.assigned_to = s.id
        LEFT JOIN k ON k.assigned_to = s.id
       WHERE ($2::text IS NULL OR s.department = $2)
       GROUP BY s.department
       ORDER BY s.department = 'No department', s.department`, [companyId, dept]);
    const cap = settings.tasks_per_person;
    res.json(rows.map(r => {
      const work = r.active_tasks + r.open_tickets;
      const capacity = r.employee_count * cap;
      return {
        ...r,
        open_work: work,
        capacity,
        avg_tasks_per_employee: r.employee_count ? Math.round((work / r.employee_count) * 10) / 10 : null,
        utilization_pct: capacity ? Math.round((work / capacity) * 1000) / 10 : null,
      };
    }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/operations/department-workload/:department/people — who carries the work
router.get('/department-workload/:department/people', opsAccess, async (req, res) => {
  try {
    const companyId = co(req);
    const d = req.params.department;
    const { rows } = await pool.query(`
      SELECT e.id, TRIM(COALESCE(e.first_name,'') || ' ' || COALESCE(e.last_name,'')) AS name, e.designation,
             (SELECT COUNT(*)::int FROM tasks t JOIN projects p ON p.id = t.project_id AND p.deleted_at IS NULL
               WHERE t.assigned_to = e.id AND t.deleted_at IS NULL AND LOWER(t.status) NOT IN ('done','completed','cancelled')) AS open_tasks,
             (SELECT COUNT(*)::int FROM tasks t JOIN projects p ON p.id = t.project_id AND p.deleted_at IS NULL
               WHERE t.assigned_to = e.id AND t.deleted_at IS NULL AND LOWER(t.status) NOT IN ('done','completed','cancelled')
                 AND t.due_date < CURRENT_DATE) AS overdue_tasks,
             (SELECT COUNT(*)::int FROM support_tickets st WHERE st.assigned_to = e.id AND st.deleted_at IS NULL
                 AND st.status NOT IN ('Resolved','Closed','resolved','closed','Cancelled','cancelled')) AS open_tickets
        FROM employees e
       WHERE e.deleted_at IS NULL AND e.company_id = $1
         AND LOWER(e.status) IN ('active','probation','notice')
         AND COALESCE(NULLIF(TRIM(e.department), ''), 'No department') = $2
       ORDER BY name`, [companyId, d]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Dropdown lists for the Operations forms ──────────────────────────────────
// Plain lists (owner rule: a picker shows its list on click). Company-scoped;
// deleted records are never offered.
const PICK = {
  projects: `SELECT id, project_code AS code, project_name AS name, account_id, customer_name
               FROM projects WHERE deleted_at IS NULL AND company_id = $1 ORDER BY project_name`,
  sales_orders: `SELECT so.id, so.order_number AS code, so.customer_name AS name, so.order_status AS status,
                        so.project_id, a.id AS account_id
                   FROM sales_orders so
                   LEFT JOIN accounts a ON a.party_id = so.customer_id AND a.deleted_at IS NULL
                  WHERE so.deleted_at IS NULL AND so.company_id = $1
                  ORDER BY so.order_date DESC NULLS LAST, so.id DESC`,
  customers: `SELECT id, COALESCE(account_name, name) AS name
                FROM accounts WHERE deleted_at IS NULL AND company_id = $1
                ORDER BY COALESCE(account_name, name)`,
  lifecycles: `SELECT li.id, li.lifecycle_number AS code, li.current_stage, li.status, li.project_id, li.sales_order_id,
                      COALESCE(p.project_name, so.customer_name) AS name
                 FROM lifecycle_instances li
                 LEFT JOIN projects p ON p.id = li.project_id
                 LEFT JOIN sales_orders so ON so.id = li.sales_order_id
                WHERE li.company_id = $1 AND (li.project_id IS NULL OR p.deleted_at IS NULL)
                ORDER BY li.id DESC`,
  engineers: `SELECT id, TRIM(COALESCE(first_name,'') || ' ' || COALESCE(last_name,'')) AS name, department
                FROM employees WHERE deleted_at IS NULL AND company_id = $1
                 AND LOWER(status) IN ('active','probation','notice')
                ORDER BY 2`,
  equipment: `SELECT id, COALESCE(equipment_tag, serial_number) AS code, equipment_name AS name, serial_number
                FROM customer_equipment WHERE company_id = $1 ORDER BY equipment_name`,
  warranties: `SELECT id, warranty_number AS code, product_name AS name, serial_number, account_id, project_id
                 FROM warranty_registrations WHERE company_id = $1 ORDER BY warranty_end DESC NULLS LAST`,
};
router.get('/pick-lists', opsAccess, async (req, res) => {
  try {
    const want = String(req.query.types || Object.keys(PICK).join(','))
      .split(',').map(s => s.trim()).filter(t => PICK[t]);
    const out = {};
    for (const t of want) {
      try { out[t] = (await pool.query(PICK[t], [co(req)])).rows; }
      catch { out[t] = []; }
    }
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/operations/project-tracker — retired 15 Dec 26: it duplicated the
// Projects list and read statuses ('On Track'…) that projects never store.
router.get('/project-tracker', (req, res) => res.status(410).json({
  error: 'Project Tracker is retired — use Projects → Projects.', code: 'PROJECT_TRACKER_RETIRED', moved_to: 'Projects',
}));

// ── Approval engine workflows (admin only) ───────────────────────────────────
// These rows drive WorkflowService.initiateWorkflow(): projects and travel call
// it today. The engine picks a workflow by module, so switching one off changes
// how those records are approved. Only admins may see or change them. New
// workflows are not created here — a workflow without steps does nothing.
const ENGINE_USERS = {
  projects: 'Runs when a project is created (Projects).',
  travel: 'Runs when a travel request is submitted (Travel Desk).',
  leaves: 'Not used — leave approvals follow Leave Settings (approval levels by reporting line).',
};

async function workflowInScope(req, id) {
  const { rows } = await pool.query(
    `SELECT * FROM workflows WHERE id = $1 AND (company_id = $2 OR company_id IS NULL)`, [id, co(req)]);
  return rows[0] || null;
}
const isSuperAdmin = (req) => hasRole(req, 'super_admin');

router.get('/workflows', canConfigure, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT w.*,
              (SELECT COUNT(*)::int FROM workflow_instances wi WHERE wi.workflow_id = w.id) AS runs,
              (SELECT COUNT(*)::int FROM workflow_instances wi WHERE wi.workflow_id = w.id AND wi.status = 'pending') AS pending_runs,
              (SELECT MAX(wi.created_at) FROM workflow_instances wi WHERE wi.workflow_id = w.id) AS last_run_at,
              COALESCE((SELECT json_agg(s ORDER BY s.sequence_order) FROM (
                 SELECT id, step_name, step_code, sequence_order, assignee_role, sla_hours, is_initial, is_terminal
                   FROM workflow_steps ws WHERE ws.workflow_id = w.id) s), '[]'::json) AS steps
         FROM workflows w
        WHERE (w.company_id = $1 OR w.company_id IS NULL)
        ORDER BY w.name`, [co(req)]);
    res.json(rows.map(w => ({ ...w, used_by: ENGINE_USERS[w.module] || 'No module starts this workflow yet.' })));
  } catch (e) {
    if (e.message.includes('does not exist')) return res.json([]);
    res.status(500).json({ error: e.message });
  }
});

router.post('/workflows', canConfigure, (req, res) => res.status(410).json({
  error: 'New approval workflows are not created here: a workflow without steps does nothing. Edit the existing ones, or use Workflow Builder for automation rules.',
  code: 'WORKFLOW_CREATE_RETIRED',
}));

router.put('/workflows/:id', canConfigure, captureBefore('workflows'), async (req, res) => {
  try {
    const wf = await workflowInScope(req, req.params.id);
    if (!wf) return res.status(404).json({ error: 'Workflow not found' });
    if (wf.company_id == null && !isSuperAdmin(req)) return res.status(403).json({ error: 'This workflow is shared by every company; only a super admin can change it.' });
    const name = req.body?.name != null ? String(req.body.name).trim() : wf.name;
    if (!name) return res.status(400).json({ error: 'Name is required' });
    const { rows } = await pool.query(
      `UPDATE workflows SET name = $1, description = $2, is_active = $3 WHERE id = $4 RETURNING *`,
      [name, req.body?.description ?? wf.description, req.body?.is_active ?? wf.is_active, wf.id]);
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/workflows/:id/toggle', canConfigure, captureBefore('workflows'), async (req, res) => {
  try {
    const wf = await workflowInScope(req, req.params.id);
    if (!wf) return res.status(404).json({ error: 'Workflow not found' });
    if (wf.company_id == null && !isSuperAdmin(req)) return res.status(403).json({ error: 'This workflow is shared by every company; only a super admin can change it.' });
    if (typeof req.body?.is_active !== 'boolean') return res.status(400).json({ error: 'is_active must be true or false' });
    const { rows } = await pool.query(`UPDATE workflows SET is_active = $1 WHERE id = $2 RETURNING *`, [req.body.is_active, wf.id]);
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /workflows/:id/steps/:stepId — rename a step, change who approves it, its SLA
router.put('/workflows/:id/steps/:stepId', canConfigure, async (req, res) => {
  try {
    const wf = await workflowInScope(req, req.params.id);
    if (!wf) return res.status(404).json({ error: 'Workflow not found' });
    if (wf.company_id == null && !isSuperAdmin(req)) return res.status(403).json({ error: 'This workflow is shared by every company; only a super admin can change it.' });
    const { rows: [step] } = await pool.query(
      `SELECT * FROM workflow_steps WHERE id = $1 AND workflow_id = $2`, [req.params.stepId, wf.id]);
    if (!step) return res.status(404).json({ error: 'Step not found' });
    const name = req.body?.step_name != null ? String(req.body.step_name).trim() : step.step_name;
    if (!name) return res.status(400).json({ error: 'Step name is required' });
    let role = step.assignee_role;
    if (req.body?.assignee_role !== undefined && !step.is_terminal) {
      role = String(req.body.assignee_role || '').trim().toLowerCase();
      if (!role) return res.status(400).json({ error: 'An approval step needs an approver role' });
      const { rows: r } = await pool.query(`SELECT 1 FROM roles WHERE LOWER(code) = $1 AND COALESCE(is_active, true) LIMIT 1`, [role]);
      if (!r.length) return res.status(400).json({ error: `Unknown role "${role}"` });
    }
    let sla = step.sla_hours;
    if (req.body?.sla_hours !== undefined && !step.is_terminal) {
      sla = req.body.sla_hours === null || req.body.sla_hours === '' ? null : Number(req.body.sla_hours);
      if (sla !== null && (!Number.isInteger(sla) || sla < 1 || sla > 720)) {
        return res.status(400).json({ error: 'SLA must be a whole number of hours from 1 to 720' });
      }
    }
    const { rows } = await pool.query(
      `UPDATE workflow_steps SET step_name = $1, assignee_role = $2, sla_hours = $3 WHERE id = $4 RETURNING *`,
      [name, role, sla, step.id]);
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Roles for the approver dropdown
router.get('/workflow-roles', canConfigure, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT LOWER(code) AS code, COALESCE(label, role_name, code) AS label
         FROM roles WHERE COALESCE(is_active, true) AND code IS NOT NULL ORDER BY 2`);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

export default router;
