/**
 * operations_fix_all_2026-12-15.mjs — Operations module data fix (owner-approved 15 Dec 26).
 *
 *   node scripts/operations_fix_all_2026-12-15.mjs            dry run (prints the plan)
 *   node scripts/operations_fix_all_2026-12-15.mjs --apply    backs up, then applies
 *
 * 1. Junk lifecycles: the 17 lifecycle_instances that existed before this fix
 *    were SEED rows (LI-…-SEED…) or test rows tied to deleted test projects or
 *    to nothing — none to a live sales order. Removed (stage history cascades;
 *    links from AMC / warranty / commissioning are set NULL by their FKs).
 * 2. Real orders get their lifecycle: the confirmed orders WITH line items go
 *    through the normal set-up (project + lifecycle + production order, the
 *    same path a confirmation takes) via POST /lifecycle/instances/from-sales-order.
 *    A delivered order gets project + lifecycle only (no production order — it
 *    was already made), at the Installation stage, in one transaction.
 *    Orders with no line items (empty test orders kept by the owner) are left alone.
 * 3. Commissioning: the 5 SEED commissioning workflows — 2 become labelled
 *    samples on the two sample projects (one of them is the AMC sample's job);
 *    the other 3 are removed when nothing references them.
 * 4. AMC sample: links made consistent (customer, commissioning job, machine serial).
 * 5. Warranty: one sample claim on the sample warranty.
 *
 * Backup: backend/backups/operations_fix_all_2026-12-15.json
 */
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import pg from 'pg';
import { execFileSync } from 'child_process';

const APPLY = process.argv.includes('--apply');
const API = process.env.OPS_FIX_API || 'http://localhost:5055/api/v1';
const COMPANY = 1;
const pool = new pg.Pool({
  host: process.env.DB_HOST, port: process.env.DB_PORT, database: process.env.DB_NAME,
  user: process.env.DB_USER, password: process.env.DB_PASSWORD,
});
const q = async (sql, p = []) => (await pool.query(sql, p)).rows;
const log = (...a) => console.log(...a);

function mintToken() {
  const out = execFileSync(process.execPath, ['scripts/e2e-mint-token.mjs'], { encoding: 'utf8' });
  const m = out.split('---E2E_AUTH_BEGIN---')[1]?.split('---E2E_AUTH_END---')[0];
  return JSON.parse(m.trim()).token;
}

