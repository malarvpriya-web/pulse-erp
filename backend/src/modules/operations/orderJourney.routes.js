/**
 * Order Journey — one order, top to bottom (2 Dec 26).
 *
 *   GET /order-journey/search?q=   find an order by number, customer, inquiry
 *                                   (IEM) number or machine serial number
 *   GET /order-journey/:id         everything that happened for sales order :id
 *
 * Inquiry → quotation → order → project → production (material issued) →
 * procurement (requisitions, POs, GRNs) → quality (FAT / SAT / NCR) →
 * dispatch → installation → commissioning → machines → warranty → AMC →
 * service tickets (opened / due / resolved / closed) and field visits →
 * finance (invoices raised and paid; vendor bills).
 *
 * The older /projects/:id/full-history only started from a project, had no
 * screen, read the retired project_warranties table and left finance,
 * requisitions, material issue, installation and field visits out. This one
 * starts from the sales order, follows the links the modules now write
 * (requisition → order, ticket → machine → AMC, invoice → order) and says,
 * per stage, whether it is done, under way, not started — and where the trail
 * has a gap.
 *
 * Access: anyone who can view sales, projects, production, procurement,
 * service or finance. Money (invoice values, bills, order value) only for
 * those who can view finance or sales. Everything is held to the caller's company.
 */
import { Router } from 'express';
import pool from '../../config/db.js';
import { can } from '../../middlewares/auth.middleware.js';
import { companyOf } from '../../shared/scope.js';

const router = Router();

const VIEW_MODULES = ['sales', 'projects', 'production', 'procurement', 'servicedesk', 'finance'];

async function journeyAccess(req, res, next) {
  try {
    for (const m of VIEW_MODULES) {
      if (await can(req, m, 'view')) return next();
    }
    return res.status(403).json({ error: 'You do not have access to order journeys.' });
  } catch (e) { return res.status(500).json({ error: e.message }); }
}

function scopeOf(req, res) {
  const co = companyOf(req) ?? req.scope?.company_id ?? null;
  if (co == null && req.scope?.isGlobal !== true) {
    res.status(403).json({ error: 'No company is assigned to this login.' });
    return undefined;
  }
  return co;
}

const q = async (sql, params) => (await pool.query(sql, params)).rows;
const ids = (rows, k = 'id') => [...new Set(rows.map(r => r[k]).filter(v => v != null))];
const num = (v) => (v == null ? 0 : Number(v) || 0);
const lc = (v) => String(v || '').toLowerCase();

