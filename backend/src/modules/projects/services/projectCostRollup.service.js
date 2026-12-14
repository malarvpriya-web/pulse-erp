/**
 * projectCostRollup.service.js
 *
 * Full project profitability rollup covering ALL cost categories:
 *   material_cost        — raw material issued (rm_issues)
 *   labour_cost          — timesheet hours × billing rate
 *   travel_cost          — approved travel requests
 *   manufacturing_cost   — production order actual/estimated cost
 *   procurement_overhead — purchase order spend (direct procurement)
 *   quality_cost         — quality inspections + NCR resolution
 *   installation_cost    — field visit labour + parts (service_tickets type=installation)
 *   commissioning_cost   — commissioning report cost fields
 *   service_cost         — support tickets (type=service / break-fix)
 *   amc_revenue          — AMC contract value collected (offset)
 *   other_cost           — hand-entered cost lines (project_cost_transactions, no reference_module)
 *   revenue              — BILLED: completed billing milestones
 *   total_revenue        — contract value + AMC revenue (the profit basis)
 *
 * Profit = total_revenue − total_cost. Every screen reads these stored columns
 * through projectFinancials.service.js — never re-add them in a route.
 *
 * Old note: Actual Margin = Revenue + AMC Revenue
 *               − material − labour − travel − manufacturing
 *               − procurement_overhead − quality − installation
 *               − commissioning − service
 */

import pool from '../../shared/db.js';
import projectCostRepository from '../repositories/projectCost.repository.js';
import { projectTravelActual } from '../../travel/travelSpend.service.js';
import { getProjectSettings } from './projectSettings.service.js';

/* ── Helper: safe column/table existence checks ────────────────────────── */
async function tableExists(name) {
  const { rows } = await pool.query(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
       WHERE table_schema='public' AND table_name=$1
     ) AS ok`,
    [name]
  );
  return !!rows[0]?.ok;
}

async function columnExists(table, column) {
  const { rows } = await pool.query(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema='public' AND table_name=$1 AND column_name=$2
     ) AS ok`,
    [table, column]
  );
  return !!rows[0]?.ok;
}