async function main() {
  // ── Plan ───────────────────────────────────────────────────────────────────
  const junkLc = await q(`
    SELECT li.id, li.lifecycle_number, li.project_id, li.sales_order_id
      FROM lifecycle_instances li
      LEFT JOIN projects p ON p.id = li.project_id
      LEFT JOIN sales_orders so ON so.id = li.sales_order_id AND so.deleted_at IS NULL
     WHERE li.company_id = $1
       AND so.id IS NULL
       AND (li.project_id IS NULL OR p.deleted_at IS NOT NULL)
       AND li.created_at < '2026-12-15'`, [COMPANY]);

  const orders = await q(`
    SELECT so.id, so.order_number, so.order_status,
           (SELECT COUNT(*)::int FROM sales_order_items i WHERE i.order_id = so.id) AS items,
           (SELECT id FROM lifecycle_instances li WHERE li.sales_order_id = so.id AND li.status IN ('active','on_hold') LIMIT 1) AS open_lc
      FROM sales_orders so
     WHERE so.deleted_at IS NULL AND so.company_id = $1
       AND LOWER(so.order_status) IN ('confirmed','dispatched','delivered')
     ORDER BY so.id`, [COMPANY]);
  const toConfirm  = orders.filter(o => o.items > 0 && !o.open_lc && o.order_status === 'confirmed');
  const toDeliver  = orders.filter(o => o.items > 0 && !o.open_lc && o.order_status === 'delivered');
  const toDispatch = orders.filter(o => o.items > 0 && !o.open_lc && o.order_status === 'dispatched');
  const skipped    = orders.filter(o => o.items === 0);

  const cws = await q(`SELECT * FROM commissioning_workflows WHERE company_id = $1 AND workflow_number LIKE '%SEED%' ORDER BY id`, [COMPANY]);
  const samples = await q(`SELECT id, project_code, project_name, account_id, customer_name FROM projects
                            WHERE project_code IN ('PRJ-SAMPLE-01','PRJ-SAMPLE-02') AND deleted_at IS NULL ORDER BY project_code`);
  const amc = (await q(`SELECT * FROM amc_contracts WHERE contract_number = 'AMC-000001' AND company_id = $1`, [COMPANY]))[0];
  const wr = (await q(`SELECT * FROM warranty_registrations WHERE warranty_number = 'WR-SAMPLE-01'`))[0];
  const engineer = (await q(`
    SELECT id, TRIM(COALESCE(first_name,'') || ' ' || COALESCE(last_name,'')) AS name FROM employees
     WHERE company_id = $1 AND deleted_at IS NULL AND LOWER(status) IN ('active','probation')
     ORDER BY (department = 'Service') DESC, id LIMIT 1`, [COMPANY]))[0];

  log(`Junk lifecycles to remove: ${junkLc.length} (${junkLc.map(r => r.lifecycle_number).join(', ')})`);
  log(`Orders → full set-up: ${toConfirm.map(o => o.order_number).join(', ') || 'none'}`);
  log(`Orders → lifecycle at installation (delivered): ${toDeliver.map(o => o.order_number).join(', ') || 'none'}`);
  log(`Orders → lifecycle at dispatch (dispatched): ${toDispatch.map(o => o.order_number).join(', ') || 'none'}`);
  log(`Orders left alone (no line items): ${skipped.map(o => o.order_number).join(', ') || 'none'}`);
  log(`SEED commissioning workflows: ${cws.map(c => c.id).join(', ')}; samples on ${samples.map(s => s.project_code).join(', ')}; engineer ${engineer?.name}`);
  if (!APPLY) { log('\nDry run — nothing changed. Re-run with --apply.'); return; }

  // ── Backup ─────────────────────────────────────────────────────────────────
  const backup = {
    taken_at: new Date().toISOString(),
    lifecycle_instances: await q(`SELECT * FROM lifecycle_instances WHERE id = ANY($1::int[])`, [junkLc.map(r => r.id)]),
    lifecycle_stage_history: await q(`SELECT * FROM lifecycle_stage_history WHERE lifecycle_instance_id = ANY($1::int[])`, [junkLc.map(r => r.id)]),
    links_to_junk_lifecycles: {
      amc_contracts: await q(`SELECT id, lifecycle_instance_id FROM amc_contracts WHERE lifecycle_instance_id = ANY($1::int[])`, [junkLc.map(r => r.id)]),
      warranty_registrations: await q(`SELECT id, lifecycle_instance_id FROM warranty_registrations WHERE lifecycle_instance_id = ANY($1::int[])`, [junkLc.map(r => r.id)]),
    },
    commissioning_workflows: cws,
    commissioning_checklist_items: await q(`SELECT * FROM commissioning_checklist_items WHERE workflow_id = ANY($1::int[])`, [cws.map(c => c.id)]),
    commissioning_readings: await q(`SELECT * FROM commissioning_readings WHERE workflow_id = ANY($1::int[])`, [cws.map(c => c.id)]),
    commissioning_photos: await q(`SELECT * FROM commissioning_photos WHERE workflow_id = ANY($1::int[])`, [cws.map(c => c.id)]),
    amc_contract: amc, warranty: wr,
    sales_orders: await q(`SELECT * FROM sales_orders WHERE id = ANY($1::int[])`, [[...toConfirm, ...toDeliver, ...toDispatch].map(o => o.id)]),
  };
  const dir = path.resolve('backups');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'operations_fix_all_2026-12-15.json');
  fs.writeFileSync(file, JSON.stringify(backup, null, 2));
  log(`Backup written: ${file}`);

  // ── 1. Junk lifecycles ─────────────────────────────────────────────────────
  if (junkLc.length) {
    const r = await pool.query(`DELETE FROM lifecycle_instances WHERE id = ANY($1::int[]) RETURNING id`, [junkLc.map(x => x.id)]);
    log(`Removed ${r.rowCount} junk lifecycles`);
  }

  // ── 2a. Confirmed orders: the normal set-up, through the API ───────────────
  const token = toConfirm.length ? mintToken() : null;
  for (const o of toConfirm) {
    const res = await fetch(`${API}/lifecycle/instances/from-sales-order/${o.id}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}',
    });
    const body = await res.json().catch(() => ({}));
    log(`${o.order_number}: ${res.status} lifecycle ${body.lifecycle?.lifecycle_number || body.lifecycle?.id || '-'}, production order ${body.production_order?.production_order_no || body.production_order?.id || '-'}${body.error ? ' — ' + body.error : ''}`);
  }

  // ── 2b. Delivered / dispatched orders: project + lifecycle, no production order
  const { ensureProject } = await import('../src/modules/projects/services/projectCreation.service.js');
  for (const [o, stage] of [...toDeliver.map(o => [o, 'installation']), ...toDispatch.map(o => [o, 'dispatch'])]) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [so] } = await client.query(`SELECT order_status FROM sales_orders WHERE id = $1 FOR UPDATE`, [o.id]);
      // Set-up needs a confirmed order; inside this one transaction the order
      // reads as confirmed for the set-up and is put back before COMMIT.
      await client.query(`UPDATE sales_orders SET order_status = 'confirmed' WHERE id = $1`, [o.id]);
      const setup = await ensureProject(client, {
        salesOrderId: o.id, scopeCompanyId: COMPANY,
        actor: { userId: null, name: 'Operations fix-all 15 Dec 26' },
        lifecycleNotes: `Backfilled 15 Dec 26: order already ${so.order_status}`,
      });
      await client.query(`UPDATE sales_orders SET order_status = $2 WHERE id = $1`, [o.id, so.order_status]);
      const li = setup.lifecycle;
      await client.query(
        `UPDATE lifecycle_instances SET current_stage = $2, stage_started_at = NOW(), updated_at = NOW() WHERE id = $1`, [li.id, stage]);
      await client.query(
        `INSERT INTO lifecycle_stage_history (lifecycle_instance_id, from_stage, to_stage, action, remarks, actor_name, created_at)
         VALUES ($1, $2, $3, 'advance', $4, 'Operations fix-all', NOW())`,
        [li.id, li.current_stage, stage, `Backfilled: the order was already ${so.order_status} when its lifecycle was created`]
      ).catch(async () => {
        // older history shape
        await client.query(`INSERT INTO lifecycle_stage_history (lifecycle_instance_id, from_stage, to_stage, remarks)
                            VALUES ($1, $2, $3, $4)`, [li.id, li.current_stage, stage, `Backfilled: order already ${so.order_status}`]);
      });
      await client.query('COMMIT');
      log(`${o.order_number}: project ${setup.project.project_code || setup.project.id}, lifecycle ${li.lifecycle_number} at ${stage}`);
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      log(`${o.order_number}: FAILED — ${e.message}`);
    } finally { client.release(); }
  }

  // ── 3. Commissioning samples ───────────────────────────────────────────────
  const [alpha, beta] = samples; // PRJ-SAMPLE-01, PRJ-SAMPLE-02
  const keepFor = new Map();
  const amcCw = cws.find(c => c.id === amc?.commissioning_workflow_id);
  if (amcCw && beta) keepFor.set(amcCw.id, beta);
  const other = cws.find(c => !keepFor.has(c.id));
  if (other && alpha) keepFor.set(other.id, alpha);
  for (const [id, p] of keepFor) {
    const cw = cws.find(c => c.id === id);
    await pool.query(
      `UPDATE commissioning_workflows
          SET workflow_number = $2, project_id = $3, account_id = $4, customer_name = $5,
              site_name = $6, site_address = $7, engineer_id = $8, engineer_name = $9,
              notes = $10, status = 'pending', checkin_time = NULL, checkin_lat = NULL, checkin_lng = NULL,
              checkin_address = NULL, checkout_time = NULL, updated_at = NOW()
        WHERE id = $1`,
      [id, `CW-SAMPLE-0${p === alpha ? 1 : 2}`, p.id, p.account_id, p.customer_name,
       `${p.customer_name} plant (Sample)`, `${p.customer_name} — sample site address`,
       engineer?.id ?? null, engineer?.name ?? null,
       `(Sample) Commissioning job for ${p.project_name}.`]);
    await pool.query(`UPDATE commissioning_checklist_items SET is_completed = false, completed_by = NULL, completed_at = NULL WHERE workflow_id = $1`, [id]).catch(() => {});
    log(`Commissioning ${cw.workflow_number} → CW-SAMPLE-0${p === alpha ? 1 : 2} on ${p.project_code}`);
  }
  for (const c of cws.filter(c => !keepFor.has(c.id))) {
    const refs = await q(`
      SELECT (SELECT COUNT(*) FROM warranty_registrations WHERE commissioning_workflow_id = $1)
           + (SELECT COUNT(*) FROM amc_contracts WHERE commissioning_workflow_id = $1)
           + (SELECT COUNT(*) FROM installation_requests WHERE commissioning_workflow_id = $1)
           + (SELECT COUNT(*) FROM voc_responses WHERE commissioning_id = $1)
           + (SELECT COUNT(*) FROM rd_improvement_inputs WHERE commissioning_id = $1) AS n`, [c.id]);
    if (Number(refs[0].n) > 0) { log(`Commissioning ${c.workflow_number}: referenced, kept`); continue; }
    await pool.query(`DELETE FROM commissioning_checklist_items WHERE workflow_id = $1`, [c.id]);
    await pool.query(`DELETE FROM commissioning_readings WHERE workflow_id = $1`, [c.id]);
    await pool.query(`DELETE FROM commissioning_photos WHERE workflow_id = $1`, [c.id]);
    await pool.query(`DELETE FROM commissioning_workflows WHERE id = $1`, [c.id]);
    log(`Commissioning ${c.workflow_number}: removed (SEED)`);
  }

  // ── 4. AMC sample: consistent links ────────────────────────────────────────
  if (amc && beta) {
    const eq = amc.equipment_id ? (await q(`SELECT serial_number FROM customer_equipment WHERE id = $1`, [amc.equipment_id]))[0] : null;
    await pool.query(
      `UPDATE amc_contracts SET account_id = $2, project_id = $3, serial_number = COALESCE($4, serial_number),
              coverage_notes = $5, updated_at = NOW() WHERE id = $1`,
      [amc.id, beta.account_id, beta.id, eq?.serial_number ?? null,
       `(Sample) AMC for ${beta.customer_name} — 4 preventive visits a year, 24 h response.`]);
    log(`AMC ${amc.contract_number}: links made consistent (${beta.customer_name}, ${beta.project_code})`);
  }

  // ── 5. Sample warranty claim ───────────────────────────────────────────────
  if (wr) {
    const has = await q(`SELECT 1 FROM warranty_claims WHERE warranty_registration_id = $1`, [wr.id]);
    if (!has.length) {
      const { nextWarrantyClaimNumber } = await import('../src/shared/docNumber.js');
      const num = await nextWarrantyClaimNumber();
      await pool.query(
        `INSERT INTO warranty_claims (claim_number, warranty_registration_id, serial_number, issue_description,
                                      failure_mode, parts_replaced, labour_hours, claim_value, status, company_id)
         VALUES ($1,$2,$3,$4,$5,'[]',$6,$7,'Open',$8)`,
        [num, wr.id, wr.serial_number, '(Sample) Conveyor drive motor overheats after 2 hours of running',
         'Drive motor bearing', 3, 15000, wr.company_id]);
      log(`Sample warranty claim ${num} on ${wr.warranty_number}`);
    }
  }
}

main().then(() => pool.end()).catch(async (e) => { console.error(e); await pool.end(); process.exit(1); });
