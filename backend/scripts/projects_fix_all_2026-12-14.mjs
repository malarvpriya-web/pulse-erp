/**
 * Projects FIX-ALL data step (14 Dec 26) — idempotent.
 *
 *   node scripts/projects_fix_all_2026-12-14.mjs          # dry run: prints what it would do
 *   node scripts/projects_fix_all_2026-12-14.mjs --apply  # backs up, then applies
 *
 * Owner-approved 14 Dec 26:
 *  1. Soft-delete the test projects (Test1, test2, SEED Projects 11, the two
 *     ZZTEST order projects, "SST Install Coimbatore 48894"). Reversible:
 *     deleted_at is cleared from the backup.
 *  2. Wipe SEED junk in project tables (issues, risks, milestones, documents,
 *     warranty registrations, revenue/cost summaries of the deleted projects).
 *     The one AMC (Sample) contract that hung off test project 1 moves to the
 *     "AMC Service Visits (Sample)" project.
 *  3. Give the two Sample projects a customer (from the customer list), a
 *     contract value, and 1–2 "(Sample)" rows on every Project Detail tab
 *     (milestones, risks, issues, a document, a warranty).
 *  4. Recalculate every live project's stored cost figure (new definition).
 *
 * Backup: backups/projects_fix_all_2026-12-14.json (written before any change).
 */
import fs from 'fs';
import path from 'path';
import pool from '../src/config/db.js';
import { recalculateProjectCost } from '../src/modules/projects/services/projectCostRollup.service.js';

const APPLY = process.argv.includes('--apply');
const CO = 1;
const TEST_PROJECTS = [1, 2, 14, 1697, 2302, 2737];
const SAMPLE_A = 21020; // Line 2 Automation (Sample)
const SAMPLE_B = 21021; // AMC Service Visits (Sample)
const SEED = `'(seed|zztest|zzgen|vitest|pw_audit)'`;
const backupFile = path.resolve('backups/projects_fix_all_2026-12-14.json');

const q = (sql, p = []) => pool.query(sql, p).then(r => r.rows);

