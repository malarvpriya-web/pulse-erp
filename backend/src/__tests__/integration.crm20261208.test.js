/**
 * CRM fix-all (08 Dec 26).
 *
 *   · one customer list: a Finance customer gets its CRM account automatically,
 *     and a CRM rename renames the Finance customer;
 *   · activities: a field can be cleared, the customer follows the deal, the
 *     type list is enforced, "follow-ups due" lists what is due;
 *   · enquiries: duplicate check, a picked customer is kept and used on convert;
 *   · dashboard open pipeline / overdue are as of today (not created-FY);
 *   · proposals: atomic numbers, draft-only edit, reject needs a reason, revise
 *     keeps title and lines, quotation only from an approved CP, once, with the
 *     customer's party and the same total;
 *   · CRM Email never reports "sent" when no mail server is set up; schedule and
 *     log-received work and file the e-mail on the record;
 *   · health: repeated alerts are not raised again.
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
const { createIsolatedCompany, dropIsolatedCompany, leftoverCompanies } = await import('./helpers/isolatedCompany.js');
const { default: crmRoutes }      = await import('../modules/crm/routes/index.js');

const app = buildApp(['/api/crm', verifyToken, requireCompanyScope, crmRoutes]);

const PREFIX = 'ZZCRM';
let co;
const call = (method, path) => request(app)[method](path).set('Authorization', `Bearer ${co.token()}`);
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const tag = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

async function sweep(companyId) {
  const q = (sql) => pool.query(sql, [companyId]).catch(() => {});
  await q(`DELETE FROM quotation_items WHERE quotation_id IN (SELECT id FROM quotations WHERE company_id = $1)`);
  await q(`UPDATE commercial_proposals SET quotation_id = NULL WHERE company_id = $1`);
  await q(`UPDATE opportunities SET quotation_id = NULL, tech_proposal_id = NULL, comm_proposal_id = NULL WHERE company_id = $1`);
  await q(`DELETE FROM quotations WHERE company_id = $1`);
  await q(`DELETE FROM commercial_proposal_items WHERE commercial_proposal_id IN (SELECT id FROM commercial_proposals WHERE company_id = $1)`);
  await q(`DELETE FROM commercial_proposals WHERE company_id = $1`);
  await q(`DELETE FROM technical_proposals WHERE company_id = $1`);
  await q(`DELETE FROM crm_emails WHERE company_id = $1`);
  await q(`DELETE FROM crm_shared_mailboxes WHERE company_id = $1`);
  await q(`DELETE FROM crm_activities WHERE company_id = $1`);
  await q(`DELETE FROM opportunity_stage_history WHERE opportunity_id IN (SELECT id FROM opportunities WHERE company_id = $1)`);
  await q(`DELETE FROM opportunities WHERE company_id = $1`);
  await q(`DELETE FROM leads WHERE company_id = $1`);
  await q(`DELETE FROM contacts WHERE company_id = $1`);
  await q(`DELETE FROM customer_health_alerts WHERE company_id = $1`);
  await q(`DELETE FROM accounts WHERE company_id = $1`);
  await q(`DELETE FROM parties WHERE company_id = $1`);
}

async function customer(name) {
  const p = await one(`INSERT INTO parties (party_code, party_type, name, company_id, is_active)
                       VALUES ($1, 'Customer', $2, $3, true) RETURNING id`, [`ZZC-${tag()}`, name, co.companyId]);
  const a = await one(`SELECT id FROM accounts WHERE party_id = $1 AND deleted_at IS NULL`, [p.id]);
  return { partyId: p.id, accountId: a?.id };
}
async function deal(accountId, extra = {}) {
  return one(`INSERT INTO opportunities (opportunity_name, company_id, account_id, stage, expected_value, expected_closing_date, created_at)
              VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [extra.name || `ZZ deal ${tag()}`, co.companyId, accountId, extra.stage || 'proposal', extra.value ?? 100000,
     extra.close || null, extra.created_at || new Date()]);
}

beforeAll(async () => {
  for (const id of await leftoverCompanies(pool, PREFIX)) { await sweep(id); await dropIsolatedCompany(pool, id); }
  co = await createIsolatedCompany(pool, PREFIX);
}, 60000);

afterAll(async () => {
  if (co) { await sweep(co.companyId); await dropIsolatedCompany(pool, co.companyId); }
});

describe('One customer list', () => {
  it('a Finance customer gets its CRM account, and appears in Accounts', async () => {
    const c = await customer('ZZ Finance Only Ltd');
    expect(c.accountId).toBeTruthy();
    const r = await call('get', '/api/crm/accounts').query({ search: 'ZZ Finance Only' });
    expect(r.status).toBe(200);
    expect(r.body.accounts.map(a => a.id)).toContain(c.accountId);
  });

  it('a supplier does not become a CRM customer', async () => {
    const p = await one(`INSERT INTO parties (party_code, party_type, name, company_id, is_active)
                         VALUES ($1, 'Supplier', 'ZZ Supplier Only', $2, true) RETURNING id`, [`ZZS-${tag()}`, co.companyId]);
    expect(await one(`SELECT id FROM accounts WHERE party_id = $1`, [p.id])).toBeUndefined();
  });

  it('renaming in CRM renames the Finance customer', async () => {
    const c = await customer('ZZ Old Name Pvt');
    const r = await call('put', `/api/crm/accounts/${c.accountId}`).send({ name: 'ZZ New Name Pvt', account_type: 'Customer' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await one(`SELECT name FROM parties WHERE id = $1`, [c.partyId])).name).toBe('ZZ New Name Pvt');
  });

  it('a customer with sales orders cannot be removed from CRM', async () => {
    const c = await customer('ZZ Has Orders');
    await pool.query(`INSERT INTO sales_orders (order_number, company_id, customer_id, customer_name, order_date, total_amount, order_status)
                      VALUES ($1, $2, $3, 'ZZ Has Orders', CURRENT_DATE, 10, 'confirmed')`, [`ZZSO-${tag()}`, co.companyId, c.partyId]);
    const r = await call('delete', `/api/crm/accounts/${c.accountId}`);
    expect(r.status).toBe(409);
    await pool.query(`DELETE FROM sales_orders WHERE customer_id = $1`, [c.partyId]);
  });
});

describe('Activities', () => {
  it('fills the customer from the deal, clears a field, refuses an unknown type, lists due follow-ups', async () => {
    const c = await customer('ZZ Activity Co');
    const d = await deal(c.accountId);
    const a = await call('post', '/api/crm/activities').send({
      activity_type: 'call', subject: 'ZZ call', description: 'to clear', opportunity_id: d.id,
      status: 'planned', next_followup_date: '2020-01-01',
    });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(a.body.account_id).toBe(c.accountId);
    const cleared = await call('put', `/api/crm/activities/${a.body.id}`).send({ description: '' });
    expect(cleared.body.description).toBeNull();
    expect((await call('post', '/api/crm/activities').send({ activity_type: 'Standard' })).status).toBe(400);
    const found = await call('get', '/api/crm/activities').query({ search: 'ZZ call' });
    expect(found.status, JSON.stringify(found.body)).toBe(200);
    expect(found.body.activities.map(x => x.id)).toContain(a.body.id);
    const due = await call('get', '/api/crm/activities').query({ due: 'due' });
    expect(due.body.activities.map(x => x.id)).toContain(a.body.id);
    expect(due.body.total).toBeGreaterThan(0);
  });

  it('refuses a deal from another company', async () => {
    const r = await call('post', '/api/crm/activities').send({ activity_type: 'note', opportunity_id: 2147480000 });
    expect(r.status).toBe(400);
  });
});

describe('Enquiries', () => {
  it('warns about a duplicate company and keeps a picked customer through conversion', async () => {
    const c = await customer('ZZ Repeat Buyer');
    const first = await call('post', '/api/crm/leads').send({ company_name: 'ZZ Repeat Buyer', contact_person: 'A', account_id: c.accountId, lead_source: 'Website' });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.account_id).toBe(c.accountId);
    const dup = await call('get', '/api/crm/leads/duplicate-check').query({ name: 'ZZ Repeat Buyer' });
    expect(dup.body.leads.length).toBeGreaterThan(0);
    expect(dup.body.accounts.map(a => a.id)).toContain(c.accountId);
    const conv = await call('post', `/api/crm/leads/${first.body.id}/convert`).send({
      opportunity_name: 'ZZ converted', expected_value: 5000, expected_closing_date: '2030-01-01',
    });
    expect(conv.status, JSON.stringify(conv.body)).toBeLessThan(300);
    const opp = await one(`SELECT account_id FROM opportunities WHERE lead_id = $1`, [first.body.id]);
    expect(opp.account_id).toBe(c.accountId);
  });
});

describe('Dashboard', () => {
  it('counts an open deal created years ago in the open pipeline and overdue', async () => {
    const c = await customer('ZZ Old Deal Co');
    await deal(c.accountId, { value: 777000, close: '2021-01-01', created_at: '2020-06-01' });
    const r = await call('get', '/api/crm/analytics/lead-dashboard');
    expect(r.status).toBe(200);
    expect(r.body.kpis.pipeline_value).toBeGreaterThanOrEqual(777000);
    expect(Number(r.body.kpis.overdue)).toBeGreaterThanOrEqual(1);
  });
});

describe('Proposals', () => {
  it('runs draft → submit → reject → revise → approve → quotation, once', async () => {
    const c = await customer('ZZ Proposal Co');
    const d = await deal(c.accountId);
    const tp = await call('post', '/api/crm/technical-proposals').send({ title: 'ZZ TP', opportunity_id: d.id });
    expect(tp.status, JSON.stringify(tp.body)).toBe(201);
    expect(tp.body.proposal_number).toMatch(/^TP-\d{4,}$/);
    expect(tp.body.account_id).toBe(c.accountId);

    const cp = await call('post', '/api/crm/commercial-proposals').send({
      title: 'ZZ CP', opportunity_id: d.id, technical_proposal_id: tp.body.id,
      equipment_cost: 100000, contingency_pct: 10, tax_percentage: 18,
      items: [{ description: 'Panel', quantity: 2, rate: 5000, tax_pct: 18 }],
    });
    expect(cp.status, JSON.stringify(cp.body)).toBe(201);
    expect(Number(cp.body.total_amount)).toBeCloseTo((100000 + 10000) * 1.1 * 1.18, 2);

    expect((await call('post', `/api/crm/commercial-proposals/${cp.body.id}/create-quotation`)).status).toBe(409);
    expect((await call('post', `/api/crm/commercial-proposals/${cp.body.id}/submit`)).status).toBe(200);
    expect((await call('put', `/api/crm/commercial-proposals/${cp.body.id}`).send({ title: 'x' })).status).toBe(409);
    expect((await call('post', `/api/crm/commercial-proposals/${cp.body.id}/reject`).send({})).status).toBe(400);
    expect((await call('post', `/api/crm/commercial-proposals/${cp.body.id}/reject`).send({ reason: 'price' })).status).toBe(200);

    const rev = await call('post', `/api/crm/commercial-proposals/${cp.body.id}/revise`);
    expect(rev.status, JSON.stringify(rev.body)).toBe(201);
    expect(rev.body.title).toBe('ZZ CP');
    expect(rev.body.revision).toBe(2);
    const revFull = await call('get', `/api/crm/commercial-proposals/${rev.body.id}`);
    expect(revFull.body.items).toHaveLength(1);

    await call('post', `/api/crm/commercial-proposals/${rev.body.id}/submit`);
    expect((await call('post', `/api/crm/commercial-proposals/${rev.body.id}/approve`)).status).toBe(200);
    const q = await call('post', `/api/crm/commercial-proposals/${rev.body.id}/create-quotation`);
    expect(q.status, JSON.stringify(q.body)).toBe(201);
    expect(q.body.quotation.customer_id).toBe(c.partyId);
    expect(Number(q.body.quotation.total_amount)).toBeCloseTo(Number(cp.body.total_amount), 0);
    expect((await call('post', `/api/crm/commercial-proposals/${rev.body.id}/create-quotation`)).status).toBe(409);
    expect((await call('delete', `/api/crm/commercial-proposals/${rev.body.id}`)).status).toBe(409);
  });
});

describe('CRM Email', () => {
  it('never reports sent without a mail server; schedules; files received mail on the record', async () => {
    const c = await customer('ZZ Mail Co');
    const d = await deal(c.accountId);
    const prevHost = process.env.SMTP_HOST; delete process.env.SMTP_HOST;
    try {
      const s = await call('post', '/api/crm/emails').send({ action: 'send', to_emails: ['buyer@example.com'], subject: 'ZZ hi', body_html: '<p>x</p>', opportunity_id: d.id });
      expect(s.status, JSON.stringify(s.body)).toBe(201);
      expect(s.body.data.status).toBe('failed');
      expect(s.body.send_error).toBeTruthy();
      expect(s.body.data.crm_account_id).toBe(c.accountId);
    } finally { if (prevHost !== undefined) process.env.SMTP_HOST = prevHost; }

    const later = new Date(Date.now() + 3600e3).toISOString();
    const sch = await call('post', '/api/crm/emails').send({ action: 'schedule', to_emails: 'buyer@example.com', subject: 'ZZ later', scheduled_at: later, opportunity_id: d.id });
    expect(sch.body.data.status).toBe('scheduled');
    expect((await call('post', '/api/crm/emails').send({ action: 'send', to_emails: 'not-an-address', subject: 'x' })).status).toBe(400);

    const rec = await call('post', '/api/crm/emails/log-received').send({ from_email: 'buyer@example.com', subject: 'ZZ reply', opportunity_id: d.id });
    expect(rec.status, JSON.stringify(rec.body)).toBe(201);
    const act = await one(`SELECT activity_type, account_id FROM crm_activities WHERE opportunity_id = $1 AND activity_type = 'email'`, [d.id]);
    expect(act.account_id).toBe(c.accountId);

    expect((await call('post', '/api/crm/email-accounts/connect-smtp').send({})).status).toBe(410);
  });
});

// ── Shared mailboxes (info@ / sales@ / enquiry@) ────────────────────────────
const { fileIncoming } = await import('../modules/crm/services/sharedMailbox.service.js');

describe('Shared mailboxes', () => {
  let mb;
  it('connects a company address; the password is never sent back; one reply-to address', async () => {
    const r = await call('post', '/api/crm/shared-mailboxes').send({
      address: `sales-${tag()}@zz-crm.test`, imap_host: 'imap.zz-crm.test', password: 'secret', is_reply_to: true, new_sender_action: 'review',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.has_password).toBe(true);
    expect(JSON.stringify(r.body)).not.toContain('secret');
    mb = (await pool.query(`SELECT * FROM crm_shared_mailboxes WHERE id = $1`, [r.body.data.id])).rows[0];
    const r2 = await call('post', '/api/crm/shared-mailboxes').send({ address: `info-${tag()}@zz-crm.test`, imap_host: 'imap.zz-crm.test', password: 'x', is_reply_to: true });
    expect(r2.status).toBe(201);
    const list = await call('get', '/api/crm/shared-mailboxes');
    expect(list.body.data.filter(m => m.is_reply_to)).toHaveLength(1);
    expect((await call('post', '/api/crm/shared-mailboxes').send({ address: 'not-an-address', imap_host: 'x', password: 'x' })).status).toBe(400);
    // keep the first one as the mailbox under test
    await pool.query(`UPDATE crm_shared_mailboxes SET is_reply_to = false WHERE company_id = $1`, [co.companyId]);
    await pool.query(`UPDATE crm_shared_mailboxes SET is_reply_to = true WHERE id = $1`, [mb.id]);
  });

  it('a connection test to an unreachable server answers in words, not a crash', async () => {
    const r = await call('post', '/api/crm/shared-mailboxes/test').send({ imap_host: '127.0.0.1', imap_port: 1, imap_secure: false, username: 'a@b.c', password: 'x' });
    expect(r.status).toBe(200);
    expect(r.body.data.ok).toBe(false);
    expect(r.body.data.error).toMatch(/reach|server/i);
  }, 30000);

  it('files a reply on the thread, a known contact on the customer, and stores a message once', async () => {
    const c = await customer('ZZ Mailbox Customer');
    const d = await deal(c.accountId);
    // an e-mail we "sent" earlier on this deal
    await pool.query(`INSERT INTO crm_emails (company_id, direction, status, subject, message_id, opportunity_id, crm_account_id, to_emails)
                      VALUES ($1,'outbound','sent','ZZ quote','<zz-out-1@pulse>',$2,$3,'[]')`, [co.companyId, d.id, c.accountId]);
    const reply = await fileIncoming(mb, { messageId: `<zz-in-${tag()}@cust>`, inReplyTo: '<zz-out-1@pulse>', from: { address: 'someone@unknown.zz' }, subject: 'Re: ZZ quote', text: 'ok' });
    expect(reply.review_status).toBe('filed');
    const row = await one(`SELECT opportunity_id, crm_account_id FROM crm_emails WHERE id = $1`, [reply.id]);
    expect(row.opportunity_id).toBe(d.id);
    expect(row.crm_account_id).toBe(c.accountId);
    expect(await one(`SELECT id FROM crm_activities WHERE opportunity_id = $1 AND activity_type = 'email'`, [d.id])).toBeTruthy();

    await pool.query(`INSERT INTO contacts (first_name, last_name, full_name, email, account_id, company_id) VALUES ('ZZ','Buyer','ZZ Buyer','buyer@zzcust.test',$1,$2)`, [c.accountId, co.companyId]);
    const mid = `<zz-c-${tag()}@cust>`;
    const byContact = await fileIncoming(mb, { messageId: mid, from: { address: 'Buyer@ZZcust.test', name: 'ZZ Buyer' }, subject: 'Need a quote' });
    expect(byContact.review_status).toBe('filed');
    expect((await one(`SELECT crm_account_id FROM crm_emails WHERE id = $1`, [byContact.id])).crm_account_id).toBe(c.accountId);
    expect((await fileIncoming(mb, { messageId: mid, from: { address: 'buyer@zzcust.test' }, subject: 'Need a quote' })).stored).toBe(false);
    expect((await fileIncoming(mb, { messageId: `<zz-own-${tag()}>`, from: { address: mb.address }, subject: 'own copy' })).stored).toBe(false);
  });

  it('new senders wait in To review — or become enquiries — but auto-replies never do', async () => {
    const waiting = await fileIncoming(mb, { messageId: `<zz-n-${tag()}>`, from: { address: 'new@prospect-zz.test', name: 'New Person' }, subject: 'Enquiry for panels' });
    expect(waiting.review_status).toBe('to_review');
    const auto = { ...mb, new_sender_action: 'enquiry' };
    const made = await fileIncoming(auto, { messageId: `<zz-e-${tag()}>`, from: { address: 'ravi@acmepower-zz.test', name: 'Ravi' }, subject: 'RFQ: 2 transformers' });
    expect(made.review_status).toBe('enquiry_created');
    const lead = await one(`SELECT l.company_name, l.email, l.lead_source FROM crm_emails e JOIN leads l ON l.id = e.lead_id WHERE e.id = $1`, [made.id]);
    expect(lead.email).toBe('ravi@acmepower-zz.test');
    expect(lead.lead_source).toBe('Email');
    const ooo = await fileIncoming(auto, { messageId: `<zz-o-${tag()}>`, from: { address: 'x@other-zz.test' }, subject: 'Out of office: back Monday' });
    expect(ooo.review_status).toBe('to_review');

    // To review → make an enquiry / file / ignore
    const list = await call('get', '/api/crm/emails').query({ folder: 'review' });
    expect(list.body.data.map(e => e.id)).toContain(waiting.id);
    expect(list.body.counts.review).toBeGreaterThanOrEqual(2);
    const enq = await call('post', `/api/crm/emails/${waiting.id}/create-enquiry`);
    expect(enq.status, JSON.stringify(enq.body)).toBe(201);
    expect((await call('post', `/api/crm/emails/${waiting.id}/create-enquiry`)).status).toBe(409);
    const ig = await call('post', `/api/crm/emails/${ooo.id}/ignore`);
    expect(ig.status).toBe(200);
    const after = await call('get', '/api/crm/emails').query({ folder: 'review' });
    expect(after.body.data.map(e => e.id)).not.toContain(ooo.id);
  });
});

describe('Shared mailboxes — Sent folder', () => {
  it('keeps mail sent to customers, skips everyone else, and never doubles a Pulse-sent e-mail', async () => {
    const { fileOutgoing } = await import('../modules/crm/services/sharedMailbox.service.js');
    const mb = await one(`INSERT INTO crm_shared_mailboxes (company_id, address, imap_host, username, is_active)
                          VALUES ($1, $2, 'imap.zz-crm.test', 'u', false) RETURNING *`, [co.companyId, `info-sent-${tag()}@zz-crm.test`]);
    const c = await customer('ZZ Sent Folder Co');
    await pool.query(`INSERT INTO contacts (first_name, last_name, full_name, email, account_id, company_id)
                      VALUES ('ZZ','Sent','ZZ Sent','sent.buyer@zzsent.test',$1,$2)`, [c.accountId, co.companyId]);

    const kept = await fileOutgoing(mb, { messageId: `<zz-s-${tag()}@manifest>`, from: { address: mb.address, name: 'Sales team' },
      to: ['Sent.Buyer@zzsent.test'], subject: 'Our offer', text: 'Please find our offer' });
    expect(kept.stored).toBe(true);
    const row = await one(`SELECT direction, status, crm_account_id FROM crm_emails WHERE id = $1`, [kept.id]);
    expect(row).toMatchObject({ direction: 'outbound', status: 'sent', crm_account_id: c.accountId });

    const vendor = await fileOutgoing(mb, { messageId: `<zz-v-${tag()}@manifest>`, from: { address: mb.address }, to: ['accounts@some-vendor.test'], subject: 'PO query' });
    expect(vendor).toMatchObject({ stored: false, skipped: 'not a customer' });

    const pulseId = `<zz-pulse-${tag()}@manifest>`;
    await pool.query(`INSERT INTO crm_emails (company_id, direction, status, subject, message_id, crm_account_id, to_emails)
                      VALUES ($1,'outbound','sent','From Pulse',$2,$3,'["sent.buyer@zzsent.test"]')`, [co.companyId, pulseId, c.accountId]);
    const copy = await fileOutgoing(mb, { messageId: pulseId, from: { address: mb.address }, to: ['sent.buyer@zzsent.test'], subject: 'From Pulse' });
    expect(copy).toMatchObject({ stored: false, skipped: 'duplicate' });
  });
});
