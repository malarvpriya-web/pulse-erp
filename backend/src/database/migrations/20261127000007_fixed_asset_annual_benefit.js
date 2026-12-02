/**
 * 20261127000007 — return on each asset (27 Nov 26, finance audit open item).
 *
 * The ledger cannot know how much one machine earns or saves, so the owner gives
 * one figure per asset: the yearly income or saving it brings. The asset report
 * then works out its return: (benefit − depreciation − maintenance this year) ÷
 * book value. Blank = not worked out, never assumed.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS annual_benefit NUMERIC(16,2)
                    CHECK (annual_benefit IS NULL OR annual_benefit >= 0);`);
}

export async function down(knex) {
  await knex.raw(`ALTER TABLE fixed_assets DROP COLUMN IF EXISTS annual_benefit;`);
}
