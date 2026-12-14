/**
 * 20261210000005 — Inventory: department stores with access, scoped transfers (10 Dec 26).
 *
 * Owner decision: Admin and SCM (procurement) stores are the main ones, R&D and
 * others are added when asked for, and each department works its own store.
 *
 * 1. warehouses.department_id → master_departments. The old free-text
 *    `department` tag (admin / service / rnd / production / general) stays — the
 *    Stores Cost Analysis groups by it — and is backfilled into the FK where a
 *    department of that name exists. 'general' (Main Warehouse) stays NULL =
 *    a common store anyone with inventory access may use.
 * 2. warehouse_members: users given a store outside their own department
 *    (R&D borrowing the SCM store, a keeper running two stores…).
 * 3. warehouse_transfers.company_id: the transfer list read every company's
 *    transfers (open since the 11-03 audit, stage 5C). Backfilled from the
 *    source store.
 */
const TAG_TO_DEPARTMENT = [
  ['admin',      ['Administration', 'Admin']],
  ['service',    ['Service']],
  ['rnd',        ['R & D', 'R&D', 'Research & Development']],
  ['production', ['Production']],
  ['scm',        ['Procurement', 'SCM', 'Supply Chain']],
  ['procurement',['Procurement']],
];

export async function up(knex) {
  // ── 1. department_id on stores ────────────────────────────────────────────
  await knex.raw(`
    ALTER TABLE warehouses
      ADD COLUMN IF NOT EXISTS department_id INTEGER REFERENCES master_departments(id)`);
  for (const [tag, names] of TAG_TO_DEPARTMENT) {
    await knex.raw(`
      UPDATE warehouses w
         SET department_id = md.id
        FROM (SELECT id FROM master_departments
               WHERE LOWER(name) = ANY($1::text[]) ORDER BY is_active DESC, id LIMIT 1) md
       WHERE LOWER(w.department) = $2 AND w.department_id IS NULL`,
      [names.map(n => n.toLowerCase()), tag]);
  }

  // ── 2. store members ──────────────────────────────────────────────────────
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS warehouse_members (
      id           SERIAL PRIMARY KEY,
      company_id   INTEGER REFERENCES companies(id),
      warehouse_id INTEGER NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
      user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_by   INTEGER,
      UNIQUE (warehouse_id, user_id)
    )`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_warehouse_members_user ON warehouse_members(user_id)`);

  // ── 3. transfers carry their company ──────────────────────────────────────
  await knex.raw(`ALTER TABLE warehouse_transfers ADD COLUMN IF NOT EXISTS company_id INTEGER REFERENCES companies(id)`);
  await knex.raw(`
    UPDATE warehouse_transfers t SET company_id = w.company_id
      FROM warehouses w WHERE w.id = t.from_warehouse_id AND t.company_id IS NULL`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_warehouse_transfers_company ON warehouse_transfers(company_id)`);
}

export async function down(knex) {
  await knex.raw(`DROP INDEX IF EXISTS idx_warehouse_transfers_company`);
  await knex.raw(`ALTER TABLE warehouse_transfers DROP COLUMN IF EXISTS company_id`);
  await knex.raw(`DROP TABLE IF EXISTS warehouse_members`);
  await knex.raw(`ALTER TABLE warehouses DROP COLUMN IF EXISTS department_id`);
}
