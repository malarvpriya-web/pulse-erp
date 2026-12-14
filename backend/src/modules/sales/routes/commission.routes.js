// backend/src/modules/sales/routes/commission.routes.js
import { Router } from 'express';
import pool from '../../../config/db.js';
import { logAudit } from '../../../services/AuditService.js';
import { companyOf, employeeOf } from '../../../shared/scope.js';
import { requirePermission } from '../../../middlewares/auth.middleware.js';
import { captureBefore } from '../../../middlewares/captureBefore.js';

const router = Router();

// RETIRED for new work (9 Dec 26, owner: "commission will be paid by the target
// achieved"). There is one system: the yearly incentive on target achievement
// (salesIncentive.service.js — slabs in Payroll Center → Settings → Sales
// incentive, shown on Sales → Targets & Commission → Commission, paid through
// payroll). Per-order plans / payouts would pay a second time, so nothing new is
// written here; the old rows stay readable as history.
router.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  return res.status(410).json({
    code: 'COMMISSION_ON_TARGET',
    error: 'Commission is paid on the yearly target achieved. Set the slabs in Payroll Center → Settings → Sales incentive; see Sales → Targets & Commission → Commission.',
  });
});

/**
 * Authorization for this router.
 *
 * Every route here was previously gated by verifyToken alone. The router is
 * mounted `v1Router.use("/commissions", verifyToken, commissionRoutes)`, so a
 * plain `employee` token got 200 on all 16 of them — confirmed live on
 * 2026-09-03 by reading /leaderboard (every rep's earnings, ranked),
 * /statements/1 (one named rep's full entry history), and by creating a
 * commission plan at a 50% rate with POST /plans.
 *
 * Commission is compensation, so the split is deliberately not one gate:
 *   canRead     — 'sales'.'view'    : sees plan structure and their own numbers
 *   canAdminister — 'sales'.'approve': creates/edits plans, computes, pays out,
 *                    claws back, and sees other people's statements.
 * role_permissions already grants sales.approve to sales_manager, admin and
 * super_admin only, and explicitly denies it to sales_exec, so this needs no
 * new matrix rows.
 */
const canRead        = requirePermission('sales', 'view');
const canAdminister  = requirePermission('sales', 'approve');

/**
 * A rep may read their OWN statement; anyone else's needs sales.approve.
 * commission_entries.rep_id carries an employees.id (there is no FK on the
 * column, but every writer in this file resolves an employee), so the caller's
 * identity is resolved through employeeOf() and never taken from the URL.
 */
async function canReadStatement(req, res, next) {
  try {
    const mine = await employeeOf(req, pool);
    if (mine != null && String(mine) === String(req.params.repId)) return next();
    return canAdminister(req, res, next);
  } catch {
    return res.status(403).json({ error: 'Forbidden' });
  }
}

// ── GET /stats — KPI cards ────────────────────────────────────────────────────
// A plan is running when switched on AND today is inside its dates (9 Dec 26):
// plans whose end date had passed were still counted and shown as Active.
const PLAN_RUNNING = `(is_active AND (effective_from IS NULL OR effective_from <= CURRENT_DATE)
                        AND (effective_to IS NULL OR effective_to >= CURRENT_DATE))`;
const PLAN_STATE = `CASE WHEN NOT is_active THEN 'inactive'
                         WHEN effective_to IS NOT NULL AND effective_to < CURRENT_DATE THEN 'ended'
                         WHEN effective_from IS NOT NULL AND effective_from > CURRENT_DATE THEN 'upcoming'
                         ELSE 'active' END`;

