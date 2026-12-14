/**
 * 20261209000050 — Sales module fix-all (9 Dec 26, owner: "fix all").
 *
 * 1. Discount / price approvals carry WHO asked and WHO decided as user ids, so
 *    the Approval Center can list them (My Requests / History) and the decide
 *    endpoint can refuse self-approval. Status limited to pending/approved/rejected.
 * 2. quotations.reject_reason — "Reject" now asks why.
 * 3. One commission entry per order (unique), status vocabulary pinned.
 * 4. Seeded sample rows rewritten into the values the forms offer — they were
 *    invisible (targets: period type "Standard-SEED10582"), mislabelled
 *    (commission plan type "Primary" shown as "₹0 flat"), or wrong (a partner
 *    in Bengaluru, state Tamil Nadu; a 100% commission). Samples are KEPT
 *    (owner rule) — only their values change. Before-images are written to
 *    backups/sales_fix_all_2026-12-09.json.
 * 5. Deal Registration had no sample at all: two "(Sample)" registrations.
 *    Subscriptions held only QA test rows: one "(Sample)" subscription added
 *    (the QA rows are left for the owner to decide).
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
import fs from 'fs';
import path from 'path';

const BACKUP = path.resolve(process.cwd(), 'backups', 'sales_fix_all_2026-12-09.json');

async function backup(knex) {
  if (fs.existsSync(BACKUP)) return;
  const grab = async (sql) => (await knex.raw(sql)).rows;
  const data = {
    sales_targets:      await grab(`SELECT * FROM sales_targets WHERE period_type LIKE '%SEED%'`),
    commission_plans:   await grab(`SELECT * FROM commission_plans WHERE name LIKE 'SEED%'`),
    commission_entries: await grab(`SELECT * FROM commission_entries`),
    commission_payouts: await grab(`SELECT * FROM commission_payouts`),
    sales_playbooks:    await grab(`SELECT * FROM sales_playbooks WHERE name LIKE 'SEED%'`),
    sales_partners:     await grab(`SELECT * FROM sales_partners WHERE name LIKE 'SEED%'`),
    sales_documents:    await grab(`SELECT * FROM sales_documents WHERE name LIKE 'SEED%'`),
    competitors:        await grab(`SELECT * FROM competitors WHERE name LIKE 'SEED%'`),
  };
  fs.mkdirSync(path.dirname(BACKUP), { recursive: true });
  fs.writeFileSync(BACKUP, JSON.stringify(data, null, 2));
}

export async function up(knex) {
  await backup(knex);

  // 1. approvals: who asked / who decided
  await knex.raw(`
    ALTER TABLE discount_approvals
      ADD COLUMN IF NOT EXISTS requested_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS decided_by_user_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS decided_at           TIMESTAMPTZ`);
  await knex.raw(`
    UPDATE discount_approvals d SET requested_by_user_id = u.id
      FROM users u WHERE d.requested_by_user_id IS NULL AND LOWER(u.email) = LOWER(d.requested_by)`);
  await knex.raw(`
    UPDATE discount_approvals d SET decided_by_user_id = u.id, decided_at = COALESCE(d.approved_at, d.requested_at)
      FROM users u WHERE d.decided_by_user_id IS NULL AND d.status <> 'pending' AND LOWER(u.email) = LOWER(d.approved_by)`);
  await knex.raw(`ALTER TABLE discount_approvals DROP CONSTRAINT IF EXISTS discount_approvals_status_check`);
  await knex.raw(`ALTER TABLE discount_approvals ADD CONSTRAINT discount_approvals_status_check
                  CHECK (status IN ('pending','approved','rejected'))`);

  // 2. quotation reject reason
  await knex.raw(`ALTER TABLE quotations ADD COLUMN IF NOT EXISTS reject_reason TEXT`);

  // 3. commission vocabulary + one entry per order
  await knex.raw(`
    UPDATE commission_entries
       SET status = 'pending', commission_rate = 5, commission_amount = ROUND(sale_amount * 0.05, 2)
     WHERE status = 'active'`);
  await knex.raw(`UPDATE commission_payouts SET status = 'draft' WHERE status = 'active'`);
  await knex.raw(`ALTER TABLE commission_entries DROP CONSTRAINT IF EXISTS commission_entries_status_check`);
  await knex.raw(`ALTER TABLE commission_entries ADD CONSTRAINT commission_entries_status_check
                  CHECK (status IN ('pending','approved','paid','clawback'))`);
  await knex.raw(`ALTER TABLE commission_payouts DROP CONSTRAINT IF EXISTS commission_payouts_status_check`);
  await knex.raw(`ALTER TABLE commission_payouts ADD CONSTRAINT commission_payouts_status_check
                  CHECK (status IN ('draft','approved','paid'))`);
  await knex.raw(`CREATE UNIQUE INDEX IF NOT EXISTS uq_commission_entries_order
                  ON commission_entries (company_id, order_id) WHERE order_id IS NOT NULL`);
  await knex.raw(`
    UPDATE commission_plans
       SET plan_type = 'percentage',
           base_rate_pct = CASE plan_type WHEN 'Standard' THEN 3 WHEN 'General' THEN 4 ELSE 5 END,
           applies_to = 'all_products', product_ids = '[]'::jsonb, tiered_slabs = '[]'::jsonb
     WHERE plan_type NOT IN ('percentage','tiered','flat')`);
  await knex.raw(`ALTER TABLE commission_plans DROP CONSTRAINT IF EXISTS commission_plans_type_check`);
  await knex.raw(`ALTER TABLE commission_plans ADD CONSTRAINT commission_plans_type_check
                  CHECK (plan_type IN ('percentage','tiered','flat'))`);

  // 4. sample rows → form vocabulary
  // Targets: the 5 seeded rows become the four quarters of FY 2026-27 + April.
  await knex.raw(`
    WITH s AS (SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS n FROM sales_targets WHERE period_type LIKE '%SEED%')
    UPDATE sales_targets t
       SET period_type  = CASE WHEN s.n <= 4 THEN 'quarterly' ELSE 'monthly' END,
           period_value = CASE WHEN s.n <= 4 THEN s.n ELSE 4 END,
           period_year  = 2026,
           target_type  = 'individual',
           achieved_amount = 0, commission_earned = 0
      FROM s WHERE s.id = t.id`);
  await knex.raw(`
    WITH s AS (SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS n FROM sales_playbooks WHERE name LIKE 'SEED%')
    UPDATE sales_playbooks p
       SET applicable_stage = (ARRAY['prospecting','qualification','proposal','negotiation','closing'])[((s.n - 1) % 5) + 1],
           category         = (ARRAY['prospecting','qualification','proposal','negotiation','closing'])[((s.n - 1) % 5) + 1]
      FROM s WHERE s.id = p.id`);
  await knex.raw(`
    UPDATE sales_partners SET association_type = CASE association_type
             WHEN 'Standard' THEN 'System Integrator' WHEN 'General' THEN 'Partner'
             WHEN 'Primary'  THEN 'Distributor'       WHEN 'Routine' THEN 'Reseller' END
     WHERE association_type IN ('Standard','General','Primary','Routine')`);
  await knex.raw(`
    UPDATE sales_partners SET state = CASE city
             WHEN 'Bengaluru' THEN 'Karnataka' WHEN 'Pune' THEN 'Maharashtra'
             WHEN 'Hyderabad' THEN 'Telangana' ELSE state END,
           gstin = CASE city
             WHEN 'Bengaluru' THEN '29' || SUBSTRING(gstin FROM 3) WHEN 'Pune' THEN '27' || SUBSTRING(gstin FROM 3)
             WHEN 'Hyderabad' THEN '36' || SUBSTRING(gstin FROM 3) ELSE gstin END
     WHERE name LIKE 'SEED%'`);
  await knex.raw(`
    UPDATE sales_documents SET type = CASE type
             WHEN 'Standard' THEN 'Proposal' WHEN 'General' THEN 'Brochure'
             WHEN 'Primary'  THEN 'Contract' WHEN 'Routine' THEN 'Presentation' ELSE type END,
           file_url = CASE WHEN file_url LIKE '%example.invalid%' THEN NULL ELSE file_url END
     WHERE name LIKE 'SEED%'`);
  await knex.raw(`UPDATE competitors SET website = NULL WHERE website LIKE '%example.invalid%'`);

  // 5. samples where a page had none
  const { rows: [co] } = await knex.raw(`SELECT DISTINCT company_id FROM sales_partners WHERE name LIKE 'SEED%' ORDER BY 1 LIMIT 1`);
  if (co) {
    const cid = co.company_id;
    const { rows: partners } = await knex.raw(
      `SELECT id, name FROM sales_partners WHERE company_id = $1 AND deleted_at IS NULL ORDER BY id LIMIT 2`, [cid]);
    const { rows: has } = await knex.raw(
      `SELECT 1 FROM partner_deal_registrations WHERE company_id = $1 AND customer_name LIKE '(Sample)%' LIMIT 1`, [cid]);
    if (partners.length && !has.length) {
      const samples = [
        { p: partners[0], cust: '(Sample) Coastal Pumps Pvt Ltd', status: 'submitted', value: 850000, days: 90,
          desc: 'Panel retrofit for two pump houses', approved: false },
        { p: partners[1] || partners[0], cust: '(Sample) Deccan Water Works', status: 'approved', value: 1450000, days: 90,
          desc: 'SCADA upgrade — phase 1', approved: true },
      ];
      for (const s of samples) {
        const { rows: [r] } = await knex.raw(
          `INSERT INTO partner_deal_registrations
             (company_id, partner_id, customer_name, contact_name, region, deal_description, estimated_value,
              expected_close_date, protection_days, status, approved_at, expires_at)
           VALUES ($1,$2,$3,'Sample contact','South',$4,$5, CURRENT_DATE + 60, $6::int, $7,
                   CASE WHEN $8::boolean THEN NOW() END,
                   CASE WHEN $8::boolean THEN NOW() + make_interval(days => $6::int) END)
           RETURNING id`,
          [cid, s.p.id, s.cust, s.desc, s.value, s.days, s.status, s.approved]);
        await knex.raw(`UPDATE partner_deal_registrations SET registration_number = 'DR-' || LPAD(id::text, 5, '0') WHERE id = $1`, [r.id]);
        await knex.raw(
          `INSERT INTO partner_deal_registration_events (registration_id, company_id, event, detail)
           VALUES ($1,$2,'submitted',$3)`, [r.id, cid, `Registered for ${s.cust} by ${s.p.name} (sample)`]);
        if (s.approved) {
          await knex.raw(
            `INSERT INTO partner_deal_registration_events (registration_id, company_id, event, detail)
             VALUES ($1,$2,'approved','Sample approval')`, [r.id, cid]);
        }
      }
    }
    const { rows: subHas } = await knex.raw(
      `SELECT 1 FROM subscriptions WHERE company_id = $1 AND plan_name LIKE '(Sample)%' LIMIT 1`, [cid]);
    if (!subHas.length) {
      const { rows: [cust] } = await knex.raw(
        `SELECT id, name FROM parties WHERE company_id = $1 AND party_type IN ('Customer','Both') AND deleted_at IS NULL
          ORDER BY name LIMIT 1`, [cid]);
      await knex.raw(
        `INSERT INTO subscriptions (company_id, customer_id, customer_name, plan_name, amount, currency, billing_cycle,
                                    status, start_date, next_billing_date, auto_renew)
         VALUES ($1,$2,$3,'(Sample) Remote monitoring — annual support', 60000, 'INR', 'quarterly',
                 'active', DATE '2026-10-01', DATE '2027-01-01', true)`,
        [cid, cust?.id ?? null, cust?.name ?? '(Sample) customer']);
    }
  }
}

export async function down(knex) {
  await knex.raw(`DELETE FROM partner_deal_registration_events WHERE registration_id IN
                  (SELECT id FROM partner_deal_registrations WHERE customer_name LIKE '(Sample)%')`);
  await knex.raw(`DELETE FROM partner_deal_registrations WHERE customer_name LIKE '(Sample)%'`);
  await knex.raw(`DELETE FROM subscriptions WHERE plan_name LIKE '(Sample)%'`);
  await knex.raw(`DROP INDEX IF EXISTS uq_commission_entries_order`);
  await knex.raw(`ALTER TABLE commission_entries DROP CONSTRAINT IF EXISTS commission_entries_status_check`);
  await knex.raw(`ALTER TABLE commission_payouts DROP CONSTRAINT IF EXISTS commission_payouts_status_check`);
  await knex.raw(`ALTER TABLE commission_plans DROP CONSTRAINT IF EXISTS commission_plans_type_check`);
  await knex.raw(`ALTER TABLE discount_approvals DROP CONSTRAINT IF EXISTS discount_approvals_status_check`);
  await knex.raw(`ALTER TABLE discount_approvals DROP COLUMN IF EXISTS requested_by_user_id,
                  DROP COLUMN IF EXISTS decided_by_user_id, DROP COLUMN IF EXISTS decided_at`);
  await knex.raw(`ALTER TABLE quotations DROP COLUMN IF EXISTS reject_reason`);
  // Sample-value rewrites are restored from backups/sales_fix_all_2026-12-09.json by hand.
}
