/**
 * Finance → Tax & Compliance audit (01 Dec 26).
 *
 *   · TDS: amounts are computed by the server (cumulative threshold, no cess on
 *     resident TDS, s.206AA without PAN, s.197 certificate); every route is
 *     company-scoped; deposits need challan + 7-digit BSR; undeposited manual
 *     entries can be edited / deleted; Form 16A only once deposited.
 *   · TCS: 206C(1H) omitted from 1 Apr 2025; s.206CC rate without PAN; scoped deposit.
 *   · GST: drafts are not in GSTR-1/3B, credit notes reduce 3B output tax;
 *     filing needs an ARN and an ended month; nil return only for an empty
 *     month; /gst/tds* is retired (410).
 *   · Settings: Finance can read and save 'tax_compliance'; due days validated.
 *
 * Real routers and database; two throwaway companies, removed afterwards.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import request from 'supertest';

const here = dirname(fileURLToPath(import.meta.url));
if (!process.env.DATABASE_URL) {
  const envText = readFileSync(resolve(here, '../../.env'), 'utf8');
  const dbPassword = envText.match(/^DB_PASSWORD=(.*)$/m)?.[1]?.trim();
  if (!dbPassword) throw new Error('DB_PASSWORD not found in backend/.env — this suite needs a real database.');
  process.env.DB_PASSWORD = dbPassword;
}

const { default: pool }           = await import('../config/db.js');
const { verifyToken }             = await import('../middlewares/auth.middleware.js');
const { requireCompanyScope }     = await import('../shared/scope.js');
const { buildApp }                = await import('./helpers/testApp.js');
const { createIsolatedCompany, dropIsolatedCompany, leftoverCompanies, addUser, grantFinanceSettings, paymentApprovalOff } = await import('./helpers/isolatedCompany.js');
const { default: tdsRoutes }      = await import('../modules/finance/tds.routes.js');
const { default: tcsRoutes }      = await import('../modules/finance/tcs.routes.js');
const { default: gstRoutes }      = await import('../modules/finance/gst.routes.js');
const { default: settingsRoutes } = await import('../modules/admin/settings-status.routes.js');
const { dueDateFor }              = await import('../modules/finance/services/taxCalendar.service.js');
const { tdsRateFor, quarterOfDate, fyOfDate } = await import('../modules/finance/services/tdsCompute.service.js');

const app = buildApp(
  ['/api/tds', verifyToken, requireCompanyScope, tdsRoutes],
  ['/api/tcs', verifyToken, requireCompanyScope, tcsRoutes],
  ['/api/gst', verifyToken, requireCompanyScope, gstRoutes],
  ['/api/settings', verifyToken, settingsRoutes],
);

const PREFIX = 'ZZTAX';
let co, other;
const U = {};
const as = (who) => ({
  get: (p) => request(app).get(p).set('Authorization', `Bearer ${who.token()}`),
  post: (p, b) => request(app).post(p).set('Authorization', `Bearer ${who.token()}`).send(b || {}),
  put: (p, b) => request(app).put(p).set('Authorization', `Bearer ${who.token()}`).send(b || {}),
  del: (p) => request(app).delete(p).set('Authorization', `Bearer ${who.token()}`),
});

async function sweep(id) {
  const q = (sql) => pool.query(sql, [id]).catch(() => {});
  await q(`DELETE FROM form16a_records WHERE company_id = $1`);
  await q(`DELETE FROM tds_transactions WHERE company_id = $1`);
  await q(`DELETE FROM tds_deductees WHERE company_id = $1`);
  await q(`DELETE FROM form27d_records WHERE company_id = $1`);
  await q(`DELETE FROM tcs_transactions WHERE company_id = $1`);
  await q(`DELETE FROM tcs_collectees WHERE company_id = $1`);
  await q(`DELETE FROM credit_notes WHERE company_id = $1`);
  await q(`DELETE FROM invoices WHERE company_id = $1`);
  await q(`DELETE FROM gst_filings WHERE company_id = $1`);
  await q(`DELETE FROM company_settings WHERE company_id = $1`);
}

beforeAll(async () => {
  for (const id of await leftoverCompanies(pool, PREFIX)) { await sweep(id); await dropIsolatedCompany(pool, id); }
  co = await createIsolatedCompany(pool, PREFIX);
  await paymentApprovalOff(pool, co.companyId);   // Daily Payment Request gate is tested in its own suite
  other = await createIsolatedCompany(pool, `${PREFIX}X`);
  await paymentApprovalOff(pool, other.companyId);   // Daily Payment Request gate is tested in its own suite
  U.fin = await addUser(pool, co, { label: 'fin', roleCode: 'finance' });
  U.emp = await addUser(pool, co, { label: 'emp', roleCode: 'employee' });
}, 60000);

afterAll(async () => {
  for (const c of [co, other]) if (c) { await sweep(c.companyId); await dropIsolatedCompany(pool, c.companyId); }
});

describe('pure rules', () => {
  it('quarter / FY come from the date string, not a UTC Date', () => {
    expect(quarterOfDate('2026-04-01')).toBe('Q1');
    expect(quarterOfDate('2026-03-31')).toBe('Q4');
    expect(fyOfDate('2026-03-31')).toBe('2025-2026');
    expect(fyOfDate('2026-04-01')).toBe('2026-2027');
  });
  it('rate: certificate in force > PAN > s.206AA', () => {
    const d = { section: '194J', rate_with_pan: 10, rate_without_pan: 20, pan: 'ABCDE1234F' };
    expect(tdsRateFor(d, '2026-06-01')).toEqual({ rate: 10, basis: 'pan' });
    expect(tdsRateFor({ ...d, pan: 'BAD' }, '2026-06-01')).toEqual({ rate: 20, basis: 'no_pan' });
    expect(tdsRateFor({ ...d, pan: null, rate_with_pan: 15 }, '2026-06-01').rate).toBe(30);
    const ldc = { ...d, lower_deduction_cert_number: 'LDC1', lower_deduction_rate: 2, lower_deduction_valid_from: '2026-04-01', lower_deduction_valid_to: '2026-09-30' };
    expect(tdsRateFor(ldc, '2026-06-01')).toEqual({ rate: 2, basis: 'ldc' });
    expect(tdsRateFor(ldc, '2026-10-01').basis).toBe('pan');
  });
  it('due dates follow the settings; QRMP only at quarter end', () => {
    expect(dueDateFor('tds_deposit', 2026, 3)).toBe('2026-04-30');
    expect(dueDateFor('tds_deposit', 2026, 12, { tds_payment_due_day: 7 })).toBe('2027-01-07');
    expect(dueDateFor('gstr1', 2026, 10, { gstr1_due_day: 11 })).toBe('2026-11-11');
    expect(dueDateFor('gstr3b', 2026, 10, { gst_filing_frequency: 'Quarterly' })).toBeNull();
    expect(dueDateFor('gstr1', 2026, 12, { gst_filing_frequency: 'Quarterly' })).toBe('2027-01-13');
  });
});

describe('TDS', () => {
  let ded, ded2;
  it('validates a deductee and refuses a duplicate', async () => {
    const bad = await as(U.fin).post('/api/tds/deductees', { party_name: 'ZZ Consultant', section: '194J', pan: 'NOTAPAN' });
    expect(bad.status).toBe(422);
    const sal = await as(U.fin).post('/api/tds/deductees', { party_name: 'ZZ Emp', section: '192' });
    expect(sal.status).toBe(422);
    const ok = await as(U.fin).post('/api/tds/deductees', { party_name: 'ZZ Consultant', section: '194J', pan: 'ABCDE1234F', threshold_limit: 30000, rate_with_pan: 10, rate_without_pan: 20 });
    expect(ok.status).toBe(201);
    ded = ok.body;
    const dup = await as(U.fin).post('/api/tds/deductees', { party_name: 'zz consultant', section: '194J' });
    expect(dup.status).toBe(409);
    const nopan = await as(U.fin).post('/api/tds/deductees', { party_name: 'ZZ No PAN', section: '194C', threshold_limit: 0, rate_with_pan: 2, rate_without_pan: 20 });
    ded2 = nopan.body;
  });

  it('another company cannot see or touch the deductee', async () => {
    expect((await as(other).get(`/api/tds/deductees/${ded.id}`)).status).toBe(404);
    expect((await as(other).put(`/api/tds/deductees/${ded.id}`, { party_name: 'x' })).status).toBe(404);
    expect((await as(other).get('/api/tds/deductees')).body.some(d => d.id === ded.id)).toBe(false);
  });

  it('a masked PAN sent back on edit keeps the stored PAN', async () => {
    const list = await as(U.fin).get('/api/tds/deductees');
    const masked = list.body.find(d => d.id === ded.id).pan;
    expect(masked).toContain('*');
    await as(U.fin).put(`/api/tds/deductees/${ded.id}`, { pan: masked });
    expect((await as(U.fin).get(`/api/tds/deductees/${ded.id}`)).body.pan).toBe('ABCDE1234F');
  });

  let t1;
  it('records from server-side figures: threshold, no cess, client amounts ignored', async () => {
    const first = await as(U.fin).post('/api/tds/transactions', { deductee_id: ded.id, payment_amount: 20000, payment_date: '2026-05-10', tds_amount: 999999 });
    expect(first.status).toBe(201);
    expect(Number(first.body.total_tds)).toBe(0);
    const second = await as(U.fin).post('/api/tds/transactions', { deductee_id: ded.id, payment_amount: 20000, payment_date: '2026-05-20' });
    // 10,000 above the 30,000 threshold at 10% — no 4% cess
    expect(Number(second.body.total_tds)).toBe(1000);
    expect(Number(second.body.education_cess)).toBe(0);
    expect(second.body.quarter).toBe('Q1');
    expect(second.body.financial_year).toBe('2026-2027');
    t1 = second.body;
    const nopan = await as(U.fin).post('/api/tds/compute', { deductee_id: ded2.id, payment_amount: 10000, payment_date: '2026-05-20' });
    expect(nopan.body).toMatchObject({ tds_rate: 20, rate_basis: 'no_pan', total_tds: 2000 });
  });

  it('edits an undeposited entry by recomputing; employee cannot record', async () => {
    const e = await as(U.fin).put(`/api/tds/transactions/${t1.id}`, { payment_amount: 30000 });
    expect(e.status).toBe(200);
    expect(Number(e.body.total_tds)).toBe(2000);
    expect((await as(U.emp).post('/api/tds/transactions', { deductee_id: ded.id, payment_amount: 1, payment_date: '2026-05-20' })).status).toBe(403);
  });

  it('Form 16A refuses a quarter with TDS still to deposit', async () => {
    const r = await as(U.fin).post('/api/tds/form16a/generate', { deductee_id: ded.id, financial_year: '2026-2027', quarter: 'Q1' });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('TDS_NOT_DEPOSITED');
  });

  it('deposit needs a 7-digit BSR, is scoped, and locks the entry', async () => {
    const txns = (await as(U.fin).get('/api/tds/transactions?financial_year=2026-2027')).body;
    expect(txns.every(t => t.source === 'manual')).toBe(true);
    const body = { challan_number: '00123', bsr_code: '0510002', challan_date: '2026-06-05' };
    expect((await as(U.fin).post(`/api/tds/transactions/${t1.id}/mark-deposited`, { ...body, bsr_code: '12' })).status).toBe(422);
    expect((await as(other).post(`/api/tds/transactions/${t1.id}/mark-deposited`, body)).status).toBe(404);
    for (const t of txns) expect((await as(U.fin).post(`/api/tds/transactions/${t.id}/mark-deposited`, body)).status).toBe(200);
    expect((await as(U.fin).put(`/api/tds/transactions/${t1.id}`, { payment_amount: 1 })).status).toBe(409);
    expect((await as(co).del(`/api/tds/transactions/${t1.id}`)).status).toBe(409);
  });

  it('quarterly summary carries the same field names for quarters and sections', async () => {
    const r = await as(U.fin).get('/api/tds/quarterly-summary?financial_year=2026-2027&quarter=Q1');
    expect(r.body.by_quarter).toHaveLength(4);
    expect(r.body.by_section[0]).toMatchObject({ section: '194J', total_tds_deducted: 2000, total_deposited: 2000, pending_amount: 0 });
    expect(r.body.total_tds_deducted).toBe(2000);
  });

  it('Form 16A is generated once deposited, replaces itself, and is company-scoped', async () => {
    const a = await as(U.fin).post('/api/tds/form16a/generate', { deductee_id: ded.id, financial_year: '2026-2027', quarter: 'Q1' });
    expect(a.status).toBe(201);
    expect(a.body.certificate_data.deductor_details.tan).toBe('ZZZZ99999Z');
    await as(U.fin).post('/api/tds/form16a/generate', { deductee_id: ded.id, financial_year: '2026-2027', quarter: 'Q1' });
    expect((await as(U.fin).get('/api/tds/form16a')).body).toHaveLength(1);
    expect((await as(other).get('/api/tds/form16a')).body).toHaveLength(0);
  });

  it('removing a deductee with history deactivates it', async () => {
    const r = await as(co).del(`/api/tds/deductees/${ded.id}`);
    expect(r.body.deactivated).toBe(true);
    const gone = await as(co).del(`/api/tds/deductees/${ded2.id}`);
    expect(gone.body.deleted).toBe(true);
  });
});

describe('TCS', () => {
  it('206C(1H) is closed to new collectees; 206CC without PAN', async () => {
    expect((await as(U.fin).post('/api/tcs/collectees', { party_name: 'ZZ Buyer', section: '206C(1H)' })).status).toBe(422);
    const c = await as(U.fin).post('/api/tcs/collectees', { party_name: 'ZZ Scrap Buyer', section: '206C(1)-scrap' });
    expect(c.status).toBe(201);
    const p = await as(U.fin).post('/api/tcs/compute', { collectee_id: c.body.id, receipt_amount: 10000, receipt_date: '2026-07-01' });
    expect(p.body).toMatchObject({ tcs_rate: 5, total_tcs: 500 });
    const t = await as(U.fin).post('/api/tcs/transactions', { collectee_id: c.body.id, receipt_amount: 10000, receipt_date: '2026-07-01', tcs_amount: 1 });
    expect(Number(t.body.total_tcs)).toBe(500);
    expect((await as(other).post(`/api/tcs/transactions/${t.body.id}/mark-deposited`, { challan_number: '1', bsr_code: '0510002', challan_date: '2026-08-01' })).status).toBe(404);
  });
});

describe('GST', () => {
  it('drafts are not in GSTR-1; credit notes reduce 3B output tax', async () => {
    const ins = (n, status, tax) => pool.query(
      `INSERT INTO invoices (invoice_number, invoice_date, total_amount, subtotal, cgst, sgst, igst, status, company_id, currency, exchange_rate, reverse_charge)
       VALUES ($1, '2026-07-15', $2, $3, $4, $4, 0, $5, $6, 'INR', 1, false)`, [n, 1000 + 2 * tax, 1000, tax, status, co.companyId]);
    await ins(`ZZTAX-${Date.now()}-1`, 'sent', 90);
    await ins(`ZZTAX-${Date.now()}-2`, 'draft', 90);
    await pool.query(`INSERT INTO credit_notes (credit_note_number, credit_note_date, reason, taxable_value, cgst, sgst, igst, total_amount, status, company_id)
                      VALUES ($1, '2026-07-20', 'other', 100, 9, 9, 0, 118, 'issued', $2)`, [`ZZTAXCN-${Date.now()}`, co.companyId]);
    const g1 = await as(U.fin).get('/api/gst/gstr1?period=072026');
    expect(g1.body.summary).toMatchObject({ b2c_invoices: 1, credit_notes: 1, total_cgst: 90 });
    const g3 = await as(U.fin).get('/api/gst/gstr3b?period=072026');
    expect(g3.body.outward_supplies).toMatchObject({ cgst: 81, sgst: 81 });
    expect(g3.body.net_tax_payable).toBe(162);
  });

  it('filing: ARN required, month must have ended, nil only when empty, reopen works', async () => {
    expect((await as(U.fin).post('/api/gst/filing-status', { period: '072026', return_type: 'gstr1', status: 'filed' })).status).toBe(422);
    expect((await as(U.fin).post('/api/gst/filing-status', { period: '072026', return_type: 'gstr1', status: 'nil_filed' })).body.code).toBe('NOT_NIL');
    const future = `12${new Date().getFullYear() + 1}`;
    expect((await as(U.fin).post('/api/gst/filing-status', { period: future, return_type: 'gstr1', status: 'filed', reference_no: 'AA1' })).status).toBe(422);
    const ok = await as(U.fin).post('/api/gst/filing-status', { period: '072026', return_type: 'gstr1', status: 'filed', reference_no: 'AA3307260000001', filed_at: '2026-08-10' });
    expect(ok.status).toBe(200);
    expect((await as(U.fin).post('/api/gst/filing-status', { period: '052026', return_type: 'gstr1', status: 'nil_filed' })).status).toBe(200);
    const reopen = await as(U.fin).post('/api/gst/filing-status', { period: '072026', return_type: 'gstr1', status: 'draft' });
    expect(reopen.body).toMatchObject({ status: 'draft', reference_no: null });
    const cal = await as(U.fin).get('/api/gst/calendar?financial_year=2026');
    expect(cal.body.items.find(i => i.kind === 'gstr1' && i.period === '052026').status).toBe('filed');
  });

  it('the second TDS register is retired', async () => {
    expect((await as(U.fin).post('/api/gst/tds', { section: '194J', payment_amount: 1 })).status).toBe(410);
    expect((await as(U.fin).get('/api/gst/tds/sections')).body['192']).toBeUndefined();
  });

  it('company tax ids are readable with finance:view', async () => {
    const r = await as(U.fin).get('/api/gst/company-tax-ids');
    expect(r.status).toBe(200);
    expect(r.body.tan).toBe('ZZZZ99999Z');
  });
});

describe('Tax settings', () => {
  it('Finance can save them once allowed; bad due days are refused; employees cannot', async () => {
    // Since 2 Dec 26 a Finance setting needs finance_settings:edit — the super
    // admin's by default — so the finance role is refused until it is granted.
    expect((await as(U.fin).post('/api/settings/tax_compliance', { tds_payment_due_day: 7 })).status).toBe(403);
    await grantFinanceSettings(pool, U.fin);
    expect((await as(U.fin).post('/api/settings/tax_compliance', { gstr1_due_day: 40 })).status).toBe(422);
    const ok = await as(U.fin).post('/api/settings/tax_compliance', { gst_filing_frequency: 'Quarterly', tds_payment_due_day: 7, junk: 'x' });
    expect(ok.status).toBe(200);
    const r = await as(U.fin).get('/api/settings/tax_compliance');
    expect(r.body).toMatchObject({ gst_filing_frequency: 'Quarterly', gstr1_due_day: 11 });
    expect(r.body.junk).toBeUndefined();
    expect((await as(U.emp).post('/api/settings/tax_compliance', {})).status).toBe(403);
  });
});