/* ── 1. Material cost — raw material issues ─────────────────────────────── */
async function getMaterialCost(projectId) {
  const hasIssues   = await tableExists('rm_issues');
  const hasItems    = await tableExists('rm_issue_items');
  const hasProjCol  = hasIssues && await columnExists('rm_issues', 'project_id');
  if (!hasIssues || !hasItems || !hasProjCol) return 0;

  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(rii.quantity * COALESCE(rii.rate, 0)), 0) AS total
     FROM rm_issue_items rii
     JOIN rm_issues ri ON ri.id = rii.issue_id
     WHERE ri.project_id = $1 AND ri.deleted_at IS NULL`,
    [projectId]
  );
  return parseFloat(rows[0]?.total || 0);
}

/**
 * Fallback hourly rate for timesheet lines with no billing rate on the project
 * member and no rate on the entry itself. This is an ASSUMPTION baked into
 * labour_cost — a project whose members carry no billing_rate will still report
 * a labour figure, computed at this rate.
 */
const DEFAULT_HOURLY_RATE = 500;

/* ── 2. Labour cost — timesheets ────────────────────────────────────────── */
async function getLabourCost(projectId) {
  if (!await tableExists('timesheet_entries')) return 0;

  const hasHoursWorked = await columnExists('timesheet_entries', 'hours_worked');
  const hasHours       = await columnExists('timesheet_entries', 'hours');
  const hasProjId      = await columnExists('timesheet_entries', 'project_id');
  if (!hasProjId || (!hasHoursWorked && !hasHours)) return 0;

  // Either hours column may be the filled one.
  const hoursExpr = hasHoursWorked && hasHours
    ? 'COALESCE(te.hours_worked, te.hours, 0)'
    : hasHoursWorked ? 'COALESCE(te.hours_worked, 0)' : 'COALESCE(te.hours, 0)';
  const hasPM     = await tableExists('project_members');
  const hasBR     = hasPM && await columnExists('project_members', 'billing_rate');
  const hasHR     = await columnExists('timesheet_entries', 'hourly_rate');

  // Compose the rate from the columns that actually exist. The previous version
  // probed for te.hourly_rate but then referenced it unconditionally on the
  // hasBR branch, so on a schema with project_members.billing_rate and NO
  // timesheet_entries.hourly_rate (the live one) every recalculation died with
  // 42703 — which is why project_cost_summary has never held a row this engine
  // wrote. DEFAULT_HOURLY_RATE is an assumed fallback, not a measured rate.
  const rateParts = [];
  // NULLIF(…,0): a member saved with rate 0 means "not set", not "free" —
  // 0 is not NULL, so COALESCE stopped at it and labour cost came out ₹0 for
  // every project (found 14 Dec 26).
  if (hasBR) rateParts.push('NULLIF(pm.billing_rate, 0)');
  if (hasHR) rateParts.push('NULLIF(te.hourly_rate, 0)');
  // Fallback rate = Projects → Settings "Default labour cost rate" (14 Dec 26).
  const { rows: [own] } = await pool.query(`SELECT company_id FROM projects WHERE id=$1`, [projectId]);
  const { default_cost_rate_inr } = await getProjectSettings(own?.company_id);
  rateParts.push(String(Number(default_cost_rate_inr) || DEFAULT_HOURLY_RATE));
  const rateExpr = `COALESCE(${rateParts.join(', ')})`;

  const query = hasBR
    ? `SELECT COALESCE(SUM(${hoursExpr} * ${rateExpr}), 0) AS total
       FROM timesheet_entries te
       LEFT JOIN project_members pm ON pm.project_id=te.project_id AND pm.employee_id=te.employee_id
       WHERE te.project_id=$1 AND te.deleted_at IS NULL
         AND LOWER(COALESCE(te.status,'')) NOT IN ('draft','rejected')`
    : `SELECT COALESCE(SUM(${hoursExpr} * ${rateExpr}), 0) AS total
       FROM timesheet_entries te
       WHERE te.project_id=$1 AND te.deleted_at IS NULL
         AND LOWER(COALESCE(te.status,'')) NOT IN ('draft','rejected')`;

  const { rows } = await pool.query(query, [projectId]);
  return parseFloat(rows[0]?.total || 0);
}

/* ── 3. Travel cost — ACTUAL travel spend (26 Nov 26) ───────────────────────
 * Paid company-borne claims + confirmed bookings on the project's trips AND on
 * its opportunity's pre-sales trips (travelSpend.service.js — the same figure
 * Project 360 and Project Profitability show). It used to sum the estimated
 * budget of every pending/approved trip. */
async function getTravelCost(projectId) {
  return projectTravelActual(projectId);
}

/* ── 4. Manufacturing cost — production orders ──────────────────────────── */
async function getManufacturingCost(projectId) {
  if (!await tableExists('production_orders')) return 0;
  const hasProjId = await columnExists('production_orders', 'project_id');
  if (!hasProjId) return 0;

  const hasTotalCost = await columnExists('production_orders', 'total_cost');
  const hasEstCost   = await columnExists('production_orders', 'estimated_cost');
  const costExpr     = hasTotalCost ? 'COALESCE(total_cost,0)' : hasEstCost ? 'COALESCE(estimated_cost,0)' : '0';

  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(${costExpr}), 0) AS total
     FROM production_orders
     WHERE project_id=$1`,
    [projectId]
  );
  return parseFloat(rows[0]?.total || 0);
}

/* ── 5. Procurement overhead — purchase orders linked to project ─────────── */
async function getProcurementCost(projectId) {
  if (!await tableExists('purchase_orders')) return 0;
  const hasProjId = await columnExists('purchase_orders', 'project_id');
  if (!hasProjId) return 0;

  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(COALESCE(total_amount, 0)), 0) AS total
     FROM purchase_orders
     WHERE project_id=$1 AND status NOT IN ('cancelled', 'rejected')
       AND deleted_at IS NULL`,
    [projectId]
  );
  return parseFloat(rows[0]?.total || 0);
}

/* ── 6. Quality cost — inspection + NCR resolution labour ───────────────── */
async function getQualityCost(projectId) {
  let total = 0;

  // NCR resolution cost (if column exists)
  if (await tableExists('ncr_reports') && await columnExists('ncr_reports', 'project_id')) {
    const hasCost = await columnExists('ncr_reports', 'resolution_cost');
    if (hasCost) {
      const { rows } = await pool.query(
        `SELECT COALESCE(SUM(COALESCE(resolution_cost,0)),0) AS total
         FROM ncr_reports WHERE project_id=$1`,
        [projectId]
      );
      total += parseFloat(rows[0]?.total || 0);
    }
  }

  // Inspection cost via production_order project link (quality_inspections)
  if (await tableExists('quality_inspections') && await columnExists('quality_inspections', 'inspection_cost')) {
    const hasPO = await columnExists('quality_inspections', 'production_order_id');
    if (hasPO && await tableExists('production_orders') && await columnExists('production_orders', 'project_id')) {
      const { rows } = await pool.query(
        `SELECT COALESCE(SUM(COALESCE(qi.inspection_cost,0)),0) AS total
         FROM quality_inspections qi
         JOIN production_orders po ON po.id = qi.production_order_id
         WHERE po.project_id=$1`,
        [projectId]
      );
      total += parseFloat(rows[0]?.total || 0);
    }
  }

  return total;
}

/* ── 7. Installation cost — field service tickets of type installation ───── */
async function getInstallationCost(projectId) {
  if (!await tableExists('support_tickets')) return 0;
  const hasProjId = await columnExists('support_tickets', 'project_id');
  if (!hasProjId) return 0;

  const hasType     = await columnExists('support_tickets', 'ticket_type');
  const hasSvcCost  = await columnExists('support_tickets', 'service_cost');
  const hasParts    = await columnExists('support_tickets', 'parts_cost');

  const costExpr = [
    hasSvcCost ? 'COALESCE(service_cost,0)' : null,
    hasParts   ? 'COALESCE(parts_cost,0)'   : null,
  ].filter(Boolean).join(' + ') || '0';

  const typeFilter = hasType ? `AND LOWER(ticket_type) IN ('installation','commissioning')` : '';

  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(${costExpr}), 0) AS total
     FROM support_tickets
     WHERE project_id=$1 ${typeFilter} AND deleted_at IS NULL`,
    [projectId]
  );
  return parseFloat(rows[0]?.total || 0);
}

