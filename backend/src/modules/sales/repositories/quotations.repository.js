import pool from '../../shared/db.js';
import { nextQuotationNumber, peekQuotationNumber } from '../../../shared/docNumber.js';

const QUOTATION_COLUMNS = new Set([
  'company_id', 'customer_id', 'customer_name', 'opportunity_id',
  'quotation_date', 'validity_date', 'status', 'notes',
  'subtotal', 'tax_amount', 'total_amount', 'discount_pct',
  'campaign_id', 'reject_reason',
]);

const quotationsRepository = {
  async create(data) {
    const {
      quotation_number, company_id = null, customer_id = null, customer_name = null,
      opportunity_id = null, quotation_date, validity_date,
      status = 'draft', notes = null, created_by,
      version = 1, parent_id = null, original_id = null,
      subtotal = 0, tax_amount = 0, total_amount = 0,
      discount_pct = 0, campaign_id = null,
    } = data;
    const result = await pool.query(
      `INSERT INTO quotations
         (quotation_number, company_id, customer_id, customer_name, opportunity_id,
          quotation_date, validity_date, status, notes, created_by,
          version, parent_id, original_id, subtotal, tax_amount, total_amount, discount_pct,
          campaign_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,
         -- Campaign: the one picked on the form if it is this company's, else the
         -- opportunity's (campaignLink.js — the campaign follows the deal).
         COALESCE(
           (SELECT mc.id FROM marketing_campaigns mc
             WHERE mc.id = $18::int AND ($2::int IS NULL OR mc.company_id = $2::int)),
           (SELECT o.campaign_id FROM opportunities o WHERE o.id = $5))) RETURNING *`,
      [quotation_number, company_id, customer_id, customer_name, opportunity_id,
       quotation_date, validity_date, status, notes, created_by,
       version, parent_id, original_id, subtotal, tax_amount, total_amount, discount_pct || 0,
       campaign_id === '' || campaign_id == null ? null : parseInt(campaign_id, 10) || null]
    );
    return result.rows[0];
  },

  async findAll(filters = {}) {
    // Show latest revision per quotation family (grouped by original_id or id for v1).
    // Each row includes total_revisions count so the UI can show a badge.
    let query = `
      WITH family AS (
        SELECT
          COALESCE(original_id, id)         AS family_id,
          MAX(COALESCE(version, 1))         AS max_ver,
          COUNT(*)::int                     AS total_revisions
        FROM quotations WHERE deleted_at IS NULL
        GROUP BY COALESCE(original_id, id)
      )
      SELECT q.*,
             COALESCE(p.name, q.customer_name) AS customer_name,
             f.total_revisions,
             COALESCE(q.version, 1)             AS version,
             da.status                          AS discount_approval_status
      FROM quotations q
      JOIN family f
        ON  COALESCE(q.original_id, q.id) = f.family_id
        AND COALESCE(q.version, 1)        = f.max_ver
      LEFT JOIN parties p ON q.customer_id = p.id
      LEFT JOIN LATERAL (
        SELECT status FROM discount_approvals
        WHERE quotation_id = q.id ORDER BY requested_at DESC LIMIT 1
      ) da ON true
      WHERE q.deleted_at IS NULL
    `;
    const params = [];
    let n = 1;
    if (filters.company_id)  { query += ` AND q.company_id = $${n++}`;  params.push(filters.company_id); }
    if (filters.status && filters.status !== 'all') {
      query += ` AND q.status = $${n++}`;
      params.push(filters.status);
    }
    if (filters.search) {
      query += ` AND (q.quotation_number ILIKE $${n} OR COALESCE(p.name, q.customer_name) ILIKE $${n})`;
      params.push(`%${filters.search}%`);
      n++;
    }
    if (filters.customer_id) { query += ` AND q.customer_id = $${n++}`; params.push(filters.customer_id); }
    query += ` ORDER BY q.created_at DESC`;
    const result = await pool.query(query, params);
    return result.rows;
  },

  async findById(id, company_id = null) {
    const result = await pool.query(
      `SELECT q.*, p.name AS customer_name, COALESCE(q.version, 1) AS version,
              da.status AS discount_approval_status, da.reason AS discount_approval_reason
       FROM quotations q
       LEFT JOIN parties p ON q.customer_id = p.id
       LEFT JOIN LATERAL (
         SELECT status, reason FROM discount_approvals
         WHERE quotation_id = q.id ORDER BY requested_at DESC LIMIT 1
       ) da ON true
       WHERE q.id = $1 AND q.deleted_at IS NULL
         AND ($2::int IS NULL OR q.company_id = $2)`,
      [id, company_id ?? null]
    );
    return result.rows[0];
  },

  // All revisions in the same family, oldest-first.
  async getRevisions(quotationId) {
    const result = await pool.query(`
      SELECT q.*, p.name AS customer_name, COALESCE(q.version, 1) AS version
      FROM quotations q
      LEFT JOIN parties p ON q.customer_id = p.id
      WHERE COALESCE(q.original_id, q.id) = (
        SELECT COALESCE(original_id, id) FROM quotations WHERE id = $1
      )
      AND q.deleted_at IS NULL
      ORDER BY COALESCE(q.version, 1) ASC
    `, [quotationId]);
    return result.rows;
  },

  // Create a new revision: copy header + items from current, bump version.
  async createRevision(id, userId) {
    const current = await this.findById(id);
    if (!current) throw new Error('Quotation not found');

    const familyId    = current.original_id || current.id;
    const newVersion  = (current.version || 1) + 1;
    const baseNum     = (current.quotation_number || '').replace(/-v\d+$/, '');
    const newNumber   = `${baseNum}-v${newVersion}`;

    const result = await pool.query(`
      -- company_id inherited from the quotation being revised. Omitting it made
      -- every new revision tenant-less while its parent carried a company.
      -- customer_name, opportunity_id, campaign_id and supply_type were not
      -- copied before 3 Dec 26: every revision lost its deal and campaign link
      -- (and a walk-in customer's name), so conversion counted only v1.
      INSERT INTO quotations
        (quotation_number, customer_id, quotation_date, validity_date,
         status, notes, version, parent_id, original_id, created_by,
         subtotal, tax_amount, total_amount, discount_pct, company_id,
         customer_name, opportunity_id, campaign_id, supply_type)
      VALUES ($1,$2,CURRENT_DATE,$3,'draft',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
      RETURNING *
    `, [
      newNumber, current.customer_id, current.validity_date,
      current.notes, newVersion, current.id, familyId, userId,
      current.subtotal || 0, current.tax_amount || 0, current.total_amount || 0,
      current.discount_pct || 0, current.company_id ?? null,
      current.customer_name ?? null, current.opportunity_id ?? null,
      current.campaign_id ?? null, current.supply_type ?? 'intra',
    ]);
    const newQ = result.rows[0];

    // Copy items from current version to the new revision — every column, not
    // only the legacy five (item_code, unit, unit_price, discount were dropped).
    const items = await pool.query(
      `SELECT * FROM quotation_items WHERE quotation_id = $1 ORDER BY id`,
      [id]
    );
    for (const item of items.rows) {
      await pool.query(`
        INSERT INTO quotation_items
          (quotation_id, item_code, description, quantity, unit, unit_price, discount_pct,
           tax_rate, tax_amount, total_amount, item_description, rate, tax_percentage, total,
           item_id, list_price, min_price, price_list_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
      `, [newQ.id, item.item_code, item.description, item.quantity, item.unit, item.unit_price,
          item.discount_pct, item.tax_rate, item.tax_amount, item.total_amount,
          item.item_description, item.rate, item.tax_percentage, item.total,
          item.item_id, item.list_price, item.min_price, item.price_list_id]);
    }

    // Mark the superseded version as 'revised' (only if still in a mutable state)
    await pool.query(
      `UPDATE quotations SET status = 'revised', updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND status IN ('draft','sent','rejected')`,
      [id]
    );

    return this.findById(newQ.id);
  },

  async update(id, data) {
    const fields = [];
    const values = [];
    let n = 1;
    Object.keys(data).forEach(key => {
      if (QUOTATION_COLUMNS.has(key) && data[key] !== undefined) {
        fields.push(`${key} = $${n++}`);
        values.push(data[key]);
      }
    });
    if (fields.length === 0) {
      const result = await pool.query('SELECT * FROM quotations WHERE id = $1 AND deleted_at IS NULL', [id]);
      return result.rows[0];
    }
    fields.push(`updated_at = CURRENT_TIMESTAMP`);
    values.push(id);
    const result = await pool.query(
      `UPDATE quotations SET ${fields.join(', ')} WHERE id = $${n} AND deleted_at IS NULL RETURNING *`,
      values
    );
    return result.rows[0];
  },

  async delete(id) {
    await pool.query(`UPDATE quotations SET deleted_at = CURRENT_TIMESTAMP WHERE id = $1`, [id]);
  },

  // companyId → its Sales Settings quotation prefix (7 Dec 26).
  async getNextQuotationNumber(client, companyId = null) {
    let prefix;
    if (companyId != null) {
      const { rows } = await (client || pool).query('SELECT quotation_prefix AS p FROM sales_settings WHERE company_id = $1', [companyId]);
      prefix = rows[0]?.p;
    }
    return nextQuotationNumber(client, prefix);
  },

  /** Preview of the next number — does not take it. */
  async peekNextQuotationNumber(companyId = null) {
    const { rows } = companyId != null
      ? await pool.query('SELECT quotation_prefix AS p FROM sales_settings WHERE company_id = $1', [companyId]) : { rows: [] };
    return peekQuotationNumber(undefined, rows[0]?.p);
  },

  async addItem(data) {
    const { quotation_id, item_description, quantity, rate, tax_percentage,
            item_id = null, item_code = null, list_price = null, min_price = null, price_list_id = null } = data;
    const tax_amount = (quantity * rate * tax_percentage) / 100;
    const total      = quantity * rate + tax_amount;
    // item_id / list_price / min_price / price_list_id: what the line was priced
    // against (priceLookup.service.js) — the quotation review reads min_price.
    const result = await pool.query(
      `INSERT INTO quotation_items
         (quotation_id, item_description, quantity, rate, tax_percentage, tax_amount, total,
          item_id, item_code, list_price, min_price, price_list_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [quotation_id, item_description, quantity, rate, tax_percentage, tax_amount, total,
       item_id, item_code, list_price, min_price, price_list_id]
    );
    await this.updateTotals(quotation_id);
    return result.rows[0];
  },

  async getItems(quotation_id) {
    const result = await pool.query(
      `SELECT * FROM quotation_items WHERE quotation_id = $1 ORDER BY id`,
      [quotation_id]
    );
    return result.rows;
  },

  // subtotal = the lines before discount (what the form shows above the
  // discount row); total = (subtotal − discount) + tax on the discounted
  // amount. The discount was ignored here, so every discounted quotation was
  // stored — and approval-checked — at its undiscounted price (7 Dec 26).
  async updateTotals(quotation_id) {
    const result = await pool.query(`
      SELECT
        COALESCE(SUM(i.total - i.tax_amount), 0) AS subtotal,
        COALESCE(SUM(i.tax_amount),           0) AS tax_before_discount,
        LEAST(GREATEST(COALESCE(MAX(q.discount_pct), 0), 0), 100) AS discount_pct
      FROM quotations q
      LEFT JOIN quotation_items i ON i.quotation_id = q.id
      WHERE q.id = $1
    `, [quotation_id]);
    const r = result.rows[0] || {};
    const subtotal = Number(r.subtotal) || 0;
    const keep = 1 - (Number(r.discount_pct) || 0) / 100;
    const tax = Math.round((Number(r.tax_before_discount) || 0) * keep * 100) / 100;
    const total = Math.round((subtotal * keep + tax) * 100) / 100;
    await pool.query(
      `UPDATE quotations SET subtotal=$1, tax_amount=$2, total_amount=$3 WHERE id=$4`,
      [subtotal, tax, total, quotation_id]
    );
  },
};

export default quotationsRepository;