router.get('/search', journeyAccess, async (req, res) => {
  try {
    const co = scopeOf(req, res); if (co === undefined) return;
    const term = String(req.query.q || '').trim();
    const like = `%${term}%`;
    const rows = await q(
      `SELECT DISTINCT so.id, so.order_number, so.customer_name, so.order_date, so.order_status, so.created_at
         FROM sales_orders so
         LEFT JOIN quotations qu    ON qu.id = so.quotation_id
         LEFT JOIN opportunities op ON op.id = qu.opportunity_id
         LEFT JOIN leads le         ON le.id = op.lead_id
        WHERE so.deleted_at IS NULL AND ($1::int IS NULL OR so.company_id = $1)
          AND ($2 = '' OR so.order_number ILIKE $3 OR so.customer_name ILIKE $3 OR le.iem_no ILIKE $3
               OR EXISTS (SELECT 1 FROM warranty_registrations w
                           WHERE w.sales_order_id = so.id AND w.serial_number ILIKE $3)
               OR EXISTS (SELECT 1 FROM customer_equipment ce
                           WHERE so.project_id IS NOT NULL AND ce.project_id = so.project_id AND ce.serial_number ILIKE $3))
        ORDER BY so.created_at DESC
        LIMIT 30`,
      [co, term, like]);
    res.json({ rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/:id', journeyAccess, async (req, res) => {
  try {
    const co = scopeOf(req, res); if (co === undefined) return;
    const soId = parseInt(req.params.id, 10);
    if (!Number.isInteger(soId) || soId <= 0) return res.status(400).json({ error: 'Invalid order id' });

    const seeMoney = (await can(req, 'finance', 'view')) || (await can(req, 'sales', 'view'));
    const seeFinance = await can(req, 'finance', 'view');

    // ── Order ──────────────────────────────────────────────────────────────
    const [so] = await q(
      `SELECT so.* FROM sales_orders so
        WHERE so.id = $1 AND so.deleted_at IS NULL AND ($2::int IS NULL OR so.company_id = $2)`, [soId, co]);
    if (!so) return res.status(404).json({ error: 'Sales order not found' });
    const C = so.company_id;   // every lookup below is held to the ORDER's company

    const items = await q(
      `SELECT id, item_code, description, quantity, unit_price,
              ROUND(COALESCE(quantity, 0) * COALESCE(unit_price, 0), 2) AS amount
         FROM sales_order_items WHERE order_id = $1 ORDER BY id`, [so.id]);

    // ── Inquiry → opportunity → quotation ─────────────────────────────────
    const [quotation] = so.quotation_id ? await q(
      `SELECT id, quotation_number, status, total_amount, quotation_date, created_at, opportunity_id, version
         FROM quotations WHERE id = $1 AND company_id IS NOT DISTINCT FROM $2`, [so.quotation_id, C]) : [];
    const [opportunity] = quotation ? await q(
      `SELECT id, opportunity_number, opportunity_name, stage, expected_value, created_at, lead_id, order_won_date
         FROM opportunities
        WHERE (id = $1 OR quotation_id = $2) AND company_id IS NOT DISTINCT FROM $3
        ORDER BY (id = $1) DESC LIMIT 1`, [quotation.opportunity_id || 0, quotation.id, C]) : [];
    const [lead] = opportunity?.lead_id ? await q(
      `SELECT id, iem_no, company_name, contact_person, lead_source, status, created_at
         FROM leads WHERE id = $1 AND company_id IS NOT DISTINCT FROM $2`, [opportunity.lead_id, C]) : [];

    // ── Project / lifecycle ───────────────────────────────────────────────
    const lifecycles = await q(
      `SELECT id, lifecycle_number, current_stage, status, project_id, production_order_id, created_at
         FROM lifecycle_instances WHERE sales_order_id = $1 AND company_id IS NOT DISTINCT FROM $2
        ORDER BY id`, [so.id, C]);
    const projectId = so.project_id || lifecycles.find(l => l.project_id)?.project_id || null;
    const [project] = projectId ? await q(
      `SELECT id, project_code, project_name, status, start_date, end_date, created_at
         FROM projects WHERE id = $1 AND company_id IS NOT DISTINCT FROM $2`, [projectId, C]) : [];
    const pid = project?.id ?? null;

    // ── Production + material issued ──────────────────────────────────────
    const production = await q(
      `SELECT id, production_order_no, product_name, status, quantity_planned, quantity_completed,
              planned_start_date, planned_end_date, actual_start_at, actual_end_at, serial_number, created_at
         FROM production_orders
        WHERE (sales_order_id = $1 OR ($2::int IS NOT NULL AND project_id = $2))
          AND company_id IS NOT DISTINCT FROM $3
        ORDER BY id`, [so.id, pid, C]);
    const prodIds = ids(production);
    const issues = prodIds.length ? await q(
      `SELECT production_order_id, COUNT(*)::int AS lines, COALESCE(SUM(total_cost), 0) AS cost,
              MIN(issued_at) AS first_at, MAX(issued_at) AS last_at
         FROM material_issue_logs
        WHERE production_order_id = ANY($1::int[]) AND reversed_at IS NULL
        GROUP BY production_order_id`, [prodIds]) : [];

    // ── Procurement ───────────────────────────────────────────────────────
    const requisitions = await q(
      `SELECT id, request_number, status, total_amount, request_date, required_date, created_at,
              sales_order_id, production_order_id, project_id
         FROM purchase_requests
        WHERE deleted_at IS NULL AND company_id IS NOT DISTINCT FROM $4
          AND (sales_order_id = $1 OR ($2::int IS NOT NULL AND project_id = $2)
               OR production_order_id = ANY($3::int[]))
        ORDER BY id`, [so.id, pid, prodIds, C]);
    const prIds = ids(requisitions);
    const purchaseOrders = await q(
      `SELECT po.id, po.po_number, po.status, po.order_date, po.expected_delivery_date, po.created_at,
              po.total_amount, po.currency, po.pr_id, v.vendor_name
         FROM purchase_orders po
         LEFT JOIN vendors v ON v.id = po.supplier_id
        WHERE po.deleted_at IS NULL AND po.company_id IS NOT DISTINCT FROM $4
          AND (po.sales_order_id = $1 OR ($2::int IS NOT NULL AND po.project_id = $2) OR po.pr_id = ANY($3::int[]))
        ORDER BY po.id`, [so.id, pid, prIds, C]);
    const poIds = ids(purchaseOrders);
    const grns = poIds.length ? await q(
      `SELECT id, grn_number, po_id, status, quality_status, received_date, created_at
         FROM goods_receipt_notes WHERE po_id = ANY($1::int[]) AND deleted_at IS NULL ORDER BY id`, [poIds]) : [];
    const grnIds = ids(grns);

    // ── Quality ───────────────────────────────────────────────────────────
    const fat = await q(
      `SELECT id, fat_number, status, scheduled_date, actual_date, certificate_number, created_at
         FROM fat_trackers
        WHERE company_id IS NOT DISTINCT FROM $3
          AND (($1::int IS NOT NULL AND project_id = $1) OR production_order_id = ANY($2::int[]))
        ORDER BY id`, [pid, prodIds, C]);
    const sat = pid ? await q(
      `SELECT id, sat_number, status, scheduled_date, actual_date, client_signed_off, created_at
         FROM sat_trackers WHERE project_id = $1 AND company_id IS NOT DISTINCT FROM $2 ORDER BY id`, [pid, C]) : [];
    const ncrs = await q(
      `SELECT id, ncr_number, title, severity, status, created_at, resolved_at
         FROM ncr_reports
        WHERE company_id IS NOT DISTINCT FROM $5
          AND (($1::int IS NOT NULL AND project_id = $1)
               OR (LOWER(reference_type) = 'production_order' AND reference_id = ANY($2::int[]))
               OR po_id = ANY($3::int[]) OR grn_id = ANY($4::int[]))
        ORDER BY id`, [pid, prodIds, poIds, grnIds, C]);

    // ── Dispatch ──────────────────────────────────────────────────────────
    const pickLists = await q(
      `SELECT id, status, created_at, completed_at FROM pick_lists
        WHERE sales_order_id = $1 AND company_id IS NOT DISTINCT FROM $2 ORDER BY id`, [so.id, C]);
    const shipments = await q(
      `SELECT id, dispatch_ref, tracking_number, courier_partner, status, dispatch_date, expected_delivery,
              actual_delivery, pod_image_url, created_at
         FROM shipments
        WHERE company_id IS NOT DISTINCT FROM $2
          AND (sales_order_id = $1 OR (reference_type = 'sales_order' AND reference_id = $1))
        ORDER BY id`, [so.id, C]);

    // ── Installation → commissioning ──────────────────────────────────────
    const installations = await q(
      `SELECT id, installation_number, status, requested_date, scheduled_date, actual_start_at, actual_end_at,
              customer_accepted, customer_accepted_at, engineer_id, equipment_id, commissioning_workflow_id, created_at
         FROM installation_requests
        WHERE company_id IS NOT DISTINCT FROM $3
          AND (sales_order_id = $1 OR ($2::int IS NOT NULL AND project_id = $2))
        ORDER BY id`, [so.id, pid, C]);
    const commissioning = await q(
      `SELECT id, workflow_number, status, engineer_name, scheduled_date, completed_date, equipment_id,
              certificate_number, warranty_activated, customer_sign_time, created_at
         FROM commissioning_workflows
        WHERE company_id IS NOT DISTINCT FROM $3
          AND (id = ANY($1::int[]) OR ($2::int IS NOT NULL AND project_id = $2))
        ORDER BY id`, [ids(installations, 'commissioning_workflow_id'), pid, C]);

    // ── Machines → warranty → AMC ─────────────────────────────────────────
    const warrantiesBySo = await q(
      `SELECT * FROM warranty_registrations WHERE sales_order_id = $1 AND company_id IS NOT DISTINCT FROM $2`, [so.id, C]);
    const eqSeed = [...new Set([
      ...ids(commissioning, 'equipment_id'), ...ids(installations, 'equipment_id'), ...ids(warrantiesBySo, 'equipment_id'),
    ])];
    const machines = await q(
      `SELECT id, equipment_name, equipment_tag, model_number, serial_number, installation_date, site_location,
              warranty_status, warranty_expiry, amc_status, amc_contract_id, status, connection_state, last_seen_at
         FROM customer_equipment
        WHERE company_id IS NOT DISTINCT FROM $3
          AND (id = ANY($1::int[]) OR ($2::int IS NOT NULL AND project_id = $2))
        ORDER BY id`, [eqSeed, pid, C]);
    const eqIds = ids(machines);
    const serials = [...new Set(machines.map(m => m.serial_number).filter(Boolean))];
    const warranties = await q(
      `SELECT id, warranty_number, serial_number, warranty_start, warranty_end, status, equipment_id, amc_contract_id,
              (warranty_end - CURRENT_DATE) AS days_left
         FROM warranty_registrations
        WHERE company_id IS NOT DISTINCT FROM $4
          AND (sales_order_id = $1 OR equipment_id = ANY($2::int[]) OR ($3::int IS NOT NULL AND project_id = $3))
        ORDER BY warranty_end NULLS LAST, id`, [so.id, eqIds, pid, C]);
    const amcs = await q(
      `SELECT id, contract_number, status, start_date, end_date, contract_value, billing_frequency,
              last_invoice_date, next_renewal_date, serial_number, equipment_id, created_at
         FROM amc_contracts
        WHERE deleted_at IS NULL AND company_id IS NOT DISTINCT FROM $5
          AND (sales_order_id = $1 OR ($2::int IS NOT NULL AND project_id = $2)
               OR equipment_id = ANY($3::int[]) OR id = ANY($4::int[]))
        ORDER BY start_date, id`, [so.id, pid, eqIds, ids(machines, 'amc_contract_id'), C]);
    const amcIds = ids(amcs);

    // ── Service ───────────────────────────────────────────────────────────
    const tickets = await q(
      `SELECT id, ticket_number, title, status, priority, service_type, serial_number, equipment_id, amc_contract_id,
              created_at, first_responded_at, resolved_at, closed_at, sla_due_date, sla_breached,
              ROUND(EXTRACT(EPOCH FROM (COALESCE(resolved_at, closed_at, NOW()) - created_at)) / 3600, 1) AS hours_open
         FROM support_tickets
        WHERE deleted_at IS NULL AND company_id IS NOT DISTINCT FROM $5
          AND (($1::int IS NOT NULL AND project_id = $1) OR equipment_id = ANY($2::int[])
               OR amc_contract_id = ANY($3::int[]) OR serial_number = ANY($4::text[]))
        ORDER BY created_at`, [pid, eqIds, amcIds, serials, C]);
    const visits = await q(
      `SELECT id, visit_type, purpose, status, visit_date, engineer_name, completed_at, ticket_id_int, amc_contract_id, serial_number
         FROM field_visits
        WHERE company_id IS NOT DISTINCT FROM $4
          AND (ticket_id_int = ANY($1::int[]) OR amc_contract_id = ANY($2::int[]) OR serial_number = ANY($3::text[]))
        ORDER BY visit_date NULLS LAST, id`, [ids(tickets), amcIds, serials, C]);

    // ── Finance ───────────────────────────────────────────────────────────
    const invoices = seeFinance ? await q(
      `SELECT id, invoice_number, invoice_date, due_date, total_amount, paid_amount, balance, status, created_at
         FROM invoices
        WHERE deleted_at IS NULL AND company_id IS NOT DISTINCT FROM $2
          AND (sales_order_id = $1 OR id = $3)
        ORDER BY invoice_date, id`, [so.id, C, so.invoice_id || 0]) : null;
    const bills = seeFinance && poIds.length ? await q(
      `SELECT id, bill_number, po_id, bill_date, total_amount, balance, status
         FROM bills WHERE po_id = ANY($1::int[]) AND company_id IS NOT DISTINCT FROM $2 ORDER BY id`, [poIds, C]) : (seeFinance ? [] : null);

    // ── Stage summary ─────────────────────────────────────────────────────
    const DONE = ['completed', 'closed', 'done', 'delivered', 'received', 'signed_off', 'passed', 'approved', 'resolved', 'paid', 'accepted'];
    const isDone = (s) => DONE.includes(lc(s));
    const openTickets = tickets.filter(t => !['resolved', 'closed'].includes(lc(t.status)));
    const lateTickets = openTickets.filter(t => t.sla_due_date && new Date(t.sla_due_date) < new Date());
    const activeWarranty = warranties.find(w => num(w.days_left) >= 0);
    const activeAmc = amcs.find(a => lc(a.status) === 'active');
    const invoiced = invoices ? invoices.filter(i => lc(i.status) !== 'cancelled').reduce((s, i) => s + num(i.total_amount), 0) : null;
    const received = invoices ? invoices.filter(i => lc(i.status) !== 'cancelled').reduce((s, i) => s + num(i.paid_amount), 0) : null;
    const delivered = !!so.delivered_at || shipments.some(s => lc(s.status) === 'delivered' || s.actual_delivery);
    const dispatched = !!so.dispatched_at || shipments.length > 0;

    const stage = (key, label, status, summary, count = null) => ({ key, label, status, summary, count });
    const stages = [
      stage('inquiry', 'Inquiry', lead ? 'done' : 'missing',
        lead ? `${lead.iem_no || `Lead #${lead.id}`} — ${lead.company_name || ''}` : 'This order is not linked to an inquiry'),
      stage('quotation', 'Quotation', quotation ? 'done' : 'missing',
        quotation ? `${quotation.quotation_number} (${quotation.status || '—'})` : 'No quotation on this order'),
      stage('order', 'Sales Order', 'done', `${so.order_number} — ${so.order_status || ''}`),
      stage('production', 'Production',
        !production.length ? 'pending' : production.every(p => isDone(p.status)) ? 'done' : 'active',
        production.length ? `${production.filter(p => isDone(p.status)).length} of ${production.length} production orders complete` : 'No production order yet',
        production.length),
      stage('procurement', 'Procurement',
        !requisitions.length && !purchaseOrders.length ? 'pending'
          : purchaseOrders.length && purchaseOrders.every(p => ['received', 'closed', 'completed', 'cancelled'].includes(lc(p.status))) ? 'done' : 'active',
        `${requisitions.length} requisition(s), ${purchaseOrders.length} PO(s), ${grns.length} GRN(s)`,
        requisitions.length + purchaseOrders.length),
      stage('inventory', 'Stores / Material', issues.length ? 'done' : production.length ? 'active' : 'pending',
        issues.length ? `${issues.reduce((s, i) => s + i.lines, 0)} material issue line(s) to production` : 'No material issued yet',
        issues.reduce((s, i) => s + i.lines, 0)),
      stage('quality', 'Quality (FAT / SAT / NCR)',
        ncrs.some(n => !isDone(n.status)) ? 'active' : (fat.length || sat.length || ncrs.length) ? 'done' : 'pending',
        `${fat.length} FAT, ${sat.length} SAT, ${ncrs.length} NCR (${ncrs.filter(n => !isDone(n.status)).length} open)`,
        fat.length + sat.length + ncrs.length),
      stage('dispatch', 'Dispatch / Delivery', delivered ? 'done' : dispatched ? 'active' : 'pending',
        delivered ? 'Delivered'
          : dispatched ? (shipments.length ? `${shipments.length} shipment(s) on the way` : 'Marked dispatched — no shipment record')
          : 'Not dispatched yet', shipments.length),
      stage('installation', 'Installation',
        !installations.length ? 'pending' : installations.every(i => isDone(i.status) || i.customer_accepted) ? 'done' : 'active',
        installations.length ? installations.map(i => `${i.installation_number}: ${i.status}`).join(', ') : 'No installation request', installations.length),
      stage('commissioning', 'Commissioning',
        !commissioning.length ? 'pending' : commissioning.every(c => isDone(c.status)) ? 'done' : 'active',
        commissioning.length ? commissioning.map(c => `${c.workflow_number || `#${c.id}`}: ${c.status}`).join(', ') : 'Not commissioned yet', commissioning.length),
      stage('warranty', 'Warranty', !warranties.length ? 'pending' : activeWarranty ? 'active' : 'done',
        activeWarranty ? `In warranty — ends ${String(activeWarranty.warranty_end).slice(0, 10)} (${activeWarranty.days_left} days)`
          : warranties.length ? 'Warranty ended' : 'No warranty registered', warranties.length),
      stage('amc', 'AMC', activeAmc ? 'active' : amcs.length ? 'done' : 'pending',
        activeAmc ? `${activeAmc.contract_number} — until ${String(activeAmc.end_date).slice(0, 10)}`
          : amcs.length ? 'AMC ended' : 'No AMC contract', amcs.length),
      stage('service', 'Service / Support', !tickets.length ? 'pending' : openTickets.length ? 'active' : 'done',
        tickets.length ? `${tickets.length} ticket(s), ${openTickets.length} open${lateTickets.length ? `, ${lateTickets.length} past SLA` : ''}` : 'No service requests',
        tickets.length),
      stage('finance', 'Billing / Collection',
        invoices == null ? 'hidden' : !invoices.length ? 'pending'
          : (invoiced >= num(so.total_amount) - 0.5 && received >= invoiced - 0.5) ? 'done' : 'active',
        invoices == null ? 'Finance access needed'
          : invoices.length ? `Invoiced ${invoiced.toFixed(2)} of ${num(so.total_amount).toFixed(2)}, received ${received.toFixed(2)}` : 'Not invoiced yet',
        invoices ? invoices.length : null),
    ];

    // ── Gaps in the trail ─────────────────────────────────────────────────
    const gaps = [];
    if (!quotation) gaps.push('The order is not linked to a quotation, so its inquiry cannot be traced.');
    else if (!lead) gaps.push('The quotation is not linked to an inquiry (lead).');
    if (!project && !lifecycles.length) gaps.push('No project / lifecycle was set up for this order.');
    if (production.length && !issues.length && production.some(p => ['in_progress', 'completed'].includes(lc(p.status))))
      gaps.push('Production has started but no material issue is recorded against it.');
    if (dispatched && invoices && !invoices.length) gaps.push('Goods are dispatched but no invoice is linked to this order.');
    if (delivered && !installations.length && !commissioning.length) gaps.push('Delivered, but no installation or commissioning is recorded.');
    if (commissioning.some(c => isDone(c.status)) && !warranties.length) gaps.push('Commissioned, but no warranty is registered.');
    const endingSoon = warranties.filter(w => !w.amc_contract_id && num(w.days_left) <= 90 && num(w.days_left) >= -60);
    if (endingSoon.length && !activeAmc) gaps.push(`${endingSoon.length} warranty(ies) ending within 90 days with no AMC — offer one from AMC Management.`);
    if (lateTickets.length) gaps.push(`${lateTickets.length} open service ticket(s) are past their SLA.`);
    const unlinkedTickets = tickets.filter(t => !t.equipment_id);
    if (unlinkedTickets.length) gaps.push(`${unlinkedTickets.length} service ticket(s) are not linked to a machine.`);

    // ── Timeline ──────────────────────────────────────────────────────────
    const ev = (date, stageKey, title, status) => (date ? { date, stage: stageKey, title, status: status || null } : null);
    const timeline = [
      lead && ev(lead.created_at, 'inquiry', `Inquiry ${lead.iem_no || `#${lead.id}`} — ${lead.company_name || ''}`, lead.status),
      opportunity && ev(opportunity.created_at, 'inquiry', `Opportunity ${opportunity.opportunity_number || opportunity.opportunity_name || ''}`, opportunity.stage),
      quotation && ev(quotation.created_at, 'quotation', `Quotation ${quotation.quotation_number}`, quotation.status),
      ev(so.created_at, 'order', `Sales order ${so.order_number}`, so.order_status),
      project && ev(project.created_at, 'order', `Project ${project.project_code}`, project.status),
      ...production.map(p => ev(p.created_at, 'production', `Production order ${p.production_order_no}`, p.status)),
      ...production.filter(p => p.actual_end_at).map(p => ev(p.actual_end_at, 'production', `Production finished ${p.production_order_no}`, 'completed')),
      ...issues.map(i => ev(i.first_at, 'inventory', `Material issued to ${production.find(p => p.id === i.production_order_id)?.production_order_no || 'production'} (${i.lines} lines)`, null)),
      ...requisitions.map(r => ev(r.created_at, 'procurement', `Requisition ${r.request_number}`, r.status)),
      ...purchaseOrders.map(p => ev(p.created_at, 'procurement', `PO ${p.po_number}${p.vendor_name ? ` — ${p.vendor_name}` : ''}`, p.status)),
      ...grns.map(g => ev(g.received_date || g.created_at, 'procurement', `Goods received ${g.grn_number}`, g.quality_status || g.status)),
      ...fat.map(f => ev(f.actual_date || f.created_at, 'quality', `FAT ${f.fat_number || `#${f.id}`}`, f.status)),
      ...ncrs.map(n => ev(n.created_at, 'quality', `NCR ${n.ncr_number || `#${n.id}`} — ${n.title || ''}`, n.status)),
      ...shipments.map(s => ev(s.dispatch_date || s.created_at, 'dispatch', `Dispatched ${s.dispatch_ref || s.tracking_number || `#${s.id}`}`, s.status)),
      ...shipments.filter(s => s.actual_delivery).map(s => ev(s.actual_delivery, 'dispatch', `Delivered ${s.dispatch_ref || s.tracking_number || ''}`, 'delivered')),
      ...installations.map(i => ev(i.created_at, 'installation', `Installation ${i.installation_number}`, i.status)),
      ...commissioning.map(c => ev(c.completed_date || c.created_at, 'commissioning', `Commissioning ${c.workflow_number || `#${c.id}`}`, c.status)),
      ...sat.map(s => ev(s.actual_date || s.created_at, 'quality', `SAT ${s.sat_number || `#${s.id}`}`, s.status)),
      ...warranties.map(w => ev(w.warranty_start, 'warranty', `Warranty ${w.warranty_number} starts (${w.serial_number || ''})`, w.status)),
      ...amcs.map(a => ev(a.start_date || a.created_at, 'amc', `AMC ${a.contract_number} starts`, a.status)),
      ...tickets.map(t => ev(t.created_at, 'service', `Ticket ${t.ticket_number} opened — ${t.title || ''}`, t.status)),
      ...tickets.filter(t => t.closed_at || t.resolved_at).map(t => ev(t.closed_at || t.resolved_at, 'service', `Ticket ${t.ticket_number} ${t.closed_at ? 'closed' : 'resolved'}`, t.sla_breached ? 'SLA breached' : 'within SLA')),
      ...visits.map(v => ev(v.visit_date, 'service', `Field visit${v.engineer_name ? ` — ${v.engineer_name}` : ''}${v.purpose ? `: ${v.purpose}` : ''}`, v.status)),
      ...(invoices || []).map(i => ev(i.invoice_date || i.created_at, 'finance', `Invoice ${i.invoice_number}`, i.status)),
    ].filter(Boolean).sort((a, b) => new Date(a.date) - new Date(b.date));

    const hideMoney = (rows, keys) => (seeMoney ? rows : rows.map(r => { const o = { ...r }; keys.forEach(k => delete o[k]); return o; }));

    res.json({
      order: seeMoney ? so : { ...so, subtotal: undefined, tax_amount: undefined, total_amount: undefined },
      items: hideMoney(items, ['unit_price', 'amount']),
      stages, gaps, timeline,
      access: { money: seeMoney, finance: seeFinance },
      detail: {
        lead: lead || null, opportunity: opportunity || null,
        quotation: quotation ? (seeMoney ? quotation : { ...quotation, total_amount: undefined }) : null,
        project: project || null, lifecycles,
        production, material_issues: hideMoney(issues, ['cost']),
        requisitions: hideMoney(requisitions, ['total_amount']),
        purchase_orders: hideMoney(purchaseOrders, ['total_amount']),
        grns, fat, sat, ncrs, pick_lists: pickLists, shipments,
        installations, commissioning, machines, warranties,
        amc_contracts: hideMoney(amcs, ['contract_value']),
        tickets, field_visits: visits,
        invoices, bills,
      },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

export default router;
