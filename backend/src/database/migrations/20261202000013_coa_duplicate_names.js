/**
 * 20261202000013 — one account per name in the chart of accounts (2 Dec 26,
 * Finance review; owner: "merge the duplicates").
 *
 * The live chart is an older list with the newer default chart
 * (chartOfAccounts.repository.js seedDefaults) laid over it, so 11 names
 * existed twice — "Accounts Receivable" three times (1002, 1010, 1130). An
 * accounts executive could pick either, and the program itself disagreed:
 * receipts credited 1002 while invoices debited 1010 (fixed in
 * cashLedger.service.js the same day).
 *
 * For every pair the account that holds entries / is used by the program is
 * kept. The other is either
 *   - switched OFF (is_active = false) — never deleted, so history stays; or
 *   - RENAMED to what the default chart says that code is.
 * Nothing is touched unless the account has no journal lines and nothing
 * points at it (bank-account link, item accounts, budget lines, child
 * accounts, a mapping stored in company settings). Each statement is
 * idempotent: it matches on the old name, so a second run changes nothing.
 *
 *   keep 1010 AR       · 1002 → "Bank — Current Account" (bank, as the default chart) · 1130 off
 *   keep 2001 AP       · 2110 off
 *   keep 1040 Prepaid  · 1004 off
 *   keep 4001 Sales    · 4100 off
 *   keep 4002 Service  · 4200 off
 *   keep 4005 Other income · 4003 → "Gain on Sale of Assets" (assets.routes.js GAIN_CODE posts disposal gains there)
 *   keep 3002 Retained · 3100 off
 *   keep 5010 Salaries · 5110 off
 *   keep 5003 Rent     · 5120 off
 *   keep 5023 Office supplies · 5140 off
 *   keep 5042 Marketing · 5029 off
 *   1101 "Accumulated Depreciation" (holds the older assets' depreciation)
 *        → "Accumulated Depreciation — Other Assets", so it no longer reads as a
 *        duplicate of the per-category accounts 1112/1113.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */

const UNUSED = (alias) => `
  NOT EXISTS (SELECT 1 FROM journal_lines jl WHERE jl.account_id = ${alias}.id)
  AND NOT EXISTS (SELECT 1 FROM bank_accounts b WHERE b.chart_account_id = ${alias}.id)
  AND NOT EXISTS (SELECT 1 FROM budget_line_items bl WHERE bl.account_id = ${alias}.id)
  AND NOT EXISTS (SELECT 1 FROM chart_of_accounts ch WHERE ch.parent_id = ${alias}.id)
  AND NOT EXISTS (SELECT 1 FROM inventory_items ii WHERE ii.expense_account_id = ${alias}.id OR ii.inventory_account_id = ${alias}.id)
  AND NOT EXISTS (SELECT 1 FROM company_settings cs WHERE cs.settings::text LIKE '%"' || ${alias}.code || '"%')`;

const OFF = [
  ['1130', 'Accounts Receivable'], ['2110', 'Accounts Payable'], ['1004', 'Prepaid Expenses'],
  ['4100', 'Sales Revenue'], ['4200', 'Service Revenue'], ['3100', 'Retained Earnings'],
  ['5110', 'Salaries & Wages'], ['5120', 'Rent Expense'], ['5140', 'Office Supplies'],
  ['5029', 'Marketing & Advertising'],
];

const RENAME = [
  // [code, old name, new name, new sub_type, require-unused]
  ['1002', 'Accounts Receivable', 'Bank — Current Account', 'bank', true],
  ['4003', 'Other Income', 'Gain on Sale of Assets', 'other', false],
  ['1101', 'Accumulated Depreciation', 'Accumulated Depreciation — Other Assets', 'contra_asset', false],
];

export async function up(knex) {
  for (const [code, name] of OFF) {
    await knex.raw(
      `UPDATE chart_of_accounts c SET is_active = false
        WHERE c.code = $1 AND c.name = $2 AND c.is_active = true AND ${UNUSED('c')}`, [code, name]);
  }
  for (const [code, oldName, newName, sub, needUnused] of RENAME) {
    await knex.raw(
      `UPDATE chart_of_accounts c SET name = $3, sub_type = $4
        WHERE c.code = $1 AND c.name = $2${needUnused ? ` AND ${UNUSED('c')}` : ''}`, [code, oldName, newName, sub]);
  }
}

export async function down(knex) {
  for (const [code, oldName, newName] of RENAME) {
    await knex.raw(`UPDATE chart_of_accounts SET name = $2 WHERE code = $1 AND name = $3`, [code, oldName, newName]);
  }
  for (const [code, name] of OFF) {
    await knex.raw(`UPDATE chart_of_accounts SET is_active = true WHERE code = $1 AND name = $2 AND is_active = false`, [code, name]);
  }
}
