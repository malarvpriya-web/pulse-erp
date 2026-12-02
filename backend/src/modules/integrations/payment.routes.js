// backend/src/modules/integrations/payment.routes.js
import express from 'express';
import crypto  from 'crypto';
import pool    from '../../config/db.js';
import { companyOf } from '../../shared/scope.js';
import { resolveConfig } from './integrationConfig.js';
import { settleGatewayPayment } from './gatewaySettlement.js';
import { requirePermission } from '../../middlewares/auth.middleware.js';

const router = express.Router();

const getCompanyId = (req) => req.scope?.company_id ?? null;

// Finance → Payments → Payment Collection (01 Dec 26). None of these handlers
// checked a permission: any logged-in user, an employee included, could list
// every unpaid invoice with its customer's e-mail, open a checkout for it, or
// mark it paid and post a journal. Reads take finance:view; anything that
// creates an order, a link or a payment takes finance:edit.
const canView = requirePermission('finance', 'view');
const canEdit = requirePermission('finance', 'edit');

// An invoice still open for collection: not paid, cancelled or a draft, with a
// balance left. Part-paid invoices keep status 'sent' (invoiceRepo.updatePayment
// never writes 'partial') and nothing writes 'overdue', so "partial" / "overdue"
// are derived from the amounts and the due date, not read from the status.
const OPEN_INVOICE_SQL = `lower(COALESCE(i.status, '')) NOT IN ('paid', 'cancelled', 'void', 'draft')
        AND i.deleted_at IS NULL
        AND i.total_amount > COALESCE(i.paid_amount, 0)`;

// Every customer receipt, whichever screen recorded it: gateway and mark-paid
// rows in payment_transactions, and Receivables receipts (receipts + their
// invoice allocations). $1 = company (null = global super admin). The History
// tab and the "Collected This Month" KPI both read this, so they agree.
const RECEIVED_SQL = `
  SELECT 'txn-' || pt.id                         AS key,
         i.invoice_number,
         COALESCE(p.name, i.party_name, '')      AS party_name,
         pt.amount,
         pt.payment_mode,
         COALESCE(pt.transaction_id, pt.razorpay_payment_id) AS transaction_id,
         pt.paid_at,
         pt.status,
         CASE WHEN pt.payment_mode LIKE 'razorpay%' THEN 'Gateway' ELSE 'Invoices' END AS source
    FROM payment_transactions pt
    JOIN invoices i ON i.id = pt.invoice_id
    LEFT JOIN parties p ON p.id = i.customer_id
   WHERE ($1::int IS NULL OR pt.company_id = $1)
  UNION ALL
  SELECT 'rcpt-' || r.id,
         (SELECT string_agg(inv.invoice_number, ', ' ORDER BY inv.invoice_number)
            FROM receipt_allocations ra JOIN invoices inv ON inv.id = ra.invoice_id
           WHERE ra.receipt_id = r.id),
         COALESCE(p.name, ''),
         r.amount,
         r.payment_method,
         COALESCE(r.reference_number, r.receipt_number),
         r.receipt_date::timestamptz,
         'captured',
         'Receivables'
    FROM receipts r
    LEFT JOIN parties p ON p.id = r.customer_id
   WHERE r.deleted_at IS NULL AND ($1::int IS NULL OR r.company_id = $1)`;

const localMonthStart = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
};

/**
 * This tenant's Razorpay credentials.
 *
 * ⚠ PULSE-01: these four handlers read process.env.RAZORPAY_* directly, and the
 * integration config route wrote a tenant's keys INTO process.env. The result was
 * that whichever tenant saved last owned every other tenant's checkout — one
 * company's customers paying into another company's Razorpay account, and
 * /verify checking signatures with the wrong secret. Credentials are resolved
 * per company now, with the deployment's env vars as the fallback for a
 * single-tenant install that configures them in .env.
 */
async function razorpayKeys(req) {
  const c = await resolveConfig(companyOf(req), 'razorpay');
  return { keyId: c.RAZORPAY_KEY_ID || '', keySecret: c.RAZORPAY_KEY_SECRET || '' };
}

