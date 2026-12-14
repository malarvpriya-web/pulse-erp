import pool from '../db.js';
import { nextBillNumber } from '../../../shared/docNumber.js';

class BillRepository {
  async create(client, data) {
    const {
      bill_number, supplier_id, party_name = null, bill_date, due_date, payment_terms = null, reference = null,
      subtotal, tax_amount, cgst = 0, sgst = 0, igst = 0, total_amount,
      notes, created_by, company_id, status = 'pending',
      tds_section, tds_rate, tds_amount,
      currency = 'INR', exchange_rate = 1,
      po_id = null,
    } = data;
    // What the supplier is owed: the gross less TDS (which goes to the government).
    const net_payable = (parseFloat(total_amount) || 0) - (parseFloat(tds_amount) || 0);
    const result = await client.query(
      `INSERT INTO bills (
         bill_number, supplier_id, party_name, bill_date, due_date, payment_terms, reference,
         subtotal, tax_amount, cgst, sgst, igst, total_amount, balance,
         notes, created_by, company_id, status,
         tds_section, tds_rate, tds_amount, net_payable,
         currency, exchange_rate, po_id
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $21, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24)
       RETURNING *`,
      [
        bill_number, supplier_id, party_name, bill_date, due_date, payment_terms, reference,
        subtotal, tax_amount, parseFloat(cgst) || 0, parseFloat(sgst) || 0, parseFloat(igst) || 0, total_amount,
        notes, created_by, company_id ?? null, status,
        tds_section || null,
        parseFloat(tds_rate) || 0,
        parseFloat(tds_amount) || 0,
        net_payable,
        currency || 'INR',
        parseFloat(exchange_rate) || 1,
        // Validated against the caller's company in bill.service — the FK
        // proves the PO exists, not that it is the caller's to reference.
        po_id ?? null,
      ]
    );
    return result.rows[0];
  }

