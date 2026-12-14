#!/usr/bin/env node
/**
 * Quality FIX-ALL clean-up (12 Dec 26).
 *
 *   node scripts/quality_fix_all_2026-12-12.mjs           dry run (prints, changes nothing)
 *   node scripts/quality_fix_all_2026-12-12.mjs --apply   backs up, then deletes + adds in one transaction
 *
 * 1. Deletes junk generator rows (SEED / ZZTEST / __TEST__) from the Quality
 *    tables. Every deleted row is written first to
 *    backups/quality_fix_all_2026-12-12.json.
 * 2. Moves the one "(Sample)" row of the old quality_inspections store into
 *    inspection_reports (the one inspection record) as an incoming inspection.
 * 3. Adds "(Sample)" rows so every Quality page shows how it is used: one
 *    inspection per stage with quantities, a CAPA on the sample NCR, a
 *    calibrated instrument with its record, a FAT run with a reading and a
 *    punch point, a supplier audit with a finding, an inspection plan and a
 *    supplier pre-dispatch checklist. Re-running adds nothing twice.
 */
import fs from 'fs';
import path from 'path';
import pg from 'pg';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(process.cwd(), '.env'), quiet: true });
const APPLY = process.argv.includes('--apply');
const COMPANY = 1;
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, host: process.env.DB_HOST, port: process.env.DB_PORT,
  user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME });

const JUNK = [
  // [table, WHERE …]   order matters: children first
  ['punch_points', `test_run_id IN (SELECT id FROM test_runs WHERE title LIKE 'SEED %')`],
  ['test_run_measurements', `test_run_id IN (SELECT id FROM test_runs WHERE title LIKE 'SEED %')`],
  ['test_runs', `title LIKE 'SEED %'`],
  ['inspection_reports', `inspector_name LIKE 'SEED %' OR overall_result LIKE 'SEED %'`],
  ['quality_tests', `test_name LIKE 'SEED %'`],
  ['inspection_checklists', `(name LIKE 'SEED %' OR name LIKE 'ZZTEST%') AND id NOT IN (SELECT checklist_id FROM inspection_reports WHERE checklist_id IS NOT NULL AND inspector_name NOT LIKE 'SEED %')`],
  ['calibration_records', `equipment_id IN (SELECT id FROM calibration_equipment WHERE equipment_id LIKE 'SEED %' OR equipment_id = '__TEST_EQ__')`],
  ['calibration_equipment', `equipment_id LIKE 'SEED %' OR equipment_id = '__TEST_EQ__'`],
];

