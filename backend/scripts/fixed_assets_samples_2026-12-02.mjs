// Fixed Assets Register — sample data tied to the ledger (2 Dec 26).
// Labels the register's demo assets "(Sample)" so they are easy to remove
// before go-live, adds one bought-on-credit laptop, puts every owned asset on
// the books (opening voucher, 1 Apr 2026 — FY 2025-26 is locked), charges Apr–Nov 2026 depreciation,
// and disposes one asset so the Disposals tab has an example.
// Runs against the live API (the same code the page uses). Re-running is safe:
// every step skips what is already done.
import { execFileSync } from 'node:child_process';
import pg from 'pg'; import dotenv from 'dotenv';
dotenv.config({ path: '.env', quiet: true });
const db = new pg.Client({ host: process.env.DB_HOST, port: process.env.DB_PORT, database: process.env.DB_NAME, user: process.env.DB_USER, password: process.env.DB_PASSWORD });
await db.connect();
const lab = await db.query(`UPDATE fixed_assets SET name = name || ' (Sample)', updated_at = NOW()
  WHERE company_id = 1 AND name NOT LIKE '%(Sample)%' AND asset_code NOT LIKE 'ZZ%' RETURNING asset_code`);
console.log('labelled', lab.rowCount);
await db.end();

const out = execFileSync('node', ['scripts/e2e-mint-token.mjs'], { encoding: 'utf8' });
const { token } = JSON.parse(out.split('---E2E_AUTH_BEGIN---')[1].split('---E2E_AUTH_END---')[0]);
const B = 'http://localhost:5000/api/v1/fixed-assets';
const call = async (m, p, body) => {
  const r = await fetch(B + p, { method: m, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { s: r.status, j: await r.json().catch(() => null) };
};
let r = await call('POST', '/', { asset_code: 'IT-LAP-001', name: 'Dell Latitude 5440 Laptop (Sample)', category: 'IT Equipment', department: 'IT',
  location: 'Head Office', purchase_date: '2026-08-14', purchase_cost: '85000', salvage_value: '0', depreciation_method: 'SLM', useful_life_years: '3',
  vendor: 'Sample Computers Pvt Ltd', invoice_number: 'SC/26-27/0418', manufacturer: 'Dell', model: 'Latitude 5440', serial_number: 'SMPL-LAT-0001',
  warranty_expiry: '2027-02-13', entry_mode: 'payable', notes: 'Sample asset — bought on credit, shows a purchase voucher.' });
console.log('laptop', r.s, r.j?.voucher?.entry_number || r.j?.error);
r = await call('POST', '/post-opening', { date: '2026-04-01' });
console.log('opening', r.s, r.j?.posted ?? r.j?.error, (r.j?.vouchers || []).map(v => v.entry_number).join(' '));
for (const m of ['2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11']) {
  r = await call('POST', '/post-depreciation', { month: m });
  console.log('dep', m, r.s, r.j?.posted, r.j?.amount, r.j?.errors?.length ? r.j.errors : '');
}
const list = (await call('GET', '/')).j;
const furn = list.find(a => a.asset_code === 'FA-005');
if (furn && furn.status !== 'disposed') {
  r = await call('POST', `/${furn.id}/dispose`, { disposal_date: '2026-11-28', disposal_value: '15000', notes: 'Sample — old office furniture sold to a scrap dealer' });
  console.log('dispose FA-005', r.s, JSON.stringify(r.j));
}
r = await call('GET', '/ledger-check');
console.log('ledger-check', JSON.stringify({ register: r.j.register, ledger: r.j.ledger, difference: r.j.difference, not_in_ledger: r.j.not_in_ledger.length }));
