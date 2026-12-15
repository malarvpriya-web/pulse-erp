import { Router } from 'express';
import pool from '../../config/db.js';
import { companyOf } from '../../shared/scope.js';

const router = Router();

// ─── Global Entity Search ─────────────────────────────────────────────────────
// GET /global-search?q=<query>&limit=<n>
// Searches employees, BOMs, production orders, customers, projects, complaints,
// invoices, and inventory items. Returns grouped results with deep-link page keys.
router.get('/', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q || q.length < 2) return res.json({ groups: [] });

  const limit = Math.min(parseInt(req.query.limit, 10) || 5, 20);
  const wild  = `%${q}%`;
  // null company_id (super_admin global scope) intentionally sees all companies;
  // every other role is restricted to their own company_id.
  const companyId = req.scope?.company_id ?? null;

  try {
    const [employees, boms, prodOrders, customers, projects, complaints, inventory,
           serials, batches, grns] =
      await Promise.allSettled([

        // Employees
        pool.query(
          `SELECT id, first_name || ' ' || last_name AS label,
                  office_id AS meta, department AS group_label
           FROM employees
           WHERE (first_name ILIKE $1 OR last_name ILIKE $1 OR office_id ILIKE $1
                  OR department ILIKE $1)
             AND status = 'active'
             AND ($3::int IS NULL OR company_id = $3)
           ORDER BY first_name LIMIT $2`,
          [wild, limit, companyId]
        ),

        // BOM headers
        pool.query(
          `SELECT id, bom_number AS label, product_name AS meta, 'BOM' AS group_label
           FROM bom_headers
           WHERE (bom_number ILIKE $1 OR product_name ILIKE $1)
             AND ($3::int IS NULL OR company_id = $3)
           ORDER BY created_at DESC LIMIT $2`,
          [wild, limit, companyId]
        ),

        // Production orders
        pool.query(
          `SELECT id, production_order_no AS label, product_name AS meta, status AS group_label
           FROM production_orders
           WHERE (production_order_no ILIKE $1 OR product_name ILIKE $1)
             AND ($3::int IS NULL OR company_id = $3)
           ORDER BY created_at DESC LIMIT $2`,
          [wild, limit, companyId]
        ),

        // Customers (from invoices)
        pool.query(
          `SELECT DISTINCT ON (party_name) id, party_name AS label,
                  '' AS meta, 'Customer' AS group_label
           FROM invoices
           WHERE party_name ILIKE $1
             AND ($3::int IS NULL OR company_id = $3)
           ORDER BY party_name, created_at DESC LIMIT $2`,
          [wild, limit, companyId]
        ),

        // Projects
        pool.query(
          `SELECT id, project_name AS label, status AS meta, 'Project' AS group_label
           FROM projects
           WHERE (project_name ILIKE $1 OR description ILIKE $1)
             AND ($3::int IS NULL OR company_id = $3)
           ORDER BY created_at DESC LIMIT $2`,
          [wild, limit, companyId]
        ),

        // Complaints / tickets
        pool.query(
          `SELECT id, title AS label, status AS meta, 'Complaint' AS group_label
           FROM complaints
           WHERE (title ILIKE $1 OR description ILIKE $1)
             AND ($3::int IS NULL OR company_id = $3)
           ORDER BY created_at DESC LIMIT $2`,
          [wild, limit, companyId]
        ),

        // Inventory items — also by manufacturer part number, the identifier a
        // defect notice or a datasheet actually quotes.
        pool.query(
          `SELECT id, item_name AS label, item_code AS meta, category AS group_label
           FROM inventory_items
           WHERE (item_name ILIKE $1 OR item_code ILIKE $1 OR manufacturer_part_no ILIKE $1)
             AND ($3::int IS NULL OR company_id = $3)
           ORDER BY item_name LIMIT $2`,
          [wild, limit, companyId]
        ),

        // ── Traceability anchors ──────────────────────────────────────────
        // Serials, lots and GRNs were reachable ONLY from inside the genealogy
        // screen, so anyone holding a physical panel or a defect notice had to
        // already know which screen to open before they could look it up. These
        // are the identifiers people search with when something goes wrong.
        pool.query(
          `SELECT sn.id, sn.serial_number AS label,
                  COALESCE(ii.item_name, '') AS meta
             FROM serial_numbers sn
             LEFT JOIN inventory_items ii ON ii.id = sn.item_id
            WHERE sn.serial_number ILIKE $1 AND sn.deleted_at IS NULL
              AND ($3::int IS NULL OR sn.company_id = $3)
            ORDER BY sn.id DESC LIMIT $2`,
          [wild, limit, companyId]
        ),
        pool.query(
          `SELECT b.id, b.batch_number AS label,
                  TRIM(BOTH ' · ' FROM CONCAT_WS(' · ', ii.item_name,
                    CASE WHEN b.supplier_batch_no IS NOT NULL
                         THEN 'supplier lot ' || b.supplier_batch_no END)) AS meta
             FROM inventory_batches b
             LEFT JOIN inventory_items ii ON ii.id = b.item_id
            WHERE (b.batch_number ILIKE $1 OR b.supplier_batch_no ILIKE $1
                   OR b.manufacturer_part_no ILIKE $1)
              AND b.deleted_at IS NULL
              AND ($3::int IS NULL OR b.company_id = $3)
            ORDER BY b.id DESC LIMIT $2`,
          [wild, limit, companyId]
        ),
        pool.query(
          `SELECT id, grn_number AS label,
                  COALESCE(quality_status, status, '') AS meta
             FROM goods_receipt_notes
            WHERE grn_number ILIKE $1 AND deleted_at IS NULL
              AND ($3::int IS NULL OR company_id = $3)
            ORDER BY id DESC LIMIT $2`,
          [wild, limit, companyId]
        ),
      ]);

    const groups = [
      { type: 'employee',   label: 'Employees',         page: 'EmployeesData',      data: employees },
      { type: 'bom',        label: 'Bills of Materials', page: 'BOMBuilder',         data: boms },
      { type: 'production', label: 'Production Orders',  page: 'ProductionOrders',   data: prodOrders },
      { type: 'customer',   label: 'Customers',          page: 'Accounts',           data: customers },
      { type: 'project',    label: 'Projects',           page: 'ProjectsDashboard',  data: projects },
      { type: 'complaint',  label: 'Complaints',         page: 'AllComplaints',      data: complaints },
      { type: 'inventory',  label: 'Inventory Items',    page: 'ItemMaster',         data: inventory },
      { type: 'serial',     label: 'Serial Numbers',     page: 'GenealogyTrace',     data: serials },
      { type: 'batch',      label: 'Batches / Lots',     page: 'GenealogyTrace',     data: batches },
      { type: 'grn',        label: 'Goods Receipts',     page: 'GRNList',            data: grns },
    ]
      .map(g => ({
        type:  g.type,
        label: g.label,
        page:  g.page,
        items: g.data.status === 'fulfilled'
          ? (g.data.value.rows || []).map(r => ({
              id:    r.id,
              label: r.label,
              meta:  r.meta,
            }))
          : [],
      }))
      .filter(g => g.items.length > 0);

    res.json({ groups, query: q });
  } catch (err) {
    console.error('[global-search] Error:', err.message);
    res.status(500).json({ error: 'Search failed', groups: [] });
  }
});