/* ── 8. Commissioning cost — commissioning_reports cost fields ──────────── */
async function getCommissioningCost(projectId) {
  if (!await tableExists('commissioning_reports')) return 0;
  if (!await tableExists('lifecycle_instances'))   return 0;

  const hasLiProjId  = await columnExists('lifecycle_instances', 'project_id');
  const hasCommCost  = await columnExists('commissioning_reports', 'commissioning_cost');
  const hasTravCost  = await columnExists('commissioning_reports', 'travel_cost');
  if (!hasLiProjId) return 0;

  const costExpr = [
    hasCommCost ? 'COALESCE(cr.commissioning_cost,0)' : null,
    hasTravCost ? 'COALESCE(cr.travel_cost,0)'        : null,
  ].filter(Boolean).join(' + ') || '0';

  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(${costExpr}), 0) AS total
     FROM commissioning_reports cr
     JOIN lifecycle_instances li ON li.id = cr.lifecycle_instance_id
     WHERE li.project_id=$1`,
    [projectId]
  );
  return parseFloat(rows[0]?.total || 0);
}

/* ── 9. Service cost — break-fix support tickets ────────────────────────── */
async function getServiceCost(projectId) {
  if (!await tableExists('support_tickets')) return 0;
  const hasProjId = await columnExists('support_tickets', 'project_id');
  if (!hasProjId) return 0;

  const hasType    = await columnExists('support_tickets', 'ticket_type');
  const hasSvcCost = await columnExists('support_tickets', 'service_cost');
  const hasParts   = await columnExists('support_tickets', 'parts_cost');

  const costExpr = [
    hasSvcCost ? 'COALESCE(service_cost,0)' : null,
    hasParts   ? 'COALESCE(parts_cost,0)'   : null,
  ].filter(Boolean).join(' + ') || '0';

  // Exclude installation tickets (already counted above)
  const typeFilter = hasType
    ? `AND LOWER(ticket_type) NOT IN ('installation','commissioning')`
    : '';

  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(${costExpr}), 0) AS total
     FROM support_tickets
     WHERE project_id=$1 ${typeFilter} AND deleted_at IS NULL`,
    [projectId]
  );
  return parseFloat(rows[0]?.total || 0);
}

/* ── 10. AMC revenue — active AMC contracts linked to this project ──────── */
async function getAmcRevenue(projectId) {
  if (!await tableExists('amc_contracts')) return 0;
  const hasProjId = await columnExists('amc_contracts', 'project_id');
  if (!hasProjId) return 0;

  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(COALESCE(contract_value,0)),0) AS total
     FROM amc_contracts
     WHERE project_id=$1 AND status IN ('active','completed')`,
    [projectId]
  );
  return parseFloat(rows[0]?.total || 0);
}

/* ── 11. Revenue (14 Dec 26 — one definition, see projectFinancials.service.js)
 * contractValue = the project's contract value (budget_amount, fallback budget).
 * billed        = completed billing milestones.
 * It used to be "billed milestones, or the contract value when nothing was billed
 * yet", so two projects' profits meant different things and the figure jumped
 * the day the first milestone was invoiced. Profit is now always measured
 * against the contract; billed is stored separately (pcs.revenue). */
async function getRevenue(projectId) {
  const { rows: [p] } = await pool.query(
    `SELECT COALESCE(budget_amount, budget, 0) AS contract_value FROM projects WHERE id=$1`,
    [projectId]
  );
  const { rows: [m] } = await pool.query(
    `SELECT COALESCE(SUM(COALESCE(amount,0)),0) AS total
       FROM project_milestones
      WHERE project_id=$1 AND status='completed' AND billing_milestone=TRUE`,
    [projectId]
  );
  return { contractValue: parseFloat(p?.contract_value || 0), billed: parseFloat(m?.total || 0) };
}

/* ── 12. Manual cost lines — Financials → Transactions entries typed by hand.
 * Lines captured FROM a module (reference_module set: travel, procurement,
 * timesheets…) are already counted above from their source tables, so only
 * the hand-entered ones are added here. */
async function getManualCost(projectId) {
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(amount),0) AS total
       FROM project_cost_transactions
      WHERE project_id=$1 AND reference_module IS NULL`,
    [projectId]
  );
  return parseFloat(rows[0]?.total || 0);
}

