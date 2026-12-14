/**
 * 20261203000003 — what kind of cost each expense account is (3 Dec 26, owner).
 *
 * The owner wants spending analysed the way a CFO does: salaries apart from
 * administration (rent, repairs, utilities, office) apart from production and
 * selling / travel, and fixed costs apart from variable ones, this year against
 * last year. Two columns on chart_of_accounts, set for every Expense account:
 *
 *   cost_group     salaries | production | administration | selling | finance | depreciation | tax
 *   cost_behaviour fixed | variable
 *
 * Defaults below follow the account's code / sub_type / name. Finance can change
 * either on the account (Chart of Accounts). Non-expense accounts stay NULL.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`ALTER TABLE chart_of_accounts
    ADD COLUMN IF NOT EXISTS cost_group VARCHAR(30),
    ADD COLUMN IF NOT EXISTS cost_behaviour VARCHAR(10)`);
  await knex.raw(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_coa_cost_group') THEN
      ALTER TABLE chart_of_accounts ADD CONSTRAINT chk_coa_cost_group CHECK (cost_group IS NULL OR cost_group IN
        ('salaries', 'production', 'administration', 'selling', 'finance', 'depreciation', 'tax'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_coa_cost_behaviour') THEN
      ALTER TABLE chart_of_accounts ADD CONSTRAINT chk_coa_cost_behaviour CHECK (cost_behaviour IS NULL OR cost_behaviour IN ('fixed', 'variable'));
    END IF; END $$`);

  // Group: first matching rule wins (only rows not yet classified).
  await knex.raw(`
    UPDATE chart_of_accounts SET cost_group = CASE
      WHEN LOWER(COALESCE(sub_type, '')) = 'depreciation' OR code IN ('5005', '5040') OR name ILIKE '%depreciation%' THEN 'depreciation'
      WHEN LOWER(COALESCE(sub_type, '')) = 'tax' OR name ILIKE '%income tax%' THEN 'tax'
      WHEN LOWER(COALESCE(sub_type, '')) = 'finance' OR name ILIKE '%interest%' OR name ILIKE '%bank charge%' THEN 'finance'
      WHEN LOWER(COALESCE(sub_type, '')) = 'staff' OR code IN ('5010', '5011', '5012', '5013', '5014')
           OR name ~* '(salar|wage|bonus|incentive|provident|\\mpf\\M|esi|gratuity|staff welfare|leave encash)' THEN 'salaries'
      WHEN LOWER(COALESCE(sub_type, '')) = 'cogs' OR code IN ('5001', '5002')
           OR name ~* '(cost of goods|raw material|direct labour|manufacturing|production|freight inward|consumable)' THEN 'production'
      WHEN name ~* '(travel|conveyance|marketing|advertis|commission|sales promotion|business promotion|freight outward|entertainment)' THEN 'selling'
      ELSE 'administration' END
     WHERE LOWER(account_type) = 'expense' AND cost_group IS NULL`);

  // Behaviour: fixed for costs that do not move with activity.
  await knex.raw(`
    UPDATE chart_of_accounts SET cost_behaviour = CASE
      WHEN cost_group IN ('salaries', 'depreciation') THEN 'fixed'
      WHEN cost_group = 'finance' AND name ILIKE '%interest%' THEN 'fixed'
      WHEN name ~* '(rent|lease|insurance|audit|subscription|licen[cs]e|amc|retainer|security service)' THEN 'fixed'
      ELSE 'variable' END
     WHERE LOWER(account_type) = 'expense' AND cost_behaviour IS NULL`);
}

export async function down(knex) {
  await knex.raw(`ALTER TABLE chart_of_accounts DROP CONSTRAINT IF EXISTS chk_coa_cost_group, DROP CONSTRAINT IF EXISTS chk_coa_cost_behaviour`);
  await knex.raw(`ALTER TABLE chart_of_accounts DROP COLUMN IF EXISTS cost_group, DROP COLUMN IF EXISTS cost_behaviour`);
}
