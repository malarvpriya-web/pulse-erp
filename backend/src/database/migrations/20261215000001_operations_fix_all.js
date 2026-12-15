/**
 * 20261215000001_operations_fix_all.js
 *
 * Operations module fix-all (owner, 15 Dec 26).
 *
 * ONE commissioning record and ONE AMC register:
 *   - commissioning_workflows (Service Desk: check-in → checklist → readings →
 *     customer sign-off → certificate → warranty) is THE commissioning record.
 *     It gains what only the retired Operations copy had: the sales order,
 *     the customer (accounts), the lifecycle, commissioning + travel cost (they
 *     feed the project cost engine) and punch points.
 *     commissioning_reports (5 SEED rows on deleted test projects, no screen
 *     other than the retired one) is renamed *_retired_20261215.
 *   - amc_contracts (visits, invoices, renewals; tickets link to it) is THE AMC
 *     register. service_contracts (5 seed rows, free-text customer) is renamed
 *     *_retired_20261215.
 *
 * Customer link: amc_contracts and warranty_registrations had no customer
 * column at all (AMC) or free text only (warranty). Both gain account_id
 * (the customer master, same as projects.account_id), backfilled from the
 * project, then the sales order's party, then an exact name match.
 */
const ADD = [
  ['commissioning_workflows', 'sales_order_id',        'integer REFERENCES sales_orders(id) ON DELETE SET NULL'],
  ['commissioning_workflows', 'account_id',            'integer REFERENCES accounts(id) ON DELETE SET NULL'],
  ['commissioning_workflows', 'lifecycle_instance_id', 'integer REFERENCES lifecycle_instances(id) ON DELETE SET NULL'],
  ['commissioning_workflows', 'commissioning_cost',    'numeric(14,2)'],
  ['commissioning_workflows', 'travel_cost',           'numeric(14,2)'],
  ['commissioning_workflows', 'punch_points',          `jsonb NOT NULL DEFAULT '[]'::jsonb`],
  ['amc_contracts',           'account_id',            'integer REFERENCES accounts(id) ON DELETE SET NULL'],
  ['warranty_registrations',  'account_id',            'integer REFERENCES accounts(id) ON DELETE SET NULL'],
];

const RETIRE = [
  ['commissioning_reports', 'commissioning_reports_retired_20261215'],
  ['service_contracts',     'service_contracts_retired_20261215'],
];

async function tableExists(knex, name) {
  const { rows } = await knex.raw(`SELECT to_regclass($1) AS t`, [`public.${name}`]);
  return !!rows[0].t;
}

export async function up(knex) {
  for (const [table, col, type] of ADD) {
    await knex.raw(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${col} ${type}`);
  }
  await knex.raw(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_cw_costs_nonneg') THEN
      ALTER TABLE commissioning_workflows ADD CONSTRAINT chk_cw_costs_nonneg
        CHECK ((commissioning_cost IS NULL OR commissioning_cost >= 0) AND (travel_cost IS NULL OR travel_cost >= 0));
    END IF; END $$`);
  for (const t of ['commissioning_workflows', 'amc_contracts', 'warranty_registrations']) {
    await knex.raw(`CREATE INDEX IF NOT EXISTS idx_${t}_account ON ${t}(account_id)`);
  }
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_commissioning_workflows_project ON commissioning_workflows(project_id)`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_commissioning_workflows_so ON commissioning_workflows(sales_order_id)`);

  // ── Backfill the customer link ────────────────────────────────────────────
  for (const t of ['commissioning_workflows', 'amc_contracts', 'warranty_registrations']) {
    // 1. the project's customer
    await knex.raw(`UPDATE ${t} x SET account_id = p.account_id
                      FROM projects p
                     WHERE x.account_id IS NULL AND x.project_id = p.id AND p.account_id IS NOT NULL`);
  }
  for (const t of ['amc_contracts', 'warranty_registrations']) {
    // 2. the sales order's party → its account
    await knex.raw(`UPDATE ${t} x SET account_id = a.id
                      FROM sales_orders so JOIN accounts a ON a.party_id = so.customer_id AND a.deleted_at IS NULL
                     WHERE x.account_id IS NULL AND x.sales_order_id = so.id`);
  }
  // 3. exact name match within the company (free-text customer_name)
  for (const t of ['commissioning_workflows', 'warranty_registrations']) {
    await knex.raw(`UPDATE ${t} x SET account_id = a.id
                      FROM accounts a
                     WHERE x.account_id IS NULL AND a.deleted_at IS NULL
                       AND a.company_id IS NOT DISTINCT FROM x.company_id
                       AND LOWER(TRIM(COALESCE(a.account_name, a.name))) = LOWER(TRIM(x.customer_name))`);
  }

  for (const [from, to] of RETIRE) {
    if (await tableExists(knex, from) && !(await tableExists(knex, to))) {
      await knex.raw(`ALTER TABLE ${from} RENAME TO ${to}`);
    }
  }

  await knex.raw(`COMMENT ON COLUMN commissioning_workflows.commissioning_cost IS 'Cost of commissioning this job. Feeds the project cost engine (projectCostRollup). NULL = not recorded.'`);
  await knex.raw(`COMMENT ON COLUMN commissioning_workflows.travel_cost IS 'Travel cost for this commissioning job. Feeds the project cost engine. NULL = not recorded.'`);
  await knex.raw(`COMMENT ON COLUMN amc_contracts.account_id IS 'The customer (accounts). The one AMC register since 15 Dec 26.'`);
}

export async function down(knex) {
  for (const [from, to] of RETIRE) {
    if (await tableExists(knex, to) && !(await tableExists(knex, from))) {
      await knex.raw(`ALTER TABLE ${to} RENAME TO ${from}`);
    }
  }
  await knex.raw(`ALTER TABLE commissioning_workflows DROP CONSTRAINT IF EXISTS chk_cw_costs_nonneg`);
  for (const [table, col] of ADD) {
    await knex.raw(`ALTER TABLE ${table} DROP COLUMN IF EXISTS ${col}`);
  }
}