/* ── Main: full recalculation ───────────────────────────────────────────── */
export async function recalculateProjectCost(projectId) {
  const [
    materialCost,
    labourCost,
    travelCost,
    manufacturingCost,
    procurementOverhead,
    qualityCost,
    installationCost,
    commissioningCost,
    serviceCost,
    amcRevenue,
    { contractValue, billed },
    otherCost,
  ] = await Promise.all([
    getMaterialCost(projectId),
    getLabourCost(projectId),
    getTravelCost(projectId),
    getManufacturingCost(projectId),
    getProcurementCost(projectId),
    getQualityCost(projectId),
    getInstallationCost(projectId),
    getCommissioningCost(projectId),
    getServiceCost(projectId),
    getAmcRevenue(projectId),
    getRevenue(projectId),
    getManualCost(projectId),
  ]);

  const totalCost = materialCost + labourCost + travelCost + manufacturingCost
    + procurementOverhead + qualityCost + installationCost + commissioningCost + serviceCost
    + otherCost;

  const revenue      = billed;                       // stored as pcs.revenue = billed
  const totalRevenue = contractValue + amcRevenue;   // pcs.total_revenue = profit basis
  const profit       = totalRevenue - totalCost;
  const marginPct    = totalRevenue > 0 ? (profit / totalRevenue) * 100 : 0;

  // Persist to project_cost_summary with all new columns
  try {
    await pool.query(
      `INSERT INTO project_cost_summary
         (project_id, labour_cost, material_cost, expense_cost, travel_cost,
          manufacturing_cost, subcontractor_cost, procurement_overhead,
          quality_cost, installation_cost, commissioning_cost, service_cost,
          amc_revenue, total_revenue, total_cost, revenue, profit, margin_pct,
          other_cost, actual_profit, last_calculated_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,0,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$16,NOW(),NOW())
       ON CONFLICT (project_id) DO UPDATE SET
         labour_cost          = $2,
         material_cost        = $3,
         expense_cost         = $4,
         travel_cost          = $5,
         manufacturing_cost   = $6,
         procurement_overhead = $7,
         quality_cost         = $8,
         installation_cost    = $9,
         commissioning_cost   = $10,
         service_cost         = $11,
         amc_revenue          = $12,
         total_revenue        = $13,
         total_cost           = $14,
         revenue              = $15,
         profit               = $16,
         margin_pct           = $17,
         other_cost           = $18,
         actual_profit        = $16,
         subcontractor_cost   = 0,
         last_calculated_at   = NOW(),
         updated_at           = NOW()`,
      [
        projectId,
        labourCost, materialCost,
        travelCost + manufacturingCost,  // expense_cost (legacy compat)
        travelCost, manufacturingCost,
        procurementOverhead, qualityCost,
        installationCost, commissioningCost, serviceCost,
        amcRevenue, totalRevenue, totalCost,
        revenue, profit,
        parseFloat(marginPct.toFixed(2)),
        otherCost,
      ]
    );
  } catch (err) {
    // Fallback: use legacy upsert if new columns don't exist yet
    await projectCostRepository.upsert(projectId, {
      labour_cost:       labourCost,
      material_cost:     materialCost,
      expense_cost:      travelCost + manufacturingCost,
      travel_cost:       travelCost,
      manufacturing_cost: manufacturingCost,
      revenue,
    });
  }

  return {
    project_id:          parseInt(projectId, 10),
    material_cost:       materialCost,
    labour_cost:         labourCost,
    travel_cost:         travelCost,
    manufacturing_cost:  manufacturingCost,
    procurement_overhead: procurementOverhead,
    quality_cost:        qualityCost,
    installation_cost:   installationCost,
    commissioning_cost:  commissioningCost,
    service_cost:        serviceCost,
    other_cost:          otherCost,
    total_cost:          totalCost,
    amc_revenue:         amcRevenue,
    contract_value:      contractValue,
    invoice_revenue:     revenue,
    total_revenue:       totalRevenue,
    profit,
    margin_pct:          parseFloat(marginPct.toFixed(2)),
  };
}
