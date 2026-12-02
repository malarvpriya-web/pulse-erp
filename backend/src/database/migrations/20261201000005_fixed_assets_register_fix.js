/**
 * 20261201000005 — Fixed Assets Register fixes (1 Dec 26).
 *
 * 1. asset_code was UNIQUE across every company, so a second company could not
 *    use "FA-001". It is now unique per company (case-insensitive).
 * 2. A disposal was only written into `notes`. The date, sale value and the
 *    voucher are now columns, so the Disposal tab can list them.
 * 3. FA-003..FA-006: the retired annual depreciation run lowered the book value
 *    but never raised accumulated depreciation, so cost − accumulated ≠ book
 *    value. Accumulated is set to cost − book value (the book value matches the
 *    asset_depreciation_log closing value, so it is the true figure).
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`ALTER TABLE fixed_assets DROP CONSTRAINT IF EXISTS fixed_assets_asset_code_key`);
  await knex.raw(`DROP INDEX IF EXISTS fixed_assets_asset_code_key`);
  await knex.raw(`CREATE UNIQUE INDEX IF NOT EXISTS ux_fixed_assets_company_code
                    ON fixed_assets (COALESCE(company_id, 0), LOWER(asset_code))`);

  await knex.raw(`ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS disposal_date DATE`);
  await knex.raw(`ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS disposal_value NUMERIC(15,2)`);
  await knex.raw(`ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS disposal_journal_id UUID`);

  await knex.raw(`
    UPDATE fixed_assets
       SET accumulated_depreciation = purchase_cost - current_book_value, updated_at = NOW()
     WHERE status NOT IN ('disposed')
       AND purchase_cost IS NOT NULL AND current_book_value IS NOT NULL
       AND ABS(purchase_cost - COALESCE(accumulated_depreciation, 0) - current_book_value) > 1
       AND EXISTS (SELECT 1 FROM asset_depreciation_log l
                    WHERE l.asset_id = fixed_assets.id
                      AND ABS(l.closing_value - fixed_assets.current_book_value) < 1)`);
}

export async function down(knex) {
  await knex.raw(`DROP INDEX IF EXISTS ux_fixed_assets_company_code`);
  await knex.raw(`ALTER TABLE fixed_assets ADD CONSTRAINT fixed_assets_asset_code_key UNIQUE (asset_code)`);
  await knex.raw(`ALTER TABLE fixed_assets DROP COLUMN IF EXISTS disposal_journal_id`);
  await knex.raw(`ALTER TABLE fixed_assets DROP COLUMN IF EXISTS disposal_value`);
  await knex.raw(`ALTER TABLE fixed_assets DROP COLUMN IF EXISTS disposal_date`);
}