async function main() {
  const c = await pool.connect();
  const backup = { taken_at: new Date().toISOString(), deleted: {}, moved: {} };
  try {
    await c.query('BEGIN');
    // ── 1. junk ─────────────────────────────────────────────────────────────
    for (const [t, where] of JUNK) {
      const { rows } = await c.query(`SELECT * FROM ${t} WHERE ${where}`);
      backup.deleted[t] = rows;
      console.log(`${APPLY ? 'delete' : 'would delete'} ${rows.length} from ${t}${rows.length ? ': ids ' + rows.map(r => r.id).join(', ') : ''}`);
      if (rows.length) await c.query(`DELETE FROM ${t} WHERE id = ANY($1)`, [rows.map(r => r.id)]);
    }

    const one = async (sql, p = []) => (await c.query(sql, p)).rows[0];
    const has = async (sql, p = []) => !!(await one(sql, p));
    const item = async (code) => (await one(`SELECT id, item_name FROM inventory_items WHERE item_code = $1 OR item_name = $1 ORDER BY (company_id = $2) DESC NULLS LAST LIMIT 1`, [code, COMPANY]));
    const added = [];

    // ── 2. supplier pre-dispatch checklist ──────────────────────────────────
    let supCl = await one(`SELECT id FROM inspection_checklists WHERE name = '(Sample) Supplier pre-dispatch check'`);
    if (!supCl) {
      supCl = await one(`INSERT INTO inspection_checklists (company_id, name, type, description, items, active)
        VALUES ($1, '(Sample) Supplier pre-dispatch check', 'SUPPLIER', 'Checked at the supplier''s works before the lot is shipped.', $2, true) RETURNING id`,
        [COMPANY, JSON.stringify([
          { step: 1, criteria: 'Material test certificate matches the PO grade', measurement_type: 'pass_fail' },
          { step: 2, criteria: 'Dimensions on sample (enclosure width)', measurement_type: 'numeric', min: 798, max: 802, unit: 'mm' },
          { step: 3, criteria: 'Powder-coat finish, no runs or bare patches', measurement_type: 'pass_fail' },
          { step: 4, criteria: 'Packing and labelling as per PO', measurement_type: 'pass_fail' },
        ])]);
      added.push('checklist ' + supCl.id);
    }

    // ── 3. one inspection per stage ─────────────────────────────────────────
    const aql = await one(`SELECT id FROM quality_sampling_plans WHERE name LIKE 'AQL 2.5%' AND company_id IS NULL`);
    const full = await one(`SELECT id FROM quality_sampling_plans WHERE name LIKE '100 %%' AND company_id IS NULL`);
    const insert = async (r) => {
      if (await has(`SELECT 1 FROM inspection_reports WHERE company_id = $1 AND stage = $2 AND remarks LIKE '(Sample)%' AND deleted_at IS NULL`, [COMPANY, r.stage])) return null;
      const row = await one(`INSERT INTO inspection_reports
          (company_id, stage, checklist_id, vendor_id, po_id, grn_id, item_id, production_order_id, lot_qty, sample_qty, accepted_qty, rejected_qty,
           defect_type, sampling_plan_id, accept_number, reject_number, inspector_name, remarks, status, overall_result, results,
           reference_type, reference_id, inspected_at, completed_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'completed',$19,'{}',$20,$21,$22,$22) RETURNING id`,
        [COMPANY, r.stage, r.checklist_id || null, r.vendor_id || null, r.po_id || null, r.grn_id || null, r.item_id || null, r.production_order_id || null,
         r.lot, r.sample, r.accepted, r.rejected, r.defect || null, r.plan || null, r.acc ?? null, r.rej ?? null, r.inspector, r.remarks, r.result,
         r.production_order_id ? 'production_order' : (r.grn_id ? 'grn' : null), r.production_order_id || r.grn_id || null, r.at]);
      await c.query(`UPDATE inspection_reports SET inspection_no = $1 || '-' || to_char($2::date, 'YYYY') || '-' || LPAD(id::text, 5, '0') WHERE id = $3`, [r.stage, r.at, row.id]);
      added.push(`${r.stage} inspection ${row.id}`);
      return row;
    };
    const enc = await item('ENC-800');
    await insert({ stage: 'SUPPLIER', vendor_id: 4504, item_id: enc?.id, checklist_id: supCl.id, lot: 20, sample: 5, accepted: 20, rejected: 0,
      plan: aql?.id, acc: 0, rej: 1, inspector: 'Quality Engineer', result: 'pass', at: '2026-11-20',
      remarks: '(Sample) Pre-dispatch check of 20 enclosures at Rittal works — 5 sampled, all within size and finish.' });
    // the old quality_inspections store's sample, now in the one record
    const qi = await one(`SELECT * FROM quality_inspections WHERE notes LIKE '(Sample)%' AND company_id = $1`, [COMPANY]).catch(() => null);
    const grn6 = await one(`SELECT g.id, g.po_id, po.supplier_id, gi.item_id, gi.quantity_received FROM goods_receipt_notes g
                              JOIN purchase_orders po ON po.id = g.po_id LEFT JOIN grn_items gi ON gi.grn_id = g.id WHERE g.id = $1 LIMIT 1`, [qi?.grn_id || 6]);
    if (grn6) {
      await insert({ stage: 'IQC', grn_id: grn6.id, po_id: grn6.po_id, vendor_id: grn6.supplier_id, item_id: grn6.item_id, checklist_id: 1,
        lot: Number(grn6.quantity_received) || 5, sample: Number(grn6.quantity_received) || 5, accepted: Number(grn6.quantity_received) || 5, rejected: 0,
        plan: full?.id, acc: 0, rej: 1, inspector: 'Stores QC', result: 'pass', at: (qi?.inspection_date || new Date('2026-11-26')).toISOString().slice(0, 10),
        remarks: '(Sample) Visual and fit check on 5 chairs — all accepted into stock.' });
    }
    if (qi) {
      backup.moved.quality_inspections = [qi];
      await c.query(`DELETE FROM quality_inspections WHERE id = $1`, [qi.id]);
      added.push(`moved quality_inspections ${qi.id} → inspection_reports`);
    }
    await insert({ stage: 'IPQC', production_order_id: 11151, checklist_id: 2, lot: 10, sample: 10, accepted: 9, rejected: 1, defect: 'Workmanship',
      plan: full?.id, acc: 0, rej: 1, inspector: 'Line Inspector', result: 'conditional', at: '2026-11-28',
      remarks: '(Sample) Relay module solder check — 1 of 10 had a dry joint, sent for rework; lot released with the reworked unit.' });
    await insert({ stage: 'FQC', production_order_id: 11153, checklist_id: 3, lot: 5, sample: 5, accepted: 5, rejected: 0,
      plan: full?.id, acc: 0, rej: 1, inspector: 'Final QC', result: 'pass', at: '2026-12-02',
      remarks: '(Sample) Final check of 5 control panels before FAT — power-on, labels and wiring all OK.' });

    // ── 4. CAPA on the sample NCR ───────────────────────────────────────────
    const ncr = await one(`SELECT id, vendor_id FROM ncr_reports WHERE title LIKE '(Sample)%' AND company_id = $1 ORDER BY id LIMIT 1`, [COMPANY]);
    if (ncr && !(await has(`SELECT 1 FROM capa_actions WHERE ncr_id = $1 AND description LIKE '(Sample)%'`, [ncr.id]))) {
      const capa = await one(`INSERT INTO capa_actions (ncr_id, company_id, vendor_id, action_type, description, root_cause, action_plan, due_date, status)
        VALUES ($1,$2,$3,'corrective','(Sample) Supplier to add corner protectors and drop-test the carton',
                'Single-wall carton with no corner protection', 'Dell to change packing spec; we inspect the next 3 lots 100 %', CURRENT_DATE + 14, 'open') RETURNING id`,
        [ncr.id, COMPANY, ncr.vendor_id]);
      await c.query(`UPDATE capa_actions SET capa_number = 'CAPA-' || to_char(NOW(), 'YYYY') || '-' || LPAD(id::text, 4, '0') WHERE id = $1`, [capa.id]);
      added.push('capa ' + capa.id);
    }

    // ── 5. calibrated instrument + record ───────────────────────────────────
    if (!(await has(`SELECT 1 FROM calibration_equipment WHERE equipment_id = 'CAL-SAMPLE-01' AND company_id = $1`, [COMPANY]))) {
      const eq = await one(`INSERT INTO calibration_equipment (company_id, equipment_id, name, category, make, model, serial_number, location, department,
          range_min, range_max, unit, accuracy_class, calibration_frequency_days, last_calibration_date, next_calibration_date, calibration_status, status, certificate_number)
        VALUES ($1,'CAL-SAMPLE-01','(Sample) Digital vernier caliper 0–150 mm','Dimensional','Mitutoyo','500-196','SAMPLE-150-01','QC Lab','Quality',
          0,150,'mm','±0.02 mm',365,'2026-06-15','2027-06-15','calibrated','active','(Sample) NABL-CC-1234') RETURNING id`, [COMPANY]);
      await c.query(`INSERT INTO calibration_records (company_id, equipment_id, calibration_date, next_due_date, performed_by, calibrating_lab,
          certificate_number, standard_used, traceability, result, as_found_condition, as_left_condition, remarks)
        VALUES ($1,$2,'2026-06-15','2027-06-15','External lab','(Sample) NABL accredited lab','(Sample) NABL-CC-1234','Gauge block set, grade 1',
          'NPL India','pass','Within ±0.02 mm','Within ±0.02 mm','(Sample) Annual calibration')`, [COMPANY, eq.id]);
      added.push('instrument ' + eq.id);
    }

    // ── 6. FAT run with a reading and a punch point ─────────────────────────
    if (!(await has(`SELECT 1 FROM test_runs WHERE title LIKE '(Sample)%' AND test_stage = 'FAT' AND company_id = $1 AND deleted_at IS NULL`, [COMPANY]))) {
      const po = await one(`SELECT id, product_id, product_name, serial_number, project_id FROM production_orders WHERE id = 11153`);
      const run = await one(`INSERT INTO test_runs (company_id, test_stage, test_type, title, status, overall_result, production_order_id, product_id, product_name,
          serial_number, customer_witness, customer_witness_date, notes, completed_at)
        VALUES ($1,'FAT','Acceptance','(Sample) FAT — Control Panel 400A','passed','pass',$2,$3,$4,$5,'Customer QA engineer','2026-12-04',
          '(Sample) Witnessed FAT; one cosmetic punch point to close before dispatch.', '2026-12-04') RETURNING id`,
        [COMPANY, po?.id || null, po?.product_id || null, po?.product_name || 'Control Panel 400A', po?.serial_number || null]);
      await c.query(`INSERT INTO test_run_measurements (test_run_id, parameter_name, unit, measured_value, target_value, result, measurement_ts, notes)
        VALUES ($1,'Insulation resistance (500 V DC)','MΩ',520,500,'pass',NOW(),'(Sample) Minimum 500 MΩ')`, [run.id]);
      await c.query(`INSERT INTO punch_points (test_run_id, company_id, description, raised_by, severity, status, due_date)
        VALUES ($1,$2,'(Sample) Door label misaligned by 3 mm — re-fix before dispatch','Customer QA engineer','minor','open', CURRENT_DATE + 3)`, [run.id, COMPANY]);
      added.push('FAT run ' + run.id);
    }

    // ── 7. supplier audit + finding ─────────────────────────────────────────
    if (!(await has(`SELECT 1 FROM quality_audits WHERE title LIKE '(Sample)%' AND company_id = $1`, [COMPANY]))) {
      const a = await one(`INSERT INTO quality_audits (company_id, audit_type, title, vendor_id, standard_ref, scope, auditors, planned_date, actual_date, status, result, score, summary)
        VALUES ($1,'supplier','(Sample) Annual process audit — Bharat Copper & Alloys',4501,'ISO 9001:2015','Busbar cutting, punching and plating lines',
          'Quality Engineer','2026-11-18','2026-11-18','completed','conditional',78,'(Sample) Good process control; crimp-tool calibration records missing.') RETURNING id`, [COMPANY]);
      await c.query(`UPDATE quality_audits SET audit_no = 'QA-' || to_char(NOW(), 'YYYY') || '-' || LPAD(id::text, 4, '0') WHERE id = $1`, [a.id]);
      await c.query(`INSERT INTO quality_audit_findings (audit_id, company_id, finding_type, clause, description, due_date, status)
        VALUES ($1,$2,'minor_nc','7.1.5','(Sample) Calibration records for the crimping tool were not available.', CURRENT_DATE + 30, 'open')`, [a.id, COMPANY]);
      added.push('audit ' + a.id);
    }

    // ── 8. inspection plan ──────────────────────────────────────────────────
    if (!(await has(`SELECT 1 FROM quality_inspection_plans WHERE notes LIKE '(Sample)%' AND company_id = $1`, [COMPANY]))) {
      const cu = await item('CU-BUS-100');
      const p = await one(`INSERT INTO quality_inspection_plans (company_id, stage, item_id, vendor_id, checklist_id, sampling_plan_id, mandatory, notes, active)
        VALUES ($1,'IQC',$2,4501,1,$3,true,'(Sample) Every copper busbar lot from Bharat Copper gets an incoming check at AQL 2.5.',true) RETURNING id`,
        [COMPANY, cu?.id || null, aql?.id || null]);
      added.push('inspection plan ' + p.id);
    }

    console.log(added.length ? `${APPLY ? 'added' : 'would add'}: ${added.join('; ')}` : 'samples already present');
    if (APPLY) {
      const dir = path.resolve(process.cwd(), 'backups');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'quality_fix_all_2026-12-12.json');
      fs.writeFileSync(file, JSON.stringify(backup, null, 1));
      await c.query('COMMIT');
      console.log('committed; backup →', file);
    } else {
      await c.query('ROLLBACK');
      console.log('dry run — rolled back. Re-run with --apply.');
    }
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    console.error('FAILED, nothing changed:', e.message);
    process.exitCode = 1;
  } finally {
    c.release();
    await pool.end();
  }
}
main();