router.get('/stats', canRead, async (req, res) => {
  try {
    const cid = companyOf(req);
    const now = new Date();
    const fyYear = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
    const fyStart = `${fyYear}-04-01`; // Indian FY: Apr–Mar, corrected for Jan–Mar

    // Promise.all (9 Dec 26): allSettled turned a failed query into ₹0.
    const [earnedR, pendingR, paidR, plansR] = await Promise.all([
      pool.query(
        `SELECT COALESCE(SUM(commission_amount),0) AS total
         FROM commission_entries
         WHERE company_id=$1 AND status != 'clawback'
           AND earned_date >= $2`,
        [cid, fyStart]
      ),
      pool.query(
        `SELECT COALESCE(SUM(commission_amount),0) AS total
         FROM commission_entries
         WHERE company_id=$1 AND status='pending'`,
        [cid]
      ),
      pool.query(
        `SELECT COALESCE(SUM(net_payout),0) AS total
         FROM commission_payouts
         WHERE company_id=$1 AND status='paid'
           AND payment_date >= $2`,
        [cid, fyStart]
      ),
      pool.query(
        `SELECT COUNT(*) AS total FROM commission_plans
         WHERE company_id=$1 AND ${PLAN_RUNNING}`,
        [cid]
      ),
    ]);

    res.json({
      total_earned:   parseFloat(earnedR.rows[0].total),
      pending_payout: parseFloat(pendingR.rows[0].total),
      paid_ytd:       parseFloat(paidR.rows[0].total),
      active_plans:   parseInt(plansR.rows[0].total, 10),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /plans ────────────────────────────────────────────────────────────────
router.get('/plans', canRead, async (req, res) => {
  try {
    const cid = companyOf(req);
    const result = await pool.query(
      `SELECT *, ${PLAN_STATE} AS state FROM commission_plans
       WHERE company_id=$1
       ORDER BY (${PLAN_RUNNING}) DESC, created_at DESC`,
      [cid]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /plans ───────────────────────────────────────────────────────────────
router.post('/plans', canAdminister, async (req, res) => {
  try {
    const cid = companyOf(req);
    const {
      name, rep_id, rep_name, plan_type, base_rate_pct,
      tiered_slabs, applies_to, product_ids,
      effective_from, effective_to, clawback_period_days,
    } = req.body;
    const result = await pool.query(
      `INSERT INTO commission_plans
         (company_id, name, rep_id, rep_name, plan_type, base_rate_pct,
          tiered_slabs, applies_to, product_ids,
          effective_from, effective_to, clawback_period_days)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [
        cid, name, rep_id || null, rep_name || null,
        plan_type || 'percentage', base_rate_pct || 0,
        JSON.stringify(tiered_slabs || []),
        applies_to || 'all_products',
        JSON.stringify(product_ids || []),
        effective_from || null, effective_to || null,
        clawback_period_days || 30,
      ]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── PUT /plans/:id ────────────────────────────────────────────────────────────
router.put('/plans/:id', canAdminister, async (req, res) => {
  try {
    const cid = companyOf(req);
    const { id } = req.params;
    const {
      name, rep_id, rep_name, plan_type, base_rate_pct,
      tiered_slabs, applies_to, product_ids,
      effective_from, effective_to, clawback_period_days, is_active,
    } = req.body;
    const result = await pool.query(
      `UPDATE commission_plans SET
         name=COALESCE($1,name),
         rep_id=COALESCE($2,rep_id),
         rep_name=COALESCE($3,rep_name),
         plan_type=COALESCE($4,plan_type),
         base_rate_pct=COALESCE($5,base_rate_pct),
         tiered_slabs=COALESCE($6,tiered_slabs),
         applies_to=COALESCE($7,applies_to),
         product_ids=COALESCE($8,product_ids),
         effective_from=COALESCE($9,effective_from),
         effective_to=COALESCE($10,effective_to),
         clawback_period_days=COALESCE($11,clawback_period_days),
         is_active=COALESCE($12,is_active)
       WHERE id=$13 AND company_id=$14 RETURNING *`,
      [
        name, rep_id, rep_name, plan_type, base_rate_pct,
        tiered_slabs ? JSON.stringify(tiered_slabs) : null,
        applies_to,
        product_ids ? JSON.stringify(product_ids) : null,
        effective_from, effective_to, clawback_period_days, is_active,
        id, cid,
      ]
    );
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /plans/:id/assign ────────────────────────────────────────────────────
router.post('/plans/:id/assign', canAdminister, async (req, res) => {
  try {
    const cid = companyOf(req);
    const { id } = req.params;
    const { rep_id, rep_name } = req.body;
    const result = await pool.query(
      `UPDATE commission_plans SET rep_id=$1, rep_name=$2
       WHERE id=$3 AND company_id=$4 RETURNING *`,
      [rep_id, rep_name, id, cid]
    );
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── DELETE /plans/:id ─────────────────────────────────────────────────────────
router.delete('/plans/:id', canAdminister, captureBefore('commission_plans'), async (req, res) => {
  try {
    const cid = companyOf(req);
    await pool.query(
      `UPDATE commission_plans SET is_active=false
       WHERE id=$1 AND company_id=$2`,
      [req.params.id, cid]
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /entries ──────────────────────────────────────────────────────────────
router.get('/entries', canRead, async (req, res) => {
  try {
    const cid = companyOf(req);
    const { rep_id, status, month } = req.query;
    let query = `SELECT * FROM commission_entries WHERE company_id=$1`;
    const params = [cid];
    let idx = 2;
    if (rep_id) { query += ` AND rep_id=$${idx++}`; params.push(rep_id); }
    if (status) { query += ` AND status=$${idx++}`; params.push(status); }
    if (month)  { query += ` AND TO_CHAR(earned_date,'YYYY-MM')=$${idx++}`; params.push(month); }
    query += ` ORDER BY created_at DESC`;
    const result = await pool.query(query, params);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /compute — calculate commission for a single order ──────────────────
router.post('/compute', canAdminister, async (req, res) => {
  try {
    const cid = companyOf(req);
    const { order_id, rep_id, rep_name, sale_amount, order_ref, customer_name } = req.body;

    const planResult = await pool.query(
      `SELECT * FROM commission_plans
       WHERE company_id=$1 AND rep_id=$2 AND is_active=true
         AND (effective_to IS NULL OR effective_to >= CURRENT_DATE)
       ORDER BY created_at DESC LIMIT 1`,
      [cid, rep_id]
    );
    if (planResult.rows.length === 0) {
      return res.status(404).json({ error: 'No active commission plan found for rep' });
    }
    const plan = planResult.rows[0];
    let commissionRate = parseFloat(plan.base_rate_pct) || 0;
    let breakdown = { plan_type: plan.plan_type, rate_applied: commissionRate };

    if (plan.plan_type === 'tiered' && plan.tiered_slabs?.length > 0) {
      const ytdResult = await pool.query(
        `SELECT COALESCE(SUM(sale_amount),0) AS ytd_revenue
         FROM commission_entries
         WHERE company_id=$1 AND rep_id=$2
           AND EXTRACT(YEAR FROM earned_date)=EXTRACT(YEAR FROM CURRENT_DATE)
           AND status!='clawback'`,
        [cid, rep_id]
      );
      const ytdRevenue = parseFloat(ytdResult.rows[0].ytd_revenue);
      const totalRevenue = ytdRevenue + parseFloat(sale_amount);
      for (const slab of plan.tiered_slabs) {
        if (totalRevenue >= slab.min_revenue && (!slab.max_revenue || totalRevenue <= slab.max_revenue)) {
          commissionRate = parseFloat(slab.rate_pct);
          breakdown = { ...breakdown, ytd_revenue: ytdRevenue, slab_applied: slab };
          break;
        }
      }
    } else if (plan.plan_type === 'flat') {
      const commissionAmount = parseFloat(plan.base_rate_pct) || 0;
      const entry = await pool.query(
        `INSERT INTO commission_entries
           (company_id, plan_id, rep_id, rep_name, order_id, order_ref,
            customer_name, sale_amount, commission_rate, commission_amount)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,$9) RETURNING *`,
        [cid, plan.id, rep_id, rep_name, order_id, order_ref, customer_name, sale_amount, commissionAmount]
      );
      return res.json({ entry: entry.rows[0], breakdown: { plan_type: 'flat', fixed_amount: commissionAmount } });
    }

    const commissionAmount = (parseFloat(sale_amount) * commissionRate) / 100;
    const entry = await pool.query(
      `INSERT INTO commission_entries
         (company_id, plan_id, rep_id, rep_name, order_id, order_ref,
          customer_name, sale_amount, commission_rate, commission_amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [cid, plan.id, rep_id, rep_name, order_id, order_ref, customer_name, sale_amount, commissionRate, commissionAmount]
    );
    res.json({ entry: entry.rows[0], breakdown });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /compute-all-pending ─────────────────────────────────────────────────
router.post('/compute-all-pending', canAdminister, (_req, res) => {
  res.status(501).json({ error: 'Use POST /commissions/compute with a specific order.' });
});

// ── POST /entries/:id/clawback ────────────────────────────────────────────────
router.post('/entries/:id/clawback', canAdminister, async (req, res) => {
  try {
    const cid = companyOf(req);
    const { clawback_reason } = req.body;
    const entry = await pool.query(
      `UPDATE commission_entries SET status='clawback', clawback_reason=$1
       WHERE id=$2 AND company_id=$3 RETURNING *`,
      [clawback_reason, req.params.id, cid]
    );
    if (entry.rows.length === 0) return res.status(404).json({ error: 'Entry not found' });
    await pool.query(
      `UPDATE commission_payouts
       SET deductions = deductions + $1,
           net_payout = GREATEST(0, total_commission - (deductions + $1))
       WHERE company_id=$2 AND rep_id=$3 AND status='draft'
         AND period_from <= CURRENT_DATE AND period_to >= CURRENT_DATE`,
      [entry.rows[0].commission_amount, cid, entry.rows[0].rep_id]
    );
    res.json(entry.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /payouts ──────────────────────────────────────────────────────────────
router.get('/payouts', canRead, async (req, res) => {
  try {
    const cid = companyOf(req);
    const result = await pool.query(
      `SELECT * FROM commission_payouts
       WHERE company_id=$1 ORDER BY created_at DESC`,
      [cid]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /payouts ─────────────────────────────────────────────────────────────
router.post('/payouts', canAdminister, async (req, res) => {
  try {
    const cid = companyOf(req);
    const { rep_id, period_from, period_to } = req.body;
    const repNameRow = await pool.query(
      `SELECT rep_name FROM commission_plans
       WHERE company_id=$1 AND rep_id=$2 LIMIT 1`,
      [cid, rep_id]
    );
    const name = repNameRow.rows.length > 0 ? repNameRow.rows[0].rep_name : `Rep ${rep_id}`;
    const totals = await pool.query(
      `SELECT COALESCE(SUM(commission_amount),0) AS total
       FROM commission_entries
       WHERE company_id=$1 AND rep_id=$2 AND status IN ('approved','pending')
         AND earned_date BETWEEN $3 AND $4`,
      [cid, rep_id, period_from, period_to]
    );
    const totalCommission = parseFloat(totals.rows[0].total);
    const deductionsResult = await pool.query(
      `SELECT COALESCE(SUM(commission_amount), 0) AS total_deductions
       FROM commission_entries
       WHERE company_id=$1 AND rep_id=$2 AND status='clawback'
         AND earned_date BETWEEN $3 AND $4`,
      [cid, rep_id, period_from, period_to]
    );
    const totalDeductions = parseFloat(deductionsResult.rows[0].total_deductions);
    const netPayout = Math.max(0, totalCommission - totalDeductions);
    const result = await pool.query(
      `INSERT INTO commission_payouts
         (company_id, rep_id, rep_name, period_from, period_to, total_commission, deductions, net_payout)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [cid, rep_id, name, period_from, period_to, totalCommission, totalDeductions, netPayout]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── PUT /payouts/:id ──────────────────────────────────────────────────────────
router.put('/payouts/:id', canAdminister, async (req, res) => {
  try {
    const cid = companyOf(req);
    const { id } = req.params;
    const { status, payment_date, remarks } = req.body;
    const result = await pool.query(
      `UPDATE commission_payouts
       SET status=COALESCE($1,status),
           payment_date=COALESCE($2,payment_date),
           remarks=COALESCE($3,remarks)
       WHERE id=$4 AND company_id=$5 RETURNING *`,
      [status, payment_date, remarks, id, cid]
    );
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /payouts/:id/approve ─────────────────────────────────────────────────
router.post('/payouts/:id/approve', canAdminister, async (req, res) => {
  try {
    const cid = companyOf(req);
    const userId = req.user?.userId ?? req.user?.id;
    const result = await pool.query(
      `UPDATE commission_payouts SET status='approved'
       WHERE id=$1 AND company_id=$2 RETURNING *`,
      [req.params.id, cid]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Payout not found' });
    logAudit({ userId, module: 'Sales', recordId: parseInt(req.params.id), recordType: 'commission_payout', action: 'approve', newData: { status: 'approved' }, req });
    import('../../../services/WorkflowNotificationService.js').then(({ notifyWorkflowEvent }) => {
      notifyWorkflowEvent('approved', { module: 'Commission', recordId: parseInt(req.params.id), submitterId: userId, recipientIds: result.rows[0].rep_id ? [result.rows[0].rep_id] : [] }).catch(() => {});
    }).catch(() => {});
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /statements/:repId ────────────────────────────────────────────────────
router.get('/statements/:repId', canReadStatement, async (req, res) => {
  try {
    const cid = companyOf(req);
    const { repId } = req.params;
    const [planR, ytdR, entriesR] = await Promise.allSettled([
      pool.query(
        `SELECT * FROM commission_plans
         WHERE company_id=$1 AND rep_id=$2 AND is_active=true
         ORDER BY created_at DESC LIMIT 1`,
        [cid, repId]
      ),
      pool.query(
        `SELECT COALESCE(SUM(commission_amount),0) AS ytd
         FROM commission_entries
         WHERE company_id=$1 AND rep_id=$2
           AND EXTRACT(YEAR FROM earned_date)=EXTRACT(YEAR FROM CURRENT_DATE)
           AND status!='clawback'`,
        [cid, repId]
      ),
      pool.query(
        `SELECT * FROM commission_entries
         WHERE company_id=$1 AND rep_id=$2
         ORDER BY earned_date DESC`,
        [cid, repId]
      ),
    ]);

    if (planR.status !== 'fulfilled' || planR.value.rows.length === 0) {
      return res.status(404).json({ error: 'No active commission plan found for this rep.' });
    }
    const plan = planR.value.rows[0];
    const ytdTotal = ytdR.status === 'fulfilled' ? parseFloat(ytdR.value.rows[0].ytd) : 0;
    const entries = entriesR.status === 'fulfilled' ? entriesR.value.rows : [];
    const clawbacks = entries.filter(e => e.status === 'clawback');
    const pendingAmount = entries
      .filter(e => e.status === 'pending')
      .reduce((s, e) => s + parseFloat(e.commission_amount), 0);

    const year = new Date().getFullYear();
    const monthlyEarnings = Array.from({ length: 12 }, (_, i) => {
      const month = new Date(year, i, 1).toLocaleString('default', { month: 'short' });
      const amount = entries
        .filter(e => new Date(e.earned_date).getMonth() === i && e.status !== 'clawback')
        .reduce((s, e) => s + parseFloat(e.commission_amount), 0);
      return { month, amount };
    });

    res.json({
      rep_name: plan.rep_name,
      plan,
      ytd_total: ytdTotal,
      pending_amount: pendingAmount,
      monthly_earnings: monthlyEarnings,
      entries,
      clawbacks,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /leaderboard ──────────────────────────────────────────────────────────
router.get('/leaderboard', canAdminister, async (req, res) => {
  try {
    const cid = companyOf(req);

    // Was hardcoded to the CALENDAR year, which disagreed with /stats (and the
    // rest of the app) using the Indian FY, and gave the page nothing to filter
    // by. `fy_year` is the FY START year, e.g. 2026 => 1 Apr 2026 - 31 Mar 2027.
    const now = new Date();
    const currentFy = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
    const parsed = parseInt(req.query.fy_year, 10);
    const fyYear = Number.isInteger(parsed) && parsed >= 2000 && parsed <= 2100 ? parsed : currentFy;
    const fyFrom = `${fyYear}-04-01`;
    const fyTo   = `${fyYear + 1}-03-31`;

    const result = await pool.query(
      // Upper bound is written as < (to + 1 day) so the last day is included
      // whether earned_date is a DATE or a TIMESTAMP in the live schema.
      `SELECT rep_id, rep_name,
         SUM(sale_amount)       AS achieved_amount,
         SUM(commission_amount) AS commission_earned,
         COUNT(*)               AS deal_count
       FROM commission_entries
       WHERE company_id=$1 AND status != 'clawback'
         AND earned_date >= $2::date
         AND earned_date <  ($3::date + INTERVAL '1 day')
       GROUP BY rep_id, rep_name
       ORDER BY commission_earned DESC
       LIMIT 10`,
      [cid, fyFrom, fyTo]
    );
    res.json(result.rows.map((r, i) => ({
      rank:              i + 1,
      rep_name:          r.rep_name,
      rep_id:            r.rep_id,
      achieved_amount:   parseFloat(r.achieved_amount),
      commission_earned: parseFloat(r.commission_earned),
      deal_count:        parseInt(r.deal_count),
      fy_year:           fyYear,
      period_label:      `FY ${fyYear}-${String(fyYear + 1).slice(2)}`,
    })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
