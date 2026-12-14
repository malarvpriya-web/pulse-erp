/**
 * 20261210000004 — Procurement fix-all (10 Dec 26).
 *
 * 1. vendor_risk_assessments: all 736 rows pointed at vendors that no longer
 *    exist (ids 514–603, deleted by an earlier cleanup; the table had no FK, so
 *    nothing removed them). Saved to backups/vendor_risk_assessments_orphans_
 *    2026-12-10.json, deleted, and an FK ON DELETE CASCADE added so it cannot
 *    happen again. vendor_health_scores: same, 1 orphan.
 * 2. Purchase-order amendments: purchase_orders.revision_no + a
 *    purchase_order_revisions table holding a full snapshot of the order as it
 *    stood before each amendment (who, when, why).
 * 3. Rate contracts: agreed price per vendor + item for a validity period, with
 *    optional quantity cap. PO lines can reference the contract they used.
 * 4. Recompute vendor_scorecards.overall_score / risk_rating with the one
 *    weighted formula (30/25/15/10/10/10 over the scored dimensions).
 */
import fs from 'fs';
import path from 'path';

const BACKUP = path.resolve(process.cwd(), 'backups', 'vendor_risk_assessments_orphans_2026-12-10.json');

export async function up(knex) {
  // ── 1. Orphans ─────────────────────────────────────────────────────────────
  const orphans = (await knex.raw(`
    SELECT r.* FROM vendor_risk_assessments r
     WHERE NOT EXISTS (SELECT 1 FROM vendors v WHERE v.id = r.vendor_id)`)).rows;
  const healthOrphans = (await knex.raw(`
    SELECT h.* FROM vendor_health_scores h
     WHERE NOT EXISTS (SELECT 1 FROM vendors v WHERE v.id = h.vendor_id)`)).rows;
  if ((orphans.length || healthOrphans.length) && !fs.existsSync(BACKUP)) {
    fs.mkdirSync(path.dirname(BACKUP), { recursive: true });
    fs.writeFileSync(BACKUP, JSON.stringify({ vendor_risk_assessments: orphans, vendor_health_scores: healthOrphans }, null, 2));
  }
  await knex.raw(`DELETE FROM vendor_risk_assessments r WHERE NOT EXISTS (SELECT 1 FROM vendors v WHERE v.id = r.vendor_id)`);
  await knex.raw(`DELETE FROM vendor_health_scores h WHERE NOT EXISTS (SELECT 1 FROM vendors v WHERE v.id = h.vendor_id)`);
  await knex.raw(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'vendor_risk_assessments_vendor_fk') THEN
        ALTER TABLE vendor_risk_assessments
          ADD CONSTRAINT vendor_risk_assessments_vendor_fk
          FOREIGN KEY (vendor_id) REFERENCES vendors(id) ON DELETE CASCADE;
      END IF;
    END $$;`);

  // ── 2. PO revisions ────────────────────────────────────────────────────────
  await knex.raw(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS revision_no INTEGER NOT NULL DEFAULT 0`);
  await knex.raw(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS last_amended_at TIMESTAMPTZ`);
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS purchase_order_revisions (
      id           SERIAL PRIMARY KEY,
      po_id        INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
      company_id   INTEGER,
      revision_no  INTEGER NOT NULL,
      snapshot     JSONB NOT NULL,
      changes      JSONB,
      reason       TEXT NOT NULL,
      amended_by   INTEGER,
      amended_by_name TEXT,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (po_id, revision_no)
    )`);

  // ── 3. Rate contracts ──────────────────────────────────────────────────────
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS rate_contracts (
      id              SERIAL PRIMARY KEY,
      company_id      INTEGER,
      contract_number VARCHAR(40) NOT NULL,
      vendor_id       INTEGER NOT NULL REFERENCES vendors(id) ON DELETE CASCADE,
      item_id         INTEGER NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
      rate            NUMERIC(14,2) NOT NULL CHECK (rate > 0),
      tax_rate        NUMERIC(5,2) NOT NULL DEFAULT 18,
      currency        VARCHAR(3) NOT NULL DEFAULT 'INR',
      valid_from      DATE NOT NULL,
      valid_to        DATE NOT NULL,
      max_qty         NUMERIC(14,3),
      min_order_qty   NUMERIC(14,3),
      lead_time_days  INTEGER,
      payment_terms   TEXT,
      notes           TEXT,
      status          VARCHAR(20) NOT NULL DEFAULT 'draft',
      created_by      INTEGER,
      approved_by     INTEGER,
      approved_at     TIMESTAMPTZ,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      deleted_at      TIMESTAMPTZ,
      CHECK (valid_to >= valid_from),
      CHECK (status IN ('draft','active','cancelled'))
    )`);
  await knex.raw(`CREATE UNIQUE INDEX IF NOT EXISTS rate_contracts_number_uq ON rate_contracts (company_id, contract_number)`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS rate_contracts_lookup_idx ON rate_contracts (vendor_id, item_id, status)`);
  await knex.raw(`ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS rate_contract_id INTEGER REFERENCES rate_contracts(id) ON DELETE SET NULL`);

  // ── 4. One scorecard formula ──────────────────────────────────────────────
  await knex.raw(`
    UPDATE vendor_scorecards s SET
      overall_score = x.overall,
      risk_rating = CASE WHEN x.overall >= 80 THEN 'Low' WHEN x.overall >= 60 THEN 'Medium' ELSE 'High' END
    FROM (
      SELECT id, ROUND((
          COALESCE(quality_score*30,0) + COALESCE(delivery_score*25,0) + COALESCE(cost_score*15,0)
        + COALESCE(support_score*10,0) + COALESCE(compliance_score*10,0) + COALESCE(documentation_score*10,0)
        ) / NULLIF(
          (CASE WHEN quality_score IS NULL THEN 0 ELSE 30 END) + (CASE WHEN delivery_score IS NULL THEN 0 ELSE 25 END)
        + (CASE WHEN cost_score IS NULL THEN 0 ELSE 15 END) + (CASE WHEN support_score IS NULL THEN 0 ELSE 10 END)
        + (CASE WHEN compliance_score IS NULL THEN 0 ELSE 10 END) + (CASE WHEN documentation_score IS NULL THEN 0 ELSE 10 END), 0)
        , 2) AS overall
      FROM vendor_scorecards
    ) x
    WHERE x.id = s.id AND x.overall IS NOT NULL`);
}

export async function down(knex) {
  await knex.raw(`ALTER TABLE purchase_order_items DROP COLUMN IF EXISTS rate_contract_id`);
  await knex.raw(`DROP TABLE IF EXISTS rate_contracts`);
  await knex.raw(`DROP TABLE IF EXISTS purchase_order_revisions`);
  await knex.raw(`ALTER TABLE purchase_orders DROP COLUMN IF EXISTS last_amended_at`);
  await knex.raw(`ALTER TABLE purchase_orders DROP COLUMN IF EXISTS revision_no`);
  await knex.raw(`ALTER TABLE vendor_risk_assessments DROP CONSTRAINT IF EXISTS vendor_risk_assessments_vendor_fk`);
  // Orphan rows are not restored: they referenced vendors that do not exist.
  // The JSON backup above holds them if they are ever wanted.
}