async function main() {
  // ── what will change ──────────────────────────────────────────────────────
  const projects = await q(`SELECT * FROM projects WHERE id = ANY($1) AND deleted_at IS NULL`, [TEST_PROJECTS]);
  const seedWhere = (alias, cols) => cols.map(c => `${alias}.${c}::text ~* ${SEED}`).join(' OR ');
  const issues = await q(`SELECT * FROM project_issues i WHERE ${seedWhere('i', ['title', 'description'])} OR i.project_id = ANY($1)`, [TEST_PROJECTS]);
  const risks = await q(`SELECT * FROM project_risks r WHERE ${seedWhere('r', ['title', 'probability'])} OR r.project_id = ANY($1)`, [TEST_PROJECTS]);
  const milestones = await q(`SELECT * FROM project_milestones m WHERE ${seedWhere('m', ['title'])} OR m.project_id = ANY($1)`, [TEST_PROJECTS]);
  const documents = await q(`SELECT * FROM project_documents d WHERE ${seedWhere('d', ['document_name', 'file_url'])} OR d.project_id = ANY($1)`, [TEST_PROJECTS]);
  const warranties = await q(`SELECT * FROM warranty_registrations w WHERE w.warranty_number ~* 'SEED' OR w.project_id = ANY($1)`, [TEST_PROJECTS]);
  const revenue = await q(`SELECT * FROM project_revenue_summary WHERE project_id = ANY($1)`, [TEST_PROJECTS]);
  const costSummary = await q(`SELECT * FROM project_cost_summary WHERE project_id = ANY($1)`, [TEST_PROJECTS]);
  const amc = await q(`SELECT * FROM amc_contracts WHERE project_id = ANY($1)`, [TEST_PROJECTS]);
  const samples = await q(`SELECT * FROM projects WHERE id = ANY($1)`, [[SAMPLE_A, SAMPLE_B]]);

  console.log(`test projects to soft-delete: ${projects.map(p => `${p.id} ${p.project_name}`).join(' | ') || 'none'}`);
  console.log(`seed rows: issues ${issues.length}, risks ${risks.length}, milestones ${milestones.length}, documents ${documents.length}, warranties ${warranties.length}, revenue ${revenue.length}, cost summary ${costSummary.length}`);
  console.log(`AMC contracts to move to sample ${SAMPLE_B}: ${amc.map(a => a.contract_number).join(', ') || 'none'}`);
  if (!APPLY) { console.log('\nDry run — pass --apply to back up and apply.'); return; }

  if (!fs.existsSync(backupFile)) {
    fs.mkdirSync(path.dirname(backupFile), { recursive: true });
    fs.writeFileSync(backupFile, JSON.stringify({
      taken_at: new Date().toISOString(), projects, issues, risks, milestones, documents,
      warranties, revenue, costSummary, amc, samples,
    }, null, 2));
    console.log(`backup → ${backupFile}`);
  } else {
    console.log(`backup exists, kept → ${backupFile}`);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const x = (sql, p = []) => client.query(sql, p);

    // 1. soft-delete test projects
    await x(`UPDATE projects SET deleted_at = NOW(), updated_at = NOW() WHERE id = ANY($1) AND deleted_at IS NULL`, [TEST_PROJECTS]);

    // 2. wipe seed junk
    const ids = rows => rows.map(r => r.id);
    await x(`DELETE FROM project_issues WHERE id = ANY($1)`, [ids(issues)]);
    await x(`DELETE FROM project_risks WHERE id = ANY($1)`, [ids(risks)]);
    await x(`DELETE FROM project_milestones WHERE id = ANY($1)`, [ids(milestones)]);
    await x(`DELETE FROM project_documents WHERE id = ANY($1)`, [ids(documents)]);
    await x(`UPDATE amc_contracts SET project_id = $1, updated_at = NOW() WHERE id = ANY($2)`, [SAMPLE_B, ids(amc)]);
    await x(`DELETE FROM warranty_registrations WHERE id = ANY($1)`, [ids(warranties)]);
    await x(`DELETE FROM project_revenue_summary WHERE project_id = ANY($1)`, [TEST_PROJECTS]);
    await x(`DELETE FROM project_cost_summary WHERE project_id = ANY($1)`, [TEST_PROJECTS]);

    // 3. samples: customer + contract value + one or two rows per tab
    const acct = async (name) => (await x(
      `SELECT id, COALESCE(NULLIF(account_name,''), name) AS nm FROM accounts
        WHERE company_id = $1 AND deleted_at IS NULL AND COALESCE(NULLIF(account_name,''), name) = $2 LIMIT 1`,
      [CO, name])).rows[0];
    const a = await acct('Alpha Manufacturing');
    const b = await acct('Beta Systems');
    await x(`UPDATE projects SET account_id = $2, customer_name = $3, budget_amount = $4,
               end_date = COALESCE(end_date, DATE '2027-03-31'), zone = COALESCE(zone, 'Tamil Nadu'),
               site_city = COALESCE(site_city, 'Chennai'), updated_at = NOW() WHERE id = $1`,
      [SAMPLE_A, a?.id ?? null, a?.nm ?? null, 1200000]);
    await x(`UPDATE projects SET account_id = $2, customer_name = $3, budget_amount = $4,
               end_date = COALESCE(end_date, DATE '2027-09-30'), zone = COALESCE(zone, 'Karnataka'),
               site_city = COALESCE(site_city, 'Bengaluru'), updated_at = NOW() WHERE id = $1`,
      [SAMPLE_B, b?.id ?? null, b?.nm ?? null, 360000]);

    const has = async (table, pid, col, like) =>
      (await x(`SELECT 1 FROM ${table} WHERE project_id = $1 AND ${col} ILIKE $2 LIMIT 1`, [pid, like])).rows.length > 0;

    // milestones
    for (const [pid, title, due, amount, billing, status] of [
      [SAMPLE_A, 'Design approval (Sample)', '2026-11-15', 300000, true, 'completed'],
      [SAMPLE_A, 'FAT completion (Sample)', '2027-01-31', 600000, true, 'pending'],
      [SAMPLE_B, 'Quarter 1 visits done (Sample)', '2026-12-31', 90000, true, 'pending'],
    ]) {
      if (await has('project_milestones', pid, 'title', title)) continue;
      await x(`INSERT INTO project_milestones (project_id, title, due_date, status, billing_milestone, amount, owner_id, completed_date, description)
               VALUES ($1,$2,$3,$4,$5,$6,2,$7,'Sample milestone — safe to edit or delete')`,
        [pid, title, due, status, billing, amount, status === 'completed' ? due : null]);
    }
    // risks
    for (const [pid, title, prob, imp, score] of [
      [SAMPLE_A, 'PLC lead time slips (Sample)', 'medium', 'high', 6],
      [SAMPLE_A, 'Site not ready for installation (Sample)', 'high', 'critical', 12],
      [SAMPLE_B, 'Spare parts stock-out (Sample)', 'low', 'medium', 2],
    ]) {
      if (await has('project_risks', pid, 'title', title)) continue;
      await x(`INSERT INTO project_risks (project_id, company_id, risk_code, title, description, category, probability, impact, risk_score, status, mitigation_plan, owner_id)
               VALUES ($1,$2,$3,$4,'Sample risk — safe to edit or delete','technical',$5,$6,$7,'open','Track weekly in the project review',2)`,
        [pid, CO, `RSK-S${pid % 1000}${score}`, title, prob, imp, score]);
    }
    // issues
    for (const [pid, code, title, severity, blocker, status] of [
      [SAMPLE_A, 'ISS-S-001', 'Panel drawing revision pending (Sample)', 'Major', false, 'open'],
      [SAMPLE_A, 'ISS-S-002', 'Conveyor motor rating mismatch (Sample)', 'Critical', true, 'in_progress'],
      [SAMPLE_B, 'ISS-S-003', 'Customer site access delayed (Sample)', 'Minor', false, 'resolved'],
    ]) {
      if (await has('project_issues', pid, 'title', title)) continue;
      await x(`INSERT INTO project_issues (project_id, company_id, issue_code, title, description, severity, is_blocker, status, assigned_to)
               VALUES ($1,$2,$3,$4,'Sample issue — safe to edit or delete',$5,$6,$7,2)`,
        [pid, CO, code, title, severity, blocker, status]);
    }
    // a document
    if (!(await has('project_documents', SAMPLE_A, 'document_name', '%(Sample)%'))) {
      await x(`INSERT INTO project_documents (project_id, company_id, document_name, document_type, document_number, revision, status, description)
               VALUES ($1,$2,'General arrangement drawing (Sample)','drawing','GA-L2-001','A','approved','Sample document record — attach the real file when you have it')`,
        [SAMPLE_A, CO]);
    }
    // a warranty
    const wr = await x(`SELECT 1 FROM warranty_registrations WHERE project_id = $1 LIMIT 1`, [SAMPLE_A]);
    if (!wr.rows.length) {
      await x(`INSERT INTO warranty_registrations (warranty_number, project_id, company_id, serial_number, product_name, customer_name,
                 commissioning_date, warranty_start, warranty_end, warranty_months, warranty_type, coverage_description, status)
               VALUES ('WR-SAMPLE-01',$1,$2,'L2-CNV-0001','Line 2 conveyor (Sample)',$3,'2026-12-01','2026-12-01','2027-12-01',12,'standard',
                       'Sample warranty — parts and labour for 12 months','Active')`,
        [SAMPLE_A, CO, a?.nm ?? 'Customer']);
    }

    await client.query('COMMIT');
    console.log('applied');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }

  // 4. recalculate every live project
  const live = await q(`SELECT id FROM projects WHERE deleted_at IS NULL`);
  for (const { id } of live) await recalculateProjectCost(id);
  console.log(`recalculated ${live.length} live project(s)`);
}

main().then(() => pool.end()).catch(e => { console.error(e); pool.end(); process.exit(1); });
