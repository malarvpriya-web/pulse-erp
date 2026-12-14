/**
 * 20261207000001 — Sales: number prefixes, approval above an amount, price lists on quote lines (7 Dec 26, owner).
 *
 * 1. PREFIXES. Sales Settings' order / quotation prefixes are now used by the
 *    number generators. The quotation default was 'QUO' while every number ever
 *    issued is 'QT-…'; switching the setting on must not silently change the
 *    format, so 'QUO' (the untouched default) becomes 'QT'.
 *
 * 2. APPROVAL. Quotations are reviewed through the existing discount_approvals
 *    queue (Pricing Engine → Approvals), which gains a `kind`:
 *      'discount'  — the existing discount-threshold rule
 *      'value'     — total above Sales Settings → require approval above (₹)
 *      'min_price' — a line priced below its price list's minimum
 *    `review_value` freezes the quotation total that was approved: change the
 *    quotation and the approval no longer covers it.
 *
 * 3. PRICE LISTS. A quotation line records the list price and minimum it was
 *    priced against (`list_price`, `min_price`, `price_list_id`, `item_id`).
 *    price_lists.customer_ids held numbers typed by hand, but customers are
 *    parties with UUID ids, so a customer-specific list could never match —
 *    non-UUID entries are cleared (they matched nothing).
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`UPDATE sales_settings SET quotation_prefix = 'QT' WHERE quotation_prefix IS NULL OR quotation_prefix = 'QUO'`);
  await knex.raw(`ALTER TABLE sales_settings ALTER COLUMN quotation_prefix SET DEFAULT 'QT'`);
  await knex.raw(`UPDATE sales_settings SET order_prefix = 'SO' WHERE order_prefix IS NULL OR TRIM(order_prefix) = ''`);

  await knex.raw(`ALTER TABLE discount_approvals
    ADD COLUMN IF NOT EXISTS kind VARCHAR(20) NOT NULL DEFAULT 'discount',
    ADD COLUMN IF NOT EXISTS review_value NUMERIC(15,2),
    ADD COLUMN IF NOT EXISTS request_note TEXT`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_discount_approvals_quote_kind ON discount_approvals(quotation_id, kind)`);

  await knex.raw(`ALTER TABLE quotation_items
    ADD COLUMN IF NOT EXISTS item_id INTEGER,
    ADD COLUMN IF NOT EXISTS list_price NUMERIC(15,2),
    ADD COLUMN IF NOT EXISTS min_price NUMERIC(15,2),
    ADD COLUMN IF NOT EXISTS price_list_id INTEGER`);

  await knex.raw(`
    UPDATE price_lists SET customer_ids = COALESCE((
      SELECT jsonb_agg(e) FROM jsonb_array_elements_text(customer_ids) e
       WHERE e ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'), '[]'::jsonb)
     WHERE customer_ids IS NOT NULL AND jsonb_typeof(customer_ids) = 'array'`);
}

export async function down(knex) {
  await knex.raw(`ALTER TABLE quotation_items DROP COLUMN IF EXISTS item_id, DROP COLUMN IF EXISTS list_price,
    DROP COLUMN IF EXISTS min_price, DROP COLUMN IF EXISTS price_list_id`);
  await knex.raw(`DROP INDEX IF EXISTS idx_discount_approvals_quote_kind`);
  await knex.raw(`ALTER TABLE discount_approvals DROP COLUMN IF EXISTS kind, DROP COLUMN IF EXISTS review_value, DROP COLUMN IF EXISTS request_note`);
}
