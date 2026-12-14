import pool from '../../shared/db.js';
import { nextSalesOrderNumber, peekSalesOrderNumber } from '../../../shared/docNumber.js';

const ORDER_COLUMNS = new Set([
  'order_number', 'quotation_id', 'customer_id', 'order_date', 'delivery_date',
  'order_status', 'notes', 'carrier', 'tracking_number',
  'subtotal', 'tax_amount', 'total_amount',
  'campaign_id',  // validated against the company in PUT /orders/:id
  'customer_name', 'supply_type',
]);

const salesOrdersRepository = {
  // `client` is optional -- pass the transaction client holding a row lock on
  // the source quotation (accept-and-convert's SELECT ... FOR UPDATE). This
  // INSERT has a real FK to quotations(id); running it on the default `pool`
  // (a different connection) while that lock is held deadlocks at the
  // application level -- Postgres's FK check needs a lock the FOR UPDATE
  // holder won't release until this same request's own code (blocked
  // awaiting this call) moves on. See accept-and-convert's own comment.
  async create(data, client) {
    const db = client || pool;
    const {
      order_number, quotation_id, company_id, customer_id, customer_name,
      order_date, delivery_date, order_status, notes, created_by,
      subtotal, tax_amount, total_amount, supply_type, campaign_id,
    } = data;
    const result = await db.query(
      `INSERT INTO sales_orders
         (order_number, quotation_id, company_id, customer_id, customer_name,
          order_date, delivery_date, order_status, notes, created_by,
          subtotal, tax_amount, total_amount, supply_type, campaign_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,
         -- Campaign: picked on the form (this company's only), else the source
         -- quotation's. Before 3 Dec 26 nothing wrote it: 0 of 34 orders.
         COALESCE(
           (SELECT mc.id FROM marketing_campaigns mc
             WHERE mc.id = $15::int AND ($3::int IS NULL OR mc.company_id = $3::int)),
           (SELECT q.campaign_id FROM quotations q WHERE q.id = $2)))
       RETURNING *`,
      [
        order_number, quotation_id ?? null, company_id, customer_id ?? null, customer_name ?? null,
        order_date, delivery_date ?? null, order_status ?? 'draft', notes ?? null, created_by,
        subtotal ?? 0, tax_amount ?? 0, total_amount ?? 0,
        supply_type === 'inter' ? 'inter' : 'intra',
        campaign_id === '' || campaign_id == null ? null : parseInt(campaign_id, 10) || null,
      ]
    );
    return result.rows[0];
  },

  async findAll(filters = {}) {
    const params = [];
    let paramCount = 1;

    let query = `
      SELECT
        so.*,
        COALESCE(so.customer_name, p.name) AS customer_name,
        so.order_status AS status,
        COUNT(soi.id)::int AS item_count
      FROM sales_orders so
      LEFT JOIN parties p ON p.id = so.customer_id
      LEFT JOIN sales_order_items soi ON soi.order_id = so.id
      WHERE so.deleted_at IS NULL
    `;

    if (filters.company_id) {
      query += ` AND so.company_id = $${paramCount}`;
      params.push(filters.company_id);
      paramCount++;
    }

    if (filters.order_status && filters.order_status !== 'all') {
      query += ` AND so.order_status = $${paramCount}`;
      params.push(filters.order_status);
      paramCount++;
    }

    if (filters.customer_id) {
      query += ` AND so.customer_id = $${paramCount}`;
      params.push(filters.customer_id);
      paramCount++;
    }

    if (filters.search) {
      query += ` AND (so.order_number ILIKE $${paramCount} OR COALESCE(so.customer_name, p.name) ILIKE $${paramCount})`;
      params.push(`%${filters.search}%`);
      paramCount++;
    }

    query += ` GROUP BY so.id, p.name ORDER BY so.created_at DESC`;

    const result = await pool.query(query, params);
    return result.rows;
  },

  async findById(id) {
    const result = await pool.query(
      `SELECT so.*, p.name as customer_name, so.order_status as status
       FROM sales_orders so
       LEFT JOIN parties p ON so.customer_id = p.id
       WHERE so.id = $1 AND so.deleted_at IS NULL`,
      [id]
    );
    return result.rows[0];
  },

  // companyId scopes the write to the caller's company (null = unscoped, for
  // trusted internal callers only — every route passes companyOf(req)).
  async update(id, data, companyId = null) {
    const fields = [];
    const values = [];
    let paramCount = 1;

    Object.keys(data).forEach(key => {
      if (ORDER_COLUMNS.has(key) && data[key] !== undefined) {
        fields.push(`${key} = $${paramCount}`);
        values.push(data[key]);
        paramCount++;
      }
    });

    if (fields.length === 0) {
      const result = await pool.query(
        'SELECT * FROM sales_orders WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)', [id, companyId]);
      return result.rows[0];
    }

    fields.push(`updated_at = CURRENT_TIMESTAMP`);
    values.push(id, companyId);

    const result = await pool.query(
      `UPDATE sales_orders SET ${fields.join(', ')}
        WHERE id = $${paramCount} AND deleted_at IS NULL AND ($${paramCount + 1}::int IS NULL OR company_id = $${paramCount + 1})
        RETURNING *`,
      values
    );
    return result.rows[0];
  },

  async delete(id) {
    await pool.query(`UPDATE sales_orders SET deleted_at = CURRENT_TIMESTAMP WHERE id = $1`, [id]);
  },

  // companyId → its Sales Settings order prefix (7 Dec 26).
  async getNextOrderNumber(client, companyId = null) {
    let prefix;
    if (companyId != null) {
      const { rows } = await (client || pool).query('SELECT order_prefix AS p FROM sales_settings WHERE company_id = $1', [companyId]);
      prefix = rows[0]?.p;
    }
    return nextSalesOrderNumber(client, prefix);
  },

  /** Preview of the next number — does not take it. */
  async peekNextOrderNumber(companyId = null) {
    const { rows } = companyId != null
      ? await pool.query('SELECT order_prefix AS p FROM sales_settings WHERE company_id = $1', [companyId]) : { rows: [] };
    return peekSalesOrderNumber(undefined, rows[0]?.p);
  },

  // sales_order_items' real columns are description/unit_price/tax_rate/total_amount
  // (see migration 20260620000002) — item_description/rate/tax_percentage/total
  // never existed on the live table. Every INSERT/SELECT below targets the real
  // columns but aliases back to the old names, since the frontend (SalesOrders.jsx)
  // and other backend readers (e.g. the invoice-generation mapping in
  // sales.routes.js) are already written against that contract.
  // `client` optional, same reason as create() above -- order_id here can be
  // an uncommitted row from the same caller's transaction (accept-and-convert
  // creates the order via `client`, then adds items in a loop right after;
  // sales_order_items.order_id FKs sales_orders(id), so this must stay on the
  // same connection or it deadlocks waiting to see the uncommitted parent row).
  async addItem(data, client) {
    const db = client || pool;
    const { order_id, item_description, quantity, rate, tax_percentage, item_id, item_code, unit } = data;
    const tax_amount = (quantity * rate * tax_percentage) / 100;
    const total = (quantity * rate) + tax_amount;

    // item_id / item_code / unit (9 Dec 26): a line picked from inventory keeps
    // its item, so stock promising and dispatch can see it.
    const result = await db.query(
      `INSERT INTO sales_order_items (order_id, description, quantity, unit_price, tax_rate, tax_amount, total_amount, item_id, item_code, unit)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id, order_id, item_id, item_code, description AS item_description, quantity, unit,
                 unit_price AS rate, discount_pct, tax_rate AS tax_percentage, tax_amount,
                 total_amount AS total, fulfilled_qty, created_at`,
      [order_id, item_description, quantity, rate, tax_percentage, tax_amount, total, item_id ?? null, item_code ?? null, unit ?? null]
    );

    await this.updateTotals(order_id, client);
    return result.rows[0];
  },

  async getItems(order_id) {
    const result = await pool.query(
      `SELECT id, order_id, item_id, item_code, description AS item_description, quantity, unit,
              unit_price AS rate, discount_pct, tax_rate AS tax_percentage, tax_amount,
              total_amount AS total, fulfilled_qty, created_at
       FROM sales_order_items WHERE order_id = $1 ORDER BY created_at`,
      [order_id]
    );
    return result.rows;
  },

  async updateTotals(order_id, client) {
    const db = client || pool;
    const result = await db.query(`
      SELECT
        SUM(total_amount - tax_amount) as subtotal,
        SUM(tax_amount) as tax_amount,
        SUM(total_amount) as total_amount
      FROM sales_order_items
      WHERE order_id = $1
    `, [order_id]);

    const { subtotal, tax_amount, total_amount } = result.rows[0];

    await db.query(
      `UPDATE sales_orders SET subtotal = $1, tax_amount = $2, total_amount = $3 WHERE id = $4`,
      [subtotal || 0, tax_amount || 0, total_amount || 0, order_id]
    );
  },
};

export default salesOrdersRepository;