/* ─────────────────────────────────────────────────────────────────────────────
   GET /api/payments/config-status
   Returns gateway mode without exposing env var names.
───────────────────────────────────────────────────────────────────────────── */
router.get('/config-status', canView, async (req, res) => {
  const { keyId, keySecret } = await razorpayKeys(req);

  if (!keyId || !keySecret) {
    return res.json({ configured: false, mode: 'unconfigured' });
  }
  const mode = keyId.startsWith('rzp_live_') ? 'live' : 'test';
  return res.json({ configured: true, mode });
});

/* ─────────────────────────────────────────────────────────────────────────────
   GET /api/payments/unpaid-invoices
   Lists unpaid invoices scoped to the caller's company.
───────────────────────────────────────────────────────────────────────────── */
router.get('/unpaid-invoices', canView, async (req, res) => {
  const companyId = getCompanyId(req);
  try {
    const { rows } = await pool.query(`
      SELECT
        i.id,
        i.invoice_number,
        COALESCE(p.name, i.party_name, '') AS client_name,
        p.email                            AS client_email,
        i.total_amount,
        COALESCE(i.paid_amount, 0)         AS paid_amount,
        i.total_amount - COALESCE(i.paid_amount, 0) AS amount_due,
        i.due_date,
        i.status,
        CASE WHEN i.due_date < CURRENT_DATE THEN 'overdue'
             WHEN COALESCE(i.paid_amount, 0) > 0 THEN 'partial'
             ELSE 'open' END               AS collection_status,
        COALESCE(i.currency, 'INR')        AS currency,
        pgo.payment_link_url,
        pgo.payment_link_status,
        pgo.razorpay_order_id,
        pgo.id                             AS pgo_id,
        GREATEST(0,
          (CURRENT_DATE - i.due_date)::integer
        )                                  AS days_overdue
      FROM invoices i
      LEFT JOIN parties   p   ON p.id  = i.customer_id
      LEFT JOIN payment_gateway_orders pgo ON pgo.invoice_id = i.id
      WHERE ($1::int IS NULL OR i.company_id = $1)
        AND ${OPEN_INVOICE_SQL}
      ORDER BY i.due_date ASC NULLS LAST
    `, [companyId]);

    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/* ─────────────────────────────────────────────────────────────────────────────
   GET /api/payments/kpis
   Returns the 4 KPI card values for the payment gateway dashboard.
───────────────────────────────────────────────────────────────────────────── */
router.get('/kpis', canView, async (req, res) => {
  const companyId  = getCompanyId(req);
  const monthStart = localMonthStart();

  try {
    const [outstandingRes, collectedRes, overdueRes, linksRes] = await Promise.all([
      pool.query(`
        SELECT COALESCE(SUM(i.total_amount - COALESCE(i.paid_amount, 0)), 0) AS total
        FROM invoices i
        WHERE ($1::int IS NULL OR i.company_id = $1)
          AND ${OPEN_INVOICE_SQL}
      `, [companyId]),

      // Every route money comes in by, not only gateway rows — the same set the
      // History tab lists.
      pool.query(`
        SELECT COALESCE(SUM(x.amount), 0) AS total FROM (${RECEIVED_SQL}) x
        WHERE x.paid_at >= $2::date
      `, [companyId, monthStart]),

      // Open and past due. Used to count drafts too, and nothing writes 'overdue'.
      pool.query(`
        SELECT COUNT(*) AS count
        FROM invoices i
        WHERE ($1::int IS NULL OR i.company_id = $1)
          AND ${OPEN_INVOICE_SQL}
          AND i.due_date < CURRENT_DATE
      `, [companyId]),

      pool.query(`
        SELECT COUNT(*) AS count
        FROM payment_gateway_orders pgo
        JOIN invoices i ON i.id = pgo.invoice_id
        WHERE ($1::int IS NULL OR i.company_id = $1)
          AND pgo.link_sent = true
          AND pgo.created_at >= $2
      `, [companyId, monthStart]),
    ]);

    res.json({
      success: true,
      data: {
        total_outstanding:   parseFloat(outstandingRes.rows[0].total  || 0),
        collected_this_month: parseFloat(collectedRes.rows[0].total   || 0),
        overdue_count:        parseInt(overdueRes.rows[0].count        || 0),
        links_sent:           parseInt(linksRes.rows[0].count          || 0),
      },
    });
  } catch (err) {
    // Graceful degradation — zeros rather than page crash
    res.json({
      success: true,
      data: { total_outstanding: 0, collected_this_month: 0, overdue_count: 0, links_sent: 0 },
    });
  }
});

/* ─────────────────────────────────────────────────────────────────────────────
   POST /api/payments/create-order  (Razorpay checkout modal)
───────────────────────────────────────────────────────────────────────────── */
router.post('/create-order', canEdit, async (req, res) => {
  const { invoice_id, description = '' } = req.body || {};
  const companyId = getCompanyId(req);

  // The amount is the invoice's balance, read here — never the client's figure.
  // The screen sent total_amount, so a part-paid invoice was charged in full
  // again; and the invoice was never checked to be this company's.
  const { rows: [inv] } = await pool.query(
    `SELECT i.id, i.invoice_number, i.total_amount - COALESCE(i.paid_amount, 0) AS amount_due,
            COALESCE(i.currency, 'INR') AS currency
       FROM invoices i
      WHERE i.id = $1 AND ($2::int IS NULL OR i.company_id = $2) AND ${OPEN_INVOICE_SQL}`,
    [/^\d+$/.test(String(invoice_id ?? '')) ? invoice_id : null, companyId]
  );
  if (!inv) return res.status(404).json({ success: false, message: 'Open invoice not found' });
  const amount   = parseFloat(inv.amount_due);
  const currency = inv.currency;

  const { keyId, keySecret } = await razorpayKeys(req);

  if (!keyId || !keySecret) {
    if (process.env.NODE_ENV === 'production') {
      return res.status(503).json({
        success: false,
        error:   'payment_gateway_not_configured',
        message: 'Payment gateway is in test mode. Contact your administrator to enable live payments.',
      });
    }
    // Dev: a clearly labelled simulation. Nothing is written — a simulated
    // order is not money and must not show up as a collection.
    const simId = `order_sim_${Date.now()}`;
    return res.json({
      success:   true,
      simulated: true,
      order_id:  simId,
      amount:    Math.round(parseFloat(amount) * 100),
      currency,
      key_id:    'rzp_test_sim_key',
    });
  }

  try {
    const Razorpay = (await import('razorpay')).default;
    const rzp   = new Razorpay({ key_id: keyId, key_secret: keySecret });
    const desc  = description || `Invoice ${inv.invoice_number}`;
    const order = await rzp.orders.create({
      amount:  Math.round(amount * 100),
      currency,
      receipt: `INV-${inv.id}`,
      notes:   { invoice_id: String(inv.id), description: desc },
    });

    // One gateway row per invoice (the table is unique on invoice_id, which the
    // plain INSERT broke on a second attempt — swallowed by .catch, so /verify
    // then found no order and the payment never reached the invoice).
    await pool.query(
      `INSERT INTO payment_gateway_orders
         (invoice_id, company_id, razorpay_order_id, amount, currency, status, description, gateway_response)
       VALUES ($1, $2, $3, $4, $5, 'created', $6, $7)
       ON CONFLICT (invoice_id) DO UPDATE
         SET razorpay_order_id = EXCLUDED.razorpay_order_id, amount = EXCLUDED.amount,
             currency = EXCLUDED.currency, status = 'created', description = EXCLUDED.description,
             gateway_response = EXCLUDED.gateway_response, updated_at = NOW()`,
      [inv.id, companyId, order.id, amount, currency, desc, JSON.stringify(order)]
    );

    res.json({ success: true, order_id: order.id, amount: order.amount, currency: order.currency, key_id: keyId });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/* ─────────────────────────────────────────────────────────────────────────────
   POST /api/payments/create-link  (Razorpay Payment Link — send to client)
───────────────────────────────────────────────────────────────────────────── */
router.post('/create-link', canEdit, async (req, res) => {
  const { invoice_id } = req.body;
  if (!invoice_id) return res.status(400).json({ success: false, message: 'invoice_id is required' });

  const companyId = getCompanyId(req);
  const { keyId, keySecret } = await razorpayKeys(req);

  try {
    // Fetch invoice details
    const { rows: [inv] } = await pool.query(`
      SELECT i.id, i.invoice_number, i.total_amount, i.paid_amount,
             COALESCE(p.name, i.party_name, '') AS client_name,
             p.email AS client_email,
             COALESCE(i.currency, 'INR') AS currency
      FROM invoices i
      LEFT JOIN parties p ON p.id = i.customer_id
      WHERE i.id = $1
        AND ($2::int IS NULL OR i.company_id = $2)
        AND ${OPEN_INVOICE_SQL}
    `, [/^\d+$/.test(String(invoice_id)) ? invoice_id : null, companyId]);

    if (!inv) return res.status(404).json({ success: false, message: 'Open invoice not found' });

    const amountDue = parseFloat(inv.total_amount) - parseFloat(inv.paid_amount || 0);

    if (!keyId || !keySecret) {
      // ⚠ Its three sibling handlers all refuse in production; this one did not,
      // and handed back a FAKE payment link (`https://rzp.io/l/sim_…`) with
      // `success: true` while recording the link as 'sent'. In production that
      // means a customer is invoiced a URL that does not exist and the system
      // believes it chased them. Guarded to match /create-order and /verify.
      //
      // It matters more since PULSE-01: a Razorpay row that fails to decrypt now
      // resolves to no keys at all (FAIL_CLOSED_ON_DECRYPT), so this branch is
      // reachable on a key rotation, not only on an unconfigured deployment.
      if (process.env.NODE_ENV === 'production') {
        return res.status(503).json({
          success: false,
          error:   'payment_gateway_not_configured',
          message: 'Payment gateway is not configured. Contact your administrator to enable payment links.',
        });
      }
      // Dev simulation
      const fakeUrl = `https://rzp.io/l/sim_${inv.invoice_number}_${Date.now()}`;
      await pool.query(`
        INSERT INTO payment_gateway_orders
          (invoice_id, company_id, payment_link_url, payment_link_status, amount, currency, status, link_sent, link_sent_at)
        VALUES ($1, $2, $3, 'sent', $4, $5, 'simulated', true, NOW())
        ON CONFLICT (invoice_id) DO UPDATE
          SET payment_link_url = EXCLUDED.payment_link_url,
              payment_link_status = 'sent',
              link_sent = true,
              link_sent_at = NOW(),
              updated_at = NOW()
      `, [invoice_id, companyId, fakeUrl, amountDue, inv.currency]).catch(() => {});
      return res.json({ success: true, simulated: true, url: fakeUrl });
    }

    const Razorpay = (await import('razorpay')).default;
    const rzp = new Razorpay({ key_id: keyId, key_secret: keySecret });

    const linkPayload = {
      amount:      Math.round(amountDue * 100),
      currency:    inv.currency,
      description: `Payment for Invoice ${inv.invoice_number}`,
      reference_id: inv.invoice_number,
      reminder_enable: true,
      notes: { invoice_id: String(invoice_id) },
    };
    if (inv.client_email) {
      linkPayload.customer = { email: inv.client_email, name: inv.client_name };
      linkPayload.notify   = { email: true };
    }

    const link = await rzp.paymentLink.create(linkPayload);

    await pool.query(`
      INSERT INTO payment_gateway_orders
        (invoice_id, company_id, payment_link_id, payment_link_url, payment_link_status,
         amount, currency, status, link_sent, link_sent_at, gateway_response)
      VALUES ($1, $2, $3, $4, 'sent', $5, $6, 'link_created', true, NOW(), $7)
      ON CONFLICT (invoice_id) DO UPDATE
        SET payment_link_id     = EXCLUDED.payment_link_id,
            payment_link_url    = EXCLUDED.payment_link_url,
            payment_link_status = 'sent',
            link_sent           = true,
            link_sent_at        = NOW(),
            gateway_response    = EXCLUDED.gateway_response,
            updated_at          = NOW()
    `, [invoice_id, companyId, link.id, link.short_url, amountDue, inv.currency, JSON.stringify(link)]).catch(() => {});

    res.json({ success: true, url: link.short_url, link_id: link.id });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/* ─────────────────────────────────────────────────────────────────────────────
   POST /api/payments/verify  (HMAC signature verification after checkout)
───────────────────────────────────────────────────────────────────────────── */
router.post('/verify', canEdit, async (req, res) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return res.status(400).json({ success: false, message: 'order_id, payment_id, and signature are required' });
  }

  const companyId = getCompanyId(req);
  // The secret that signs the verification HMAC must be the SAME tenant's secret
  // that created the order, or every payment fails to verify (or worse, verifies
  // against a neighbour's key).
  const { keySecret } = await razorpayKeys(req);

  if (!keySecret) {
    if (process.env.NODE_ENV === 'production') {
      return res.status(503).json({ success: false, error: 'payment_gateway_not_configured' });
    }
    // Dev: allow simulated payments
    return res.json({ success: true, payment_id: razorpay_payment_id, simulated: true });
  }

  const expected = crypto
    .createHmac('sha256', keySecret)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest('hex');

  if (expected !== razorpay_signature) {
    return res.status(400).json({ success: false, message: 'Payment signature verification failed' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // One rule for checkout and webhook: the row is locked, a payment already
    // settled (a retry, a double-click, or the webhook having got there first)
    // writes nothing again, the invoice gets what was collected, and the
    // transaction and its journal are written here (gatewaySettlement.js).
    const r = await settleGatewayPayment(client, { orderId: razorpay_order_id },
      { id: razorpay_payment_id, mode: 'razorpay' }, companyId);
    if (r.status === 'not_found') {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Payment order not found' });
    }
    await client.query('COMMIT');
    res.json({ success: true, payment_id: razorpay_payment_id });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ success: false, message: err.message });
  } finally {
    client.release();
  }
});

/* ─────────────────────────────────────────────────────────────────────────────
   PATCH /api/payments/mark-paid — RETIRED 01 Dec 26
   A third way to record a customer receipt (beside Receivables → Invoices
   "Mark Paid" and Customer Outstanding "Record Payment"), always for the full
   balance, with no permission check and no company check on the invoice id:
   a user could mark another company's invoice paid and post the journal into
   their own books. Manual receipts are recorded in Receivables.
───────────────────────────────────────────────────────────────────────────── */
router.patch('/mark-paid', canEdit, (req, res) => res.status(410).json({
  success: false,
  code:    'RECEIPT_MOVED',
  message: 'Record a manual receipt in Finance → Receivables → Customer Outstanding (Record Payment).',
}));

/* ─────────────────────────────────────────────────────────────────────────────
   GET /api/payments/history
   Every receipt in the company (gateway, Invoices mark-paid, Receivables
   receipts) between `from` and `to`, both inclusive (YYYY-MM-DD).
───────────────────────────────────────────────────────────────────────────── */
router.get('/history', canView, async (req, res) => {
  const companyId = getCompanyId(req);
  const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
  const { from, to } = req.query;
  if ((from && !isDate(from)) || (to && !isDate(to))) {
    return res.status(400).json({ success: false, message: 'from / to must be YYYY-MM-DD' });
  }

  // `to` used to be compared as midnight, so everything paid ON that day was
  // left out — including today, with the default range.
  try {
    const { rows } = await pool.query(`
      SELECT * FROM (${RECEIVED_SQL}) x
       WHERE x.paid_at >= $2::date
         AND ($3::date IS NULL OR x.paid_at < $3::date + 1)
       ORDER BY x.paid_at DESC
       LIMIT 500
    `, [companyId, from || localMonthStart(), to || null]);

    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

export default router;