// ─── Workflow summary (for WorkflowVisualizer) ────────────────────────────────
// GET /global-search/workflow-summary
// Returns counts, alert metrics, and pipeline values per business stage
router.get('/workflow-summary', async (req, res) => {
  try {
    // companyOf, not req.scope: a login with no company used to read every
    // company's pipeline (null = no filter). Only a real global scope may.
    const companyId = companyOf(req);
    if (companyId == null && req.scope?.isGlobal !== true) {
      return res.status(403).json({ error: 'No company is assigned to this login.' });
    }

    const [leads, proposals, orders, engineering, production, quality, dispatch,
           installation, service, closed] =
      await Promise.allSettled([

        // Leads — active pipeline (not won/lost/closed)
        pool.query(
          `SELECT COUNT(*) AS count,
                  COUNT(*) FILTER (WHERE created_at < NOW() - INTERVAL '30 days' AND LOWER(status) NOT IN ('won','lost','closed')) AS overdue,
                  COALESCE(SUM(estimated_value), 0)::numeric AS value
           FROM leads
           WHERE deleted_at IS NULL
             AND LOWER(status) NOT IN ('won','lost','closed')
             AND ($1::int IS NULL OR company_id = $1)`,
          [companyId],
        ),

        // Proposals — quotations sent or in draft
        pool.query(
          `SELECT COUNT(*) AS count,
                  COUNT(*) FILTER (WHERE created_at < NOW() - INTERVAL '14 days') AS overdue,
                  COALESCE(SUM(total_amount), 0)::numeric AS value
           FROM quotations
           WHERE LOWER(status) IN ('draft','sent','active','revised','pending_approval')
             AND deleted_at IS NULL
             AND ($1::int IS NULL OR company_id = $1)`,
          [companyId],
        ),

        // Orders — OPEN sales orders (15 Dec 26: completed / delivered / invoiced
        // orders used to be counted as active work). Overdue = past the promised
        // (else requested) delivery date.
        pool.query(
          `SELECT COUNT(*) AS count,
                  COUNT(*) FILTER (WHERE LOWER(order_status) IN ('pending','draft')) AS alerts,
                  COUNT(*) FILTER (WHERE COALESCE(promised_date, delivery_date) < CURRENT_DATE) AS overdue,
                  COALESCE(SUM(total_amount), 0)::numeric AS value
           FROM sales_orders
           WHERE deleted_at IS NULL
             AND LOWER(order_status) NOT IN ('closed','cancelled','completed','delivered','dispatched','invoiced')
             AND ($1::int IS NULL OR company_id = $1)`,
          [companyId],
        ),

        // Engineering — lifecycle instances in design stage
        pool.query(
          `SELECT COUNT(*) AS count,
                  COUNT(*) FILTER (WHERE status = 'on_hold') AS alerts
           FROM lifecycle_instances
           WHERE current_stage = 'design' AND status IN ('active','on_hold')
             AND ($1::int IS NULL OR company_id = $1)`,
          [companyId],
        ),

        // Production orders in progress — real column is planned_end_date, not scheduled_end
        pool.query(
          `SELECT COUNT(*) AS count,
                  COUNT(*) FILTER (WHERE status = 'on_hold') AS alerts,
                  COUNT(*) FILTER (WHERE planned_end_date < NOW() AND status NOT IN ('completed','cancelled')) AS overdue
           FROM production_orders
           WHERE status NOT IN ('completed','cancelled')
             AND ($1::int IS NULL OR company_id = $1)`,
          [companyId],
        ),

        // Quality — goods waiting for inspection (the GRN's quality status) plus
        // open records in Quality's inspection register (inspection_reports).
        // It used to read quality_inspections, a retired store with no rows.
        pool.query(
          `SELECT
             (SELECT COUNT(*) FROM goods_receipt_notes g
               WHERE g.deleted_at IS NULL AND LOWER(g.quality_status) IN ('pending','in_progress','on_hold')
                 AND ($1::int IS NULL OR g.company_id = $1))
           + (SELECT COUNT(*) FROM inspection_reports ir
               WHERE LOWER(ir.status) IN ('pending','in_progress','open','draft')
                 AND ($1::int IS NULL OR ir.company_id = $1)) AS count,
             (SELECT COUNT(*) FROM inspection_reports ir
               WHERE LOWER(COALESCE(ir.overall_result, '')) IN ('fail','failed','rejected')
                 AND COALESCE(ir.inspected_at, ir.updated_at) >= NOW() - INTERVAL '30 days'
                 AND ($1::int IS NULL OR ir.company_id = $1)) AS alerts`,
          [companyId],
        ),

        // Dispatch — lifecycle instances in dispatch stage
        pool.query(
          `SELECT COUNT(*) AS count
           FROM lifecycle_instances
           WHERE current_stage = 'dispatch' AND status = 'active'
             AND ($1::int IS NULL OR company_id = $1)`,
          [companyId],
        ),

        // Installation — lifecycle instances at site
        pool.query(
          `SELECT COUNT(*) AS count,
                  COUNT(*) FILTER (WHERE status = 'on_hold') AS alerts
           FROM lifecycle_instances
           WHERE current_stage = 'installation' AND status IN ('active','on_hold')
             AND ($1::int IS NULL OR company_id = $1)`,
          [companyId],
        ),

        // Service — open tickets (overdue = open > 7 days; separate from lead count)
        // service_tickets doesn't exist — real table is support_tickets.
        pool.query(
          `SELECT COUNT(*) AS count,
                  COUNT(*) FILTER (WHERE priority IN ('Critical','High')) AS alerts,
                  COUNT(*) FILTER (WHERE created_at < NOW() - INTERVAL '7 days'
                                     AND status NOT IN ('Resolved','Closed')) AS overdue
           FROM support_tickets
           WHERE status NOT IN ('Resolved','Closed') AND deleted_at IS NULL
             AND ($1::int IS NULL OR company_id = $1)`,
          [companyId],
        ),

        // Closed this calendar month
        pool.query(
          `SELECT COUNT(*) AS count
           FROM lifecycle_instances
           WHERE status = 'completed'
             AND updated_at >= date_trunc('month', NOW())
             AND ($1::int IS NULL OR company_id = $1)`,
          [companyId],
        ),
      ]);

    const safe = (r, field = 'count') => {
      if (r.status === 'fulfilled') return parseInt(r.value.rows[0]?.[field] ?? 0, 10);
      return 0;
    };
    const safeVal = (r, field = 'value') => {
      if (r.status === 'fulfilled') return parseFloat(r.value.rows[0]?.[field] ?? 0);
      return 0;
    };

    res.json({
      lead:         { count: safe(leads),        overdue: safe(leads, 'overdue'),        alerts: 0,                          value: safeVal(leads) },
      proposal:     { count: safe(proposals),     overdue: safe(proposals, 'overdue'),    alerts: 0,                          value: safeVal(proposals) },
      order:        { count: safe(orders),        overdue: safe(orders, 'overdue'),                             alerts: safe(orders, 'alerts'),     value: safeVal(orders) },
      engineering:  { count: safe(engineering),   overdue: 0,                             alerts: safe(engineering, 'alerts'), value: 0 },
      production:   { count: safe(production),    overdue: safe(production, 'overdue'),   alerts: safe(production, 'alerts'), value: 0 },
      quality:      { count: safe(quality),       overdue: 0,                             alerts: safe(quality, 'alerts'),    value: 0 },
      dispatch:     { count: safe(dispatch),      overdue: 0,                             alerts: 0,                          value: 0 },
      installation: { count: safe(installation),  overdue: 0,                             alerts: safe(installation, 'alerts'), value: 0 },
      service:      { count: safe(service),       overdue: safe(service, 'overdue'),      alerts: safe(service, 'alerts'),    value: 0 },
      closed:       { count: safe(closed),        overdue: 0,                             alerts: 0,                          value: 0 },
    });
  } catch (err) {
    console.error('[global-search] workflow-summary error:', err.message);
    res.status(500).json({ error: 'Failed to fetch workflow summary' });
  }
});

export default router;
