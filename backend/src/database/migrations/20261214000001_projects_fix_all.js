/**
 * Projects module check — fix-all (14 Dec 26).
 *
 * 1. projects.account_id — the customer is picked from the one customer list
 *    (accounts) instead of typed. customer_name stays as the display copy and is
 *    re-written from the account on save. Backfilled from the linked
 *    opportunity, then by exact (normalised) name within the company.
 * 2. invoices.project_id — so project billing links back to the project
 *    (purchase_requests, purchase_orders, production_orders and sales_orders
 *    already carry project_id). Backfilled from the milestone that raised the
 *    invoice and from its sales order's project.
 * 3. Dead twin tables renamed *_retired_20261214 (seed rows only; every reader
 *    now uses the real table):
 *      project_tasks      → tasks               (Gantt moved 08-11)
 *      project_warranties → warranty_registrations
 *      project_cost_lines → project_cost_transactions (Financials → Transactions)
 * 4. project_cost_summary rows are recalculated by the app (definition changed:
 *    revenue = contract + AMC, cost includes manual lines) — the data script
 *    scripts/projects_fix_all_2026-12-14.mjs does that, not this migration.
 */

const RETIRE = ['project_tasks', 'project_warranties', 'project_cost_lines'];
const SUFFIX = '_retired_20261214';

export async function up(knex) {
  // ── 1. customer link ──────────────────────────────────────────────────────
  await knex.raw(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS account_id INT`);
  await knex.raw(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'projects_account_id_fkey') THEN
        ALTER TABLE projects ADD CONSTRAINT projects_account_id_fkey
          FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE SET NULL;
      END IF;
    END $$`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_projects_account_id ON projects(account_id)`);
  await knex.raw(`
    UPDATE projects p SET account_id = o.account_id
      FROM opportunities o
     WHERE p.opportunity_id = o.id AND p.account_id IS NULL AND o.account_id IS NOT NULL`);
  await knex.raw(`
    UPDATE projects p SET account_id = a.id
      FROM accounts a
     WHERE p.account_id IS NULL AND a.deleted_at IS NULL
       AND a.company_id IS NOT DISTINCT FROM p.company_id
       AND LOWER(TRIM(COALESCE(NULLIF(a.account_name,''), a.name))) = LOWER(TRIM(COALESCE(p.customer_name, p.client_name)))
       AND NOT EXISTS (
         SELECT 1 FROM accounts a2
          WHERE a2.id <> a.id AND a2.deleted_at IS NULL
            AND a2.company_id IS NOT DISTINCT FROM p.company_id
            AND LOWER(TRIM(COALESCE(NULLIF(a2.account_name,''), a2.name))) = LOWER(TRIM(COALESCE(p.customer_name, p.client_name))))`);

  // ── 2. project link on invoices ───────────────────────────────────────────
  for (const t of ['invoices']) {
    await knex.raw(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS project_id INT`);
    await knex.raw(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = '${t}_project_id_fkey') THEN
          ALTER TABLE ${t} ADD CONSTRAINT ${t}_project_id_fkey
            FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL;
        END IF;
      END $$`);
    await knex.raw(`CREATE INDEX IF NOT EXISTS idx_${t}_project_id ON ${t}(project_id)`);
  }
  await knex.raw(`
    UPDATE invoices i SET project_id = pm.project_id
      FROM project_milestones pm
     WHERE pm.invoice_id = i.id AND i.project_id IS NULL
       AND EXISTS (SELECT 1 FROM projects p WHERE p.id = pm.project_id)`);
  await knex.raw(`
    UPDATE invoices i SET project_id = so.project_id
      FROM sales_orders so
     WHERE i.sales_order_id = so.id AND i.project_id IS NULL AND so.project_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM projects p WHERE p.id = so.project_id)`);

  // ── 3. retire dead twin tables ────────────────────────────────────────────
  for (const t of RETIRE) {
    await knex.raw(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE c.relname = '${t}' AND c.relkind = 'r' AND n.nspname = 'public')
           AND NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = '${t}${SUFFIX}') THEN
          ALTER TABLE ${t} RENAME TO ${t}${SUFFIX};
        END IF;
      END $$`);
  }
}

export async function down(knex) {
  for (const t of RETIRE) {
    await knex.raw(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_class WHERE relname = '${t}${SUFFIX}')
           AND NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = '${t}') THEN
          ALTER TABLE ${t}${SUFFIX} RENAME TO ${t};
        END IF;
      END $$`);
  }
  await knex.raw(`ALTER TABLE invoices DROP COLUMN IF EXISTS project_id`);
  await knex.raw(`ALTER TABLE projects DROP COLUMN IF EXISTS account_id`);
}
