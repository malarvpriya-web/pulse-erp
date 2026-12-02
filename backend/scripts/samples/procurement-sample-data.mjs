/**
 * Procurement "(Sample)" records — 30 Nov 26 (owner: "fix all, keep samples").
 *
 * Run after scripts/procurement_seed_cleanup_2026-11-30.mjs. Every record goes
 * through the real API, so it obeys the same rules a user would hit. Idempotent:
 * a section whose "(Sample)" record already exists is skipped.
 *
 *   node scripts/samples/procurement-sample-data.mjs
 */
import { execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import dotenv from 'dotenv';

const here = path.dirname(fileURLToPath(import.meta.url));
const BACKEND = path.join(here, '../..');
dotenv.config({ path: path.join(BACKEND, '.env'), quiet: true });
const API = process.env.PROC_SAMPLE_API || 'http://localhost:5000/api/v1';

const mint = (email) => {
  const out = execSync('node scripts/e2e-mint-token.mjs', { cwd: BACKEND, env: { ...process.env, E2E_LOGIN_EMAIL: email }, encoding: 'utf8' });
  const a = JSON.parse(out.split('---E2E_AUTH_BEGIN---')[1].split('---E2E_AUTH_END---')[0]);
  if (a.user.email.toLowerCase() !== email.toLowerCase()) throw new Error(`minted ${a.user.email}, wanted ${email}`);
  return a.token;
};
const day = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
async function call(token, method, url, body) {
  const r = await fetch(API + url, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${method} ${url} → ${r.status} ${JSON.stringify(j)}`);
  return j;
}

const db = new pg.Client({ host: process.env.DB_HOST, port: process.env.DB_PORT, database: process.env.DB_NAME, user: process.env.DB_USER, password: process.env.DB_PASSWORD });
await db.connect();
const has = async (sql, p = []) => (await db.query(sql, p)).rows.length > 0;
const done = [];
try {
  const { rows: [sa] } = await db.query(`SELECT u.email FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
     WHERE u.is_active AND LOWER(r.code) = 'super_admin' ORDER BY u.id LIMIT 1`);
  const T = mint(sa.email);
  const item = async (code) => (await db.query(`SELECT id, item_name, standard_cost FROM inventory_items WHERE item_code = $1 AND company_id = 1`, [code])).rows[0];
  const vendor = async (name) => (await db.query(`SELECT id FROM vendors WHERE vendor_name = $1 AND company_id = 1 AND deleted_at IS NULL`, [name])).rows[0];
  const chair = await item('ITM-004'), ink = await item('ITM-002');
  const dell = await vendor('Dell Technologies'), hp = await vendor('HP India Pvt Ltd');

  // Purchase request — pending approval
  if (!await has(`SELECT 1 FROM purchase_requests WHERE notes LIKE '(Sample)%' AND status = 'pending_approval'`)) {
    await call(T, 'POST', '/procurement/purchase-requests', {
      priority: 'medium', required_date: day(14), department: null,
      notes: '(Sample) Printer ink for the accounts office',
      items: [{ item_id: ink.id, item_name: ink.item_name, quantity: 6, expected_price: 950 }],
    });
    done.push('purchase request');
  }

  // Approved vendor list
  if (!await has(`SELECT 1 FROM approved_vendor_list WHERE notes LIKE '(Sample)%'`)) {
    await call(T, 'POST', '/procurement/avl', { item_id: chair.id, vendor_id: dell.id, approved_by_name: 'Procurement & QA', valid_from: day(-60), valid_to: day(300), lead_time_days: 10, min_order_qty: 2, notes: '(Sample) Qualified after first-article inspection' });
    await call(T, 'POST', '/procurement/avl', { item_id: ink.id, vendor_id: hp.id, approved_by_name: 'Procurement', valid_from: day(-30), valid_to: null, lead_time_days: 5, min_order_qty: 4, notes: '(Sample) Authorised HP distributor' });
    done.push('approved vendors ×2');
  }

  // Supplier return against GRN0005 (5 desk chairs accepted) — 1 back, dispatched
  if (!await has(`SELECT 1 FROM return_to_vendor WHERE reason LIKE '(Sample)%'`)) {
    const { rows: [g] } = await db.query(`SELECT id FROM goods_receipt_notes WHERE grn_number = 'GRN0005'`);
    const rtv = await call(T, 'POST', '/procurement/rtv', { grn_id: g.id, reason: '(Sample) One chair arrived with a cracked base', return_date: day(-3), items: [{ item_id: chair.id, quantity_returned: 1, rate: 8500, remarks: 'Cracked base' }] });
    await call(T, 'PATCH', `/procurement/rtv/${rtv.id}/status`, { status: 'dispatched', note: 'Sent back with the Dell courier' });
    done.push('supplier return');
  }

  // Supplier NCR (shared register with Quality)
  if (!await has(`SELECT 1 FROM ncr_reports WHERE description LIKE '(Sample)%'`)) {
    const { rows: [g] } = await db.query(`SELECT id FROM goods_receipt_notes WHERE grn_number = 'GRN0005'`);
    await call(T, 'POST', '/procurement/ncr', { grn_id: g.id, defect_description: '(Sample) Cracked chair base on one unit — packaging not to specification', quantity_affected: 1, severity: 'minor', disposition: 'return' });
    done.push('supplier NCR');
  }

  // Incoming quality inspection on GRN0005 (already passed — re-inspecting changes no stock)
  if (!await has(`SELECT 1 FROM quality_inspections WHERE notes LIKE '(Sample)%'`)) {
    const { rows: [g] } = await db.query(`SELECT id FROM goods_receipt_notes WHERE grn_number = 'GRN0005'`);
    await call(T, 'POST', '/procurement/quality-inspections', { grn_id: g.id, inspection_date: day(-4), overall_result: 'pass', notes: '(Sample) Visual and fit check on 5 chairs',
      items: [{ item_id: chair.id, parameter: 'Visual finish', expected_value: 'No damage', actual_value: 'OK', result: 'pass' }] });
    done.push('quality inspection');
  }

  // Local purchases — one pending, one approved
  if (!await has(`SELECT 1 FROM local_purchase_requests WHERE description LIKE '(Sample)%'`)) {
    await call(T, 'POST', '/procurement/local-purchase', { request_date: day(-1), description: '(Sample) Extension boards for the training room', vendor_name_text: 'Sri Ganesh Electricals', amount: 1850 });
    const lp = await call(T, 'POST', '/procurement/local-purchase', { request_date: day(-6), description: '(Sample) Courier charges — urgent spare to site', vendor_name_text: 'Blue Dart counter', amount: 640 });
    await call(T, 'PATCH', `/procurement/local-purchase/${lp.id}/decision`, { decision: 'approved' });
    done.push('local purchases ×2');
  }

  // Savings initiative — negotiated
  if (!await has(`SELECT 1 FROM savings_initiatives WHERE title LIKE '%(Sample)'`)) {
    const s = await call(T, 'POST', '/procurement/savings', { title: 'Annual rate contract for office chairs (Sample)', lever: 'negotiated_price', vendor_id: dell.id, item_id: chair.id,
      baseline_unit_price: 8500, target_unit_price: 7900, baseline_annual_qty: 40, baseline_basis: 'quoted', effective_from: day(0), effective_to: day(365),
      description: 'Move from spot buying to a 12-month rate contract.' });
    await call(T, 'PATCH', `/procurement/savings/${s.id}/stage`, { stage: 'negotiated', note: 'Dell agreed ₹7,900 for 40+ units' });
    done.push('savings initiative');
  }

  // Quarterly vendor scorecard
  if (!await has(`SELECT 1 FROM vendor_scorecards WHERE remarks LIKE '(Sample)%'`)) {
    await call(T, 'POST', '/vendor-portal/scorecards', { vendor_id: dell.id, period_year: new Date().getFullYear(), period_quarter: Math.floor(new Date().getMonth() / 3) + 1,
      quality_score: 82, delivery_score: 76, cost_score: 70, support_score: 80, compliance_score: 88, documentation_score: 84, remarks: '(Sample) One damaged unit this quarter; otherwise on time' });
    done.push('vendor scorecard');
  }

  // Price history
  if (!await has(`SELECT 1 FROM price_history WHERE notes LIKE '(Sample)%'`)) {
    await call(T, 'POST', '/procurement/price-history', { item_id: chair.id, vendor_id: dell.id, unit_price: 8500, quantity: 5, price_type: 'po', reference_type: 'po', reference_number: 'PO0006', price_date: day(-110), notes: '(Sample) Price paid on PO0006' });
    done.push('price history');
  }

  console.log(done.length ? `Created: ${done.join(', ')}` : 'All procurement samples already present — nothing done.');
} finally {
  await db.end();
}
