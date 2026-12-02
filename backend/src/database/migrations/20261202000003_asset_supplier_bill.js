/**
 * 20261202000003 — fixed_assets.supplier_id / bill_id (2 Dec 26, owner decision).
 *
 * An asset "bought on credit" posted Cr Accounts Payable 2001 with no supplier
 * bill behind it, so the AP ledger carried money owed to nobody the Payables
 * page knew about (₹85,000 on the Dell laptop sample) and it could never be
 * paid from Payables. The owner decided a credit asset purchase raises a
 * supplier bill. The asset now names its supplier (a party, like bills) and the
 * bill it raised; the bill's journal is the asset's purchase voucher, so there
 * is still exactly one posting.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS supplier_id UUID REFERENCES parties(id)`);
  await knex.raw(`ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS bill_id INTEGER REFERENCES bills(id) ON DELETE SET NULL`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_fixed_assets_bill_id ON fixed_assets(bill_id)`);
}

export async function down(knex) {
  await knex.raw(`ALTER TABLE fixed_assets DROP COLUMN IF EXISTS bill_id`);
  await knex.raw(`ALTER TABLE fixed_assets DROP COLUMN IF EXISTS supplier_id`);
}
