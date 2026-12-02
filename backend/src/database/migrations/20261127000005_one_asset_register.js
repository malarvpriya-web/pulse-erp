/**
 * 20261127000005 — one asset register (27 Nov 26, finance audit step 4).
 *
 * Owner: "for each and every department, asset register … everything need to
 * be created". There were two registers holding the same machines:
 *   fixed_assets     — Finance: cost, depreciation, book value (8 rows)
 *   assets_register  — Maintenance / Asset Management (13 rows)
 * The CNC lathe, MIG welder and 3T forklift were in both, with different values.
 *
 * After this migration fixed_assets is THE register:
 *   1. it gains the columns only the other one had (manufacturer, model) plus a
 *      custodian (the employee who holds it) and legacy_register_id (the old id);
 *   2. each assets_register row is matched to its fixed asset (the 3 known
 *      duplicates) or copied in, depreciating SLM over a Schedule II life for
 *      its category, accumulated depreciation = cost − the value Maintenance held;
 *   3. maintenance_schedules / maintenance_logs / warranty_registrations are
 *      re-pointed at fixed_assets ids and their FKs moved to fixed_assets;
 *   4. assets_register is renamed assets_register_retired_20261127 and replaced
 *      by an auto-updatable VIEW of the same name over fixed_assets, so every
 *      maintenance screen and cron keeps working with no code change and every
 *      asset a maintenance user adds lands in the finance register.
 * The test row __TEST_AREG__ is dropped.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  const { rows: [isView] } = await knex.raw(
    `SELECT EXISTS (SELECT 1 FROM pg_views WHERE viewname = 'assets_register') AS v`);
  if (isView?.v) return; // already merged

  await knex.raw(`
    ALTER TABLE fixed_assets
      ADD COLUMN IF NOT EXISTS manufacturer           VARCHAR(150),
      ADD COLUMN IF NOT EXISTS model                  VARCHAR(150),
      ADD COLUMN IF NOT EXISTS custodian_employee_id  INTEGER REFERENCES employees(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS legacy_register_id     INTEGER;

    -- test junk
    DELETE FROM maintenance_logs      WHERE asset_id IN (SELECT id FROM assets_register WHERE asset_code LIKE '\\_\\_TEST%');
    -- a real asset's log that pointed at the test asset's schedule keeps the log
    UPDATE maintenance_logs SET schedule_id = NULL
     WHERE schedule_id IN (SELECT s.id FROM maintenance_schedules s
                             JOIN assets_register a ON a.id = s.asset_id
                            WHERE a.asset_code LIKE '\\_\\_TEST%');
    DELETE FROM maintenance_schedules WHERE asset_id IN (SELECT id FROM assets_register WHERE asset_code LIKE '\\_\\_TEST%');
    DELETE FROM warranty_registrations WHERE asset_id IN (SELECT id FROM assets_register WHERE asset_code LIKE '\\_\\_TEST%');
    DELETE FROM assets_register WHERE asset_code LIKE '\\_\\_TEST%';

    -- 2a. the same physical machines already in the finance register
    UPDATE fixed_assets fa
       SET legacy_register_id = ar.id,
           manufacturer = COALESCE(fa.manufacturer, ar.manufacturer),
           model        = COALESCE(fa.model, ar.model)
      FROM assets_register ar
     WHERE (fa.asset_code, ar.asset_code) IN (('FA-001','MCH-001'), ('FA-006','MCH-003'), ('FA-003','VEH-001'))
        OR (fa.serial_number IS NOT NULL AND lower(trim(fa.serial_number)) = lower(trim(ar.serial_number)));

    -- 2b. everything else is copied in
    INSERT INTO fixed_assets
      (asset_code, name, category, location, department, purchase_date, purchase_cost,
       salvage_value, useful_life_years, depreciation_method,
       current_book_value, accumulated_depreciation, status, serial_number, warranty_expiry,
       notes, company_id, manufacturer, model, legacy_register_id, created_at)
    SELECT ar.asset_code, ar.name,
           CASE WHEN ar.category IN ('Machinery','Welding Equipment','Production','Utilities') THEN 'Machinery'
                WHEN ar.category IN ('Material Handling') THEN 'Vehicles'
                WHEN ar.category IN ('Electrical','Power Quality','Testing') THEN 'Electrical'
                ELSE COALESCE(ar.category, 'Other') END,
           ar.location, ar.department, ar.purchase_date, COALESCE(ar.purchase_cost, 0),
           ROUND(COALESCE(ar.purchase_cost, 0) * 0.05, 2),
           CASE WHEN ar.category IN ('Material Handling') THEN 8
                WHEN ar.category IN ('Electrical','Power Quality','Testing') THEN 10
                ELSE 15 END,
           'SLM',
           COALESCE(ar.current_value, ar.purchase_cost, 0),
           GREATEST(COALESCE(ar.purchase_cost, 0) - COALESCE(ar.current_value, ar.purchase_cost, 0), 0),
           CASE WHEN ar.status = 'decommissioned' THEN 'archived' ELSE ar.status END,
           ar.serial_number, ar.warranty_expiry,
           ar.notes, ar.company_id, ar.manufacturer, ar.model, ar.id, COALESCE(ar.created_at, NOW())
      FROM assets_register ar
     WHERE NOT EXISTS (SELECT 1 FROM fixed_assets fa WHERE fa.legacy_register_id = ar.id);

    -- 3. move the maintenance links
    ALTER TABLE maintenance_schedules  DROP CONSTRAINT IF EXISTS maintenance_schedules_asset_id_fkey;
    ALTER TABLE maintenance_logs       DROP CONSTRAINT IF EXISTS maintenance_logs_asset_id_fkey;
    ALTER TABLE warranty_registrations DROP CONSTRAINT IF EXISTS warranty_registrations_asset_id_fkey;
    UPDATE maintenance_schedules  t SET asset_id = fa.id FROM fixed_assets fa WHERE fa.legacy_register_id = t.asset_id;
    UPDATE maintenance_logs       t SET asset_id = fa.id FROM fixed_assets fa WHERE fa.legacy_register_id = t.asset_id;
    UPDATE warranty_registrations t SET asset_id = fa.id FROM fixed_assets fa WHERE fa.legacy_register_id = t.asset_id;
    ALTER TABLE maintenance_schedules  ADD CONSTRAINT maintenance_schedules_asset_id_fkey
      FOREIGN KEY (asset_id) REFERENCES fixed_assets(id) ON DELETE CASCADE;
    ALTER TABLE maintenance_logs       ADD CONSTRAINT maintenance_logs_asset_id_fkey
      FOREIGN KEY (asset_id) REFERENCES fixed_assets(id) ON DELETE CASCADE;
    ALTER TABLE warranty_registrations ADD CONSTRAINT warranty_registrations_asset_id_fkey
      FOREIGN KEY (asset_id) REFERENCES fixed_assets(id);

    -- 4. retire the table, keep its name as a view onto the one register
    ALTER TABLE assets_register RENAME TO assets_register_retired_20261127;
    ALTER INDEX IF EXISTS assets_register_asset_code_key RENAME TO assets_register_retired_20261127_asset_code_key;
    ALTER INDEX IF EXISTS assets_register_pkey RENAME TO assets_register_retired_20261127_pkey;

    CREATE VIEW assets_register AS
      SELECT id, asset_code, name, category, location, department, purchase_date,
             purchase_cost, current_book_value AS current_value, status,
             manufacturer, model, serial_number, warranty_expiry, notes,
             created_at, company_id
        FROM fixed_assets;
    ALTER VIEW assets_register ALTER COLUMN purchase_cost SET DEFAULT 0;
    ALTER VIEW assets_register ALTER COLUMN status        SET DEFAULT 'active';
    ALTER VIEW assets_register ALTER COLUMN created_at    SET DEFAULT NOW();
    COMMENT ON VIEW assets_register IS
      'Since 2026-11-27 a view over fixed_assets (the one asset register). Old table: assets_register_retired_20261127.';
  `);
}

export async function down() {}
