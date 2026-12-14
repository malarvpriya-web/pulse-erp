/**
 * Finance → Customers & Suppliers (02 Dec 26).
 *
 *   · Add Party validates (GSTIN / PAN / IFSC / e-mail / PIN, GSTIN state and
 *     PAN agree), refuses a second party with the same GSTIN and — unless
 *     confirmed — the same normalised name, and numbers CUST-nnn / SUPP-nnn;
 *   · edit is a real PATCH: the type can change (but not drop a side that has
 *     documents), untouched fields stay, Activate/Deactivate sends one field;
 *   · a supplier's balance is what we owe it (approved bills net of issued
 *     debit notes), and the page's AR / AP totals equal the Receivables and
 *     Payables reports;
 *   · ledger (running balance, date range), ageing (both sides), documents;
 *   · delete only when nothing refers to the party;
 *   · another company's party cannot be read, edited, deleted or used.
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
const { createIsolatedCompany, dropIsolatedCompany, leftoverCompanies, addUser } = await import('./helpers/isolatedCompany.js');
const { default: financeRoutes }  = await import('../modules/finance/routes/finance.routes.js');
const { default: reportsService } = await import('../modules/finance/services/reports.service.js');

const app = buildApp(['/api/finance', verifyToken, requireCompanyScope, financeRoutes]);

const PREFIX = 'ZZPTY';
const stamp = Date.now().toString().slice(-6);
let co, other, today;
const U = {}, P = {};
const call = (who, method, path) => request(app)[method](path).set('Authorization', `Bearer ${who.token()}`);
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toLocaleDateString('en-CA');

async function sweep(companyId) {
  const q = (sql) => pool.query(sql, [companyId]).catch(() => {});
  await q(`DELETE FROM party_documents WHERE company_id = $1`);
  await q(`DELETE FROM debit_notes WHERE company_id = $1`);
  await q(`DELETE FROM payments WHERE company_id = $1`);
  await q(`DELETE FROM receipts WHERE company_id = $1`);
  await q(`DELETE FROM bills WHERE company_id = $1`);
  await q(`DELETE FROM invoices WHERE company_id = $1`);
  await q(`DELETE FROM audit_logs WHERE record_type IN ('party','party_document') AND company_id = $1`);
  await q(`DELETE FROM parties WHERE company_id = $1`);
}

beforeAll(async () => {
  for (const pre of [PREFIX, 'ZZPTX']) {
    for (const id of await leftoverCompanies(pool, pre)) { await sweep(id); await dropIsolatedCompany(pool, id); }
  }
  co = await createIsolatedCompany(pool, PREFIX);
  other = await createIsolatedCompany(pool, 'ZZPTX');
  ({ rows: [{ d: today }] } = await pool.query(`SELECT CURRENT_DATE::text AS d`));
  U.fin = await addUser(pool, co, { label: 'fin', roleCode: 'finance_manager' });
  U.out = await addUser(pool, other, { label: 'out', roleCode: 'finance_manager' });
}, 60000);

afterAll(async () => {
  if (co) { await sweep(co.companyId); await dropIsolatedCompany(pool, co.companyId); }
  if (other) { await sweep(other.companyId); await dropIsolatedCompany(pool, other.companyId); }
});

describe('Add Party', () => {
  it('creates a customer with a CUST- code and a supplier with a SUPP- code', async () => {
    const c = await call(U.fin, 'post', '/api/finance/parties').send({
      party_type: 'Customer', name: `${PREFIX} Gamma ${stamp} Pvt Ltd`, gstin: '29AABCG1234C1Z5', pan: 'AABCG1234C',
      state: 'Karnataka', payment_terms: 45, credit_limit: 100000, email: 'ar@gamma.test',
    });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect(c.body.party_code).toMatch(/^CUST-\d{3,}$/);
    expect(c.body.payment_terms).toBe(45);
    expect(c.body.receivable).toBe(0);
    P.cust = c.body;
    const s = await call(U.fin, 'post', '/api/finance/parties').send({ party_type: 'Supplier', name: `${PREFIX} Delta ${stamp}` });
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    expect(s.body.party_code).toMatch(/^SUPP-\d{3,}$/);
    P.sup = s.body;
  });

  it('refuses bad GSTIN / PAN / IFSC / e-mail / PIN, and a GSTIN that disagrees with the state or PAN', async () => {
    const bad = async (body, field) => {
      const r = await call(U.fin, 'post', '/api/finance/parties').send({ party_type: 'Customer', name: `${PREFIX} Bad ${stamp} ${field}`, ...body });
      expect(r.status, JSON.stringify(r.body)).toBe(422);
      expect(r.body.errors.map(e => e.field)).toContain(field);
    };
    await bad({ gstin: '29ABC' }, 'gstin');
    await bad({ pan: 'ABC123' }, 'pan');
    await bad({ ifsc: 'HDFC1234567' }, 'ifsc');
    await bad({ email: 'not-an-email' }, 'email');
    await bad({ pincode: '5600' }, 'pincode');
    await bad({ gstin: '29AABCH1234C1Z5', state: 'Tamil Nadu' }, 'state');
    await bad({ gstin: '29AABCH1234C1Z5', pan: 'AABCX1234C' }, 'pan');
    await bad({ party_type: 'Vendor' }, 'party_type');
  });

  it('refuses a second party with the same GSTIN, even when confirmed', async () => {
    const r = await call(U.fin, 'post', '/api/finance/parties').send({
      party_type: 'Supplier', name: `${PREFIX} Other ${stamp}`, gstin: '29AABCG1234C1Z5', confirm_duplicate: true,
    });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('DUPLICATE_GSTIN');
    expect(r.body.existing.id).toBe(P.cust.id);
  });

  it('refuses the same name in another legal form unless confirmed', async () => {
    const r = await call(U.fin, 'post', '/api/finance/parties').send({ party_type: 'Supplier', name: `${PREFIX} GAMMA ${stamp} Private Limited` });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('DUPLICATE_NAME');
    const chk = await call(U.fin, 'get', `/api/finance/parties/check-duplicate?name=${encodeURIComponent(`${PREFIX} Gamma ${stamp}`)}`);
    expect(chk.body.duplicate.party.id).toBe(P.cust.id);
    const ok = await call(U.fin, 'post', '/api/finance/parties').send({ party_type: 'Supplier', name: `${PREFIX} GAMMA ${stamp} Private Limited`, confirm_duplicate: true });
    expect(ok.status).toBe(201);
    P.twin = ok.body;
  });

  it("does not see another company's parties as duplicates", async () => {
    const r = await call(U.out, 'post', '/api/finance/parties').send({ party_type: 'Customer', name: `${PREFIX} Gamma ${stamp} Pvt Ltd`, gstin: '29AABCG1234C1Z5', state: 'Karnataka' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    P.foreign = r.body;
  });
});

describe('Edit', () => {
  it('changes only what was sent, including the party type', async () => {
    const r = await call(U.fin, 'patch', `/api/finance/parties/${P.cust.id}`).send({ party_type: 'Both', city: 'Bengaluru' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.party_type).toBe('Both');
    expect(r.body.city).toBe('Bengaluru');
    expect(r.body.payment_terms).toBe(45);          // the old PUT reset untouched terms to 30
    expect(r.body.credit_limit).toBe(100000);
    expect(r.body.gstin).toBe('29AABCG1234C1Z5');
  });

  it('deactivates and reactivates with one field', async () => {
    expect((await call(U.fin, 'patch', `/api/finance/parties/${P.sup.id}`).send({ is_active: false })).body.is_active).toBe(false);
    const list = await call(U.fin, 'get', '/api/finance/parties?is_active=false');
    expect(list.body.map(p => p.id)).toContain(P.sup.id);
    expect((await call(U.fin, 'patch', `/api/finance/parties/${P.sup.id}`).send({ is_active: true })).body.is_active).toBe(true);
  });

  it("cannot read, edit or delete another company's party", async () => {
    expect((await call(U.fin, 'get', `/api/finance/parties/${P.foreign.id}`)).status).toBe(404);
    expect((await call(U.fin, 'patch', `/api/finance/parties/${P.foreign.id}`).send({ name: 'hijack' })).status).toBe(404);
    expect((await call(U.fin, 'delete', `/api/finance/parties/${P.foreign.id}`)).status).toBe(404);
    expect((await call(U.fin, 'get', `/api/finance/parties/${P.foreign.id}/ledger`)).status).toBe(404);
    const list = await call(U.fin, 'get', '/api/finance/parties');
    expect(list.body.map(p => p.id)).not.toContain(P.foreign.id);
  });
});

describe('Balances, ledger and ageing', () => {
  beforeAll(async () => {
    const cid = co.companyId;
    // Customer: one overdue sent invoice (40 days past due), one paid invoice, one receipt.
    await pool.query(
      `INSERT INTO invoices (invoice_number, customer_id, invoice_date, due_date, total_amount, paid_amount, balance, status, company_id)
       VALUES ($1, $2, $3, $4, 10000, 0, 10000, 'sent', $5), ($6, $2, $3, $4, 5000, 5000, 0, 'paid', $5)`,
      [`${PREFIX}-I1-${stamp}`, P.cust.id, daysAgo(70), daysAgo(40), cid, `${PREFIX}-I2-${stamp}`]);
    await pool.query(
      `INSERT INTO receipts (receipt_number, receipt_date, customer_id, amount, payment_method, company_id)
       VALUES ($1, $2, $3, 5000, 'Bank', $4)`, [`${PREFIX}-R1-${stamp}`, daysAgo(20), P.cust.id, cid]);
    // Supplier: an approved bill (current), a PENDING bill (not payable yet), a payment, an issued debit note.
    await pool.query(
      `INSERT INTO bills (bill_number, supplier_id, bill_date, due_date, total_amount, net_payable, paid_amount, balance, status, company_id)
       VALUES ($1, $2, $3, $4, 8000, 8000, 2000, 6000, 'approved', $5),
              ($6, $2, $3, $4, 3000, 3000, 0, 3000, 'pending', $5)`,
      [`${PREFIX}-B1-${stamp}`, P.sup.id, daysAgo(5), daysAgo(-25), cid, `${PREFIX}-B2-${stamp}`]);
    await pool.query(
      `INSERT INTO payments (payment_number, payment_date, payment_type, party_id, amount, payment_method, company_id)
       VALUES ($1, $2, 'Supplier', $3, 2000, 'Bank', $4)`, [`${PREFIX}-P1-${stamp}`, daysAgo(2), P.sup.id, cid]);
    await pool.query(
      `INSERT INTO debit_notes (debit_note_number, party_id, debit_note_date, reason, total_amount, bill_adjusted, status, company_id)
       VALUES ($1, $2, $3, 'short_supply', 500, 0, 'issued', $4)`, [`${PREFIX}-D1-${stamp}`, P.sup.id, daysAgo(1), cid]);
  });

  it("shows a supplier's payable (approved bills net of debit notes), not ₹0", async () => {
    const r = await call(U.fin, 'get', `/api/finance/parties/${P.sup.id}`);
    expect(r.body.payable).toBe(5500);            // 6000 approved balance − 500 debit note; pending bill excluded
    expect(r.body.outstanding_balance).toBe(5500);
    expect(r.body.receivable).toBe(0);
    expect(r.body.total_billed).toBe(8000);
    expect(r.body.total_paid_out).toBe(2000);
    expect(r.body.in_use).toBe(true);
  });

  it("shows a customer's receivable, overdue part and credit use", async () => {
    const r = await call(U.fin, 'get', `/api/finance/parties/${P.cust.id}`);
    expect(r.body.receivable).toBe(10000);
    expect(r.body.receivable_overdue).toBe(10000);
    expect(r.body.total_invoiced).toBe(15000);
    expect(r.body.total_received).toBe(5000);
    expect(r.body.credit_used_pct).toBe(10);
  });

  it('page AR and AP totals equal the Receivables and Payables reports', async () => {
    const list = (await call(U.fin, 'get', '/api/finance/parties')).body;
    const ar = list.reduce((s, p) => s + p.receivable, 0);
    const ap = list.reduce((s, p) => s + p.payable, 0);
    const cust = await reportsService.getCustomerOutstanding(co.companyId, today);
    const supp = await reportsService.getSupplierOutstanding(co.companyId, today);
    expect(ar).toBeCloseTo(cust.summary.total, 2);
    expect(ap).toBeCloseTo(supp.summary.balance, 2);
  });

  it('ledger runs a balance over every document and agrees with open items', async () => {
    const r = await call(U.fin, 'get', `/api/finance/parties/${P.sup.id}/ledger`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.lines.map(l => l.doc_type)).toEqual(['Bill', 'Payment', 'Debit Note']);
    expect(r.body.closing).toBe(-5500);           // Cr balance: we owe them
    expect(r.body.open_items).toBe(-5500);
    expect(r.body.difference).toBe(0);
    const c = await call(U.fin, 'get', `/api/finance/parties/${P.cust.id}/ledger`);
    expect(c.body.closing).toBe(10000);           // 15000 invoiced − 5000 received
    expect(c.body.difference).toBe(0);
  });

  it('a From date carries earlier documents into the opening balance', async () => {
    const r = await call(U.fin, 'get', `/api/finance/parties/${P.cust.id}/ledger?from=${daysAgo(30)}`);
    expect(r.body.opening).toBe(15000);
    expect(r.body.lines.map(l => l.doc_type)).toEqual(['Receipt']);
    expect(r.body.closing).toBe(10000);
    expect((await call(U.fin, 'get', `/api/finance/parties/${P.cust.id}/ledger?from=${today}&to=${daysAgo(3)}`)).status).toBe(400);
  });

  it('ages both sides', async () => {
    const c = (await call(U.fin, 'get', `/api/finance/parties/${P.cust.id}/ageing`)).body;
    expect(c.receivable['31_60']).toBe(10000);
    const s = (await call(U.fin, 'get', `/api/finance/parties/${P.sup.id}/ageing`)).body;
    expect(s.payable.current).toBe(6000);
  });

  it('will not make a party with bills customer-only', async () => {
    const r = await call(U.fin, 'patch', `/api/finance/parties/${P.sup.id}`).send({ party_type: 'Customer' });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('TYPE_IN_USE');
  });
});

describe('Delete and documents', () => {
  it('deletes a party nothing uses, refuses one in use', async () => {
    const used = await call(U.fin, 'delete', `/api/finance/parties/${P.sup.id}`);
    expect(used.status).toBe(409);
    expect(used.body.code).toBe('PARTY_IN_USE');
    const ok = await call(U.fin, 'delete', `/api/finance/parties/${P.twin.id}`);
    expect(ok.status).toBe(200);
    expect((await call(U.fin, 'get', `/api/finance/parties/${P.twin.id}`)).status).toBe(404);
  });

  it('uploads, lists, downloads and removes a document', async () => {
    const up = await call(U.fin, 'post', `/api/finance/parties/${P.cust.id}/documents`)
      .field('doc_type', 'GST Certificate').attach('file', Buffer.from('%PDF-1.4 test'), { filename: 'gst.pdf', contentType: 'application/pdf' });
    expect(up.status, JSON.stringify(up.body)).toBe(201);
    const list = await call(U.fin, 'get', `/api/finance/parties/${P.cust.id}/documents`);
    expect(list.body.documents.map(d => d.file_name)).toEqual(['gst.pdf']);
    const dl = await call(U.fin, 'get', `/api/finance/parties/${P.cust.id}/documents/${up.body.id}/download`);
    expect(dl.status).toBe(200);
    expect((await call(U.out, 'get', `/api/finance/parties/${P.cust.id}/documents`)).status).toBe(404);
    const bad = await call(U.fin, 'post', `/api/finance/parties/${P.cust.id}/documents`)
      .attach('file', Buffer.from('MZ'), { filename: 'x.exe', contentType: 'application/x-msdownload' });
    expect(bad.status).toBe(415);
    expect((await call(U.fin, 'delete', `/api/finance/parties/${P.cust.id}/documents/${up.body.id}`)).status).toBe(200);
    expect((await call(U.fin, 'get', `/api/finance/parties/${P.cust.id}/documents`)).body.documents).toHaveLength(0);
  });
});

describe('Import', () => {
  it('imports good rows and reports bad and duplicate ones', async () => {
    const r = await call(U.fin, 'post', '/api/finance/parties/import').send({ rows: [
      { name: `${PREFIX} Imp A ${stamp}`, type: 'Supplier', ifsc_code: 'HDFC0001234', payment_terms: '15' },
      { name: `${PREFIX} Imp A ${stamp} Ltd`, type: 'Supplier' },                 // same as the row above
      { name: `${PREFIX} Gamma ${stamp}`, type: 'Customer' },                     // already exists
      { name: `${PREFIX} Imp B ${stamp}`, type: 'Customer', gstin: 'BAD' },
      { name: '', type: 'Customer' },
    ] });
    expect(r.status).toBe(200);
    expect(r.body.imported).toBe(1);
    expect(r.body.errors.map(e => e.row)).toEqual([2, 3, 4, 5]);
    const got = (await call(U.fin, 'get', '/api/finance/parties')).body.find(p => p.name === `${PREFIX} Imp A ${stamp}`);
    expect(got.party_code).toMatch(/^SUPP-/);
    expect(got.payment_terms).toBe(15);
    expect(got.ifsc).toBe('HDFC0001234');
  });
});