  async createItem(client, data) {
    const { bill_id, description, quantity, unit_price, amount } = data;
    // The form sends gst_rate; the column is tax_rate (it was always NULL).
    const tax_rate = data.tax_rate ?? data.gst_rate ?? null;
    const result = await client.query(
      `INSERT INTO bill_items (bill_id, description, quantity, unit_price, tax_rate, amount)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [bill_id, description, quantity, unit_price, tax_rate, amount]
    );
    return result.rows[0];
  }

  /** One bill — the caller's company only (null = a global super admin). */
  async findById(id, companyId = null) {
    const result = await pool.query(
      `SELECT b.*,
              COALESCE(p.name, b.party_name) AS supplier_name,
              p.email AS supplier_email, p.phone AS supplier_phone, p.gstin AS supplier_gstin,
              po.po_number,
              u.name AS approved_by_name,
              (SELECT COALESCE(cc.department, cc.name) FROM cost_centers cc WHERE cc.id = b.cost_center_id) AS department,
              (SELECT COALESCE(mc.campaign_code || ' · ', '') || mc.name FROM marketing_campaigns mc WHERE mc.id = b.campaign_id) AS campaign_name
       FROM bills b
       LEFT JOIN parties p ON p.id = b.supplier_id
       LEFT JOIN purchase_orders po ON po.id = b.po_id
       LEFT JOIN users u ON u.id = b.approved_by
       WHERE b.id = $1 AND b.deleted_at IS NULL AND ($2::int IS NULL OR b.company_id = $2)`,
      [id, companyId ?? null]
    );
    return result.rows[0];
  }

  async findAll(filters = {}) {
    let query = `
      SELECT b.*,
             COALESCE(p.name, b.party_name) AS supplier_name,
             po.po_number,
             (SELECT COALESCE(cc.department, cc.name) FROM cost_centers cc WHERE cc.id = b.cost_center_id) AS department,
              (SELECT COALESCE(mc.campaign_code || ' · ', '') || mc.name FROM marketing_campaigns mc WHERE mc.id = b.campaign_id) AS campaign_name
      FROM bills b
      LEFT JOIN parties p ON p.id = b.supplier_id
      LEFT JOIN purchase_orders po ON po.id = b.po_id
      WHERE b.deleted_at IS NULL`;
    const params = [];

    if (filters.company_id != null) {
      params.push(filters.company_id);
      query += ` AND b.company_id = $${params.length}`;
    }

    if (filters.status) {
      params.push(filters.status);
      query += ` AND LOWER(b.status) = LOWER($${params.length})`;
    }

    if (filters.approval_status) {
      params.push(filters.approval_status);
      query += ` AND b.approval_status = $${params.length}`;
    }

    if (filters.supplier_id) {
      params.push(filters.supplier_id);
      query += ` AND b.supplier_id = $${params.length}`;
    }

    if (filters.date_from) {
      params.push(filters.date_from);
      query += ` AND b.bill_date >= $${params.length}`;
    }

    if (filters.date_to) {
      params.push(filters.date_to);
      query += ` AND b.bill_date <= $${params.length}`;
    }

    if (filters.search) {
      params.push(`%${filters.search}%`);
      const n = params.length;
      query += ` AND (b.bill_number ILIKE $${n} OR COALESCE(p.name, b.party_name) ILIKE $${n})`;
    }

    query += ' ORDER BY b.bill_date DESC, b.bill_number DESC';

    const result = await pool.query(query, params);
    return result.rows;
  }

  async getItems(billId) {
    const result = await pool.query(
      'SELECT * FROM bill_items WHERE bill_id = $1 ORDER BY created_at',
      [billId]
    );
    return result.rows;
  }

  async approve(client, id, approvedBy) {
    const result = await client.query(
      `UPDATE bills
       SET approval_status = 'approved', status = 'approved',
           approved_by = $1, approved_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 RETURNING *`,
      [approvedBy, id]
    );
    return result.rows[0];
  }

  /**
   * Apply a payment. The balance is what the supplier is owed — net of TDS and
   * of any debit note taken off the bill — so it is reduced by the payment,
   * not recomputed from the gross (which ignored both).
   */
  async updatePayment(client, id, paidAmount) {
    const result = await client.query(
      `UPDATE bills
       SET paid_amount = COALESCE(paid_amount, 0) + $1,
           balance = GREATEST(COALESCE(balance, COALESCE(net_payable, total_amount) - COALESCE(paid_amount, 0)) - $1, 0),
           status = CASE WHEN COALESCE(balance, COALESCE(net_payable, total_amount) - COALESCE(paid_amount, 0)) - $1 <= 0.005
                         THEN 'paid' ELSE status END,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 RETURNING *`,
      [paidAmount, id]
    );
    return result.rows[0];
  }

  async linkJournalEntry(client, id, journalEntryId) {
    const result = await client.query(
      'UPDATE bills SET journal_entry_id = $1 WHERE id = $2 RETURNING *',
      [journalEntryId, id]
    );
    return result.rows[0];
  }

  async getDueSoon(days = 7, companyId = null) {
    const params = [days];
    let extra = '';
    if (companyId != null) { params.push(companyId); extra = ` AND b.company_id = $${params.length}`; }
    const result = await pool.query(
      `SELECT b.*,
              COALESCE(p.name, b.party_name) AS supplier_name,
              p.email AS supplier_email
       FROM bills b
       LEFT JOIN parties p ON p.id = b.supplier_id
       WHERE b.due_date BETWEEN CURRENT_DATE AND CURRENT_DATE + $1::integer
         AND LOWER(b.status) NOT IN ('paid', 'cancelled', 'draft', 'rejected')
         AND b.balance > 0
         AND b.deleted_at IS NULL${extra}
       ORDER BY b.due_date`,
      params
    );
    return result.rows;
  }

  async getNextNumber(client) {
    return nextBillNumber(client);
  }
}

export default new BillRepository();
