// backend/src/routes/webhooks.routes.js
// Public webhook endpoints — mounted BEFORE verifyToken in server.js (no JWT auth)
import { Router } from 'express';
import crypto from 'crypto';
import pool from '../modules/shared/db.js';
import { auditMutations } from '../middlewares/auditMutations.js';
import { resolveConfig } from '../modules/integrations/integrationConfig.js';
import { settleGatewayPayment } from '../modules/integrations/gatewaySettlement.js';

/*
 * The audit floor is mounted PER ROUTE here, not on the router, because the
 * two handlers belong to different modules: zoho-sign settles a signature and
 * razorpay settles money. Labelling both the same would file a payment under
 * `documents` and break every audit query that trusts the label — §8c's rule
 * that a wrong module label is worse than no label at all.
 *
 * These run without a JWT (a payment provider has no ERP login), so the floor
 * records userId null. That is the honest actor: the row still carries the
 * route, the payload and the resulting status, which is what makes an
 * externally-triggered change reconstructable at all. Request bodies pass
 * through the middleware's redact(), so a provider signature in the payload
 * is stored as [REDACTED].
 */

const router = Router();

/**
 * ── Webhook signature verification: FAIL CLOSED ──────────────────────────────
 *
 * PULSE-01 remaining risk 4 was "webhook secrets are env-only". Closing it
 * surfaced two worse problems in the checks themselves:
 *
 *  1. `/zoho-sign` verified only `if (secret) { if (incomingSig) { ... } }`.
 *     A caller who simply OMITTED the signature header skipped verification
 *     entirely — so anyone could POST a forged REQUEST_COMPLETED and mark any
 *     document signed, with a secret correctly configured.
 *  2. BOTH handlers skipped verification when no secret was configured at all.
 *     A deployment that had not set RAZORPAY_WEBHOOK_SECRET would accept any
 *     forged `payment.captured` and mark invoices paid — unauthenticated
 *     financial fraud, reachable by anyone who knows the URL.
 *
 * Now: a missing signature is a rejection, and a missing SECRET is a rejection in
 * production. Development still allows an unsigned call so a provider sandbox can
 * be wired up locally, but it says so loudly every time.
 *
 * ⚠ The tenant is selected from UNVERIFIED payload data (the request/order id) —
 * deliberately, and it is safe: it only chooses WHICH secret the HMAC is checked
 * against, and the HMAC still has to pass. Pointing a forged call at another
 * tenant's row does not help an attacker who does not hold that tenant's secret.
 */
const SIGNATURE_ALGO = 'sha256';

function timingSafeEqualHex(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  // timingSafeEqual throws on a length mismatch, which is itself an answer.
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * @returns {{ ok: true } | { ok: false, status: number, error: string }}
 */
function verifyWebhook({ provider, secret, signature, rawBody, res: _res }) {
  const isProduction = process.env.NODE_ENV === 'production';

  if (!secret) {
    if (isProduction) {
      console.error(JSON.stringify({
        ts: new Date().toISOString(), level: 'ERROR', event: 'webhook_secret_missing',
        provider,
        message: `No webhook secret is configured for ${provider}. The request was REJECTED rather than trusted. ` +
                 'Set it under Integrations for the tenant, or in the server environment.',
      }));
      return { ok: false, status: 503, error: 'webhook_not_configured' };
    }
    console.warn(JSON.stringify({
      ts: new Date().toISOString(), level: 'WARN', event: 'webhook_unverified',
      provider,
      message: `No webhook secret configured for ${provider} — accepting an UNVERIFIED payload because this is not production. ` +
               'This would be rejected in production.',
    }));
    return { ok: true, unverified: true };
  }

  if (!signature) {
    console.warn(`[Webhook/${provider}] No signature header — rejected`);
    return { ok: false, status: 401, error: 'Missing webhook signature' };
  }

  const expected = crypto.createHmac(SIGNATURE_ALGO, secret).update(rawBody).digest('hex');
  if (!timingSafeEqualHex(signature, expected)) {
    console.warn(`[Webhook/${provider}] Signature mismatch — rejected`);
    return { ok: false, status: 401, error: 'Invalid webhook signature' };
  }
  return { ok: true };
}

// ── POST /webhooks/zoho-sign — RETIRED ────────────────────────────────────────
// Zoho Sign was removed 26 Nov 26 (owner); e-signing is native (/signatures).
router.post('/zoho-sign', (req, res) => res.status(410).json({ error: 'Zoho Sign integration was removed.', code: 'GONE' }));

// ── POST /webhooks/razorpay ───────────────────────────────────────────────────
// Razorpay Dashboard → Settings → Webhooks: point it at /api/webhooks/razorpay
// and save the secret under Integrations → Razorpay (RAZORPAY_WEBHOOK_SECRET).
//
// Rebuilt 01 Dec 26. The old handler listened for 'payment.link.paid' (Razorpay
// sends 'payment_link.paid', so a link payment never closed its invoice), found
// the tenant only by order id (link payments have none here, so the signature
// was checked against the wrong secret), set paid_amount = total_amount whatever
// was received, posted no journal, swallowed every database error and could
// record a payment /verify had already recorded. Now every capture goes through
// settleGatewayPayment() — the same rule as /verify — in one transaction, and a
// failure answers 500 so Razorpay retries (settling is idempotent).
//
// Events:
//   payment.captured           checkout payment (order id) → settle
//   payment_link.paid          payment-link payment (link id) → settle
//   payment.failed             order → failed
//   payment_link.expired / .cancelled → link status
//   refund.created             logged (a credit note is raised in Receivables)
router.post('/razorpay', auditMutations('finance'), async (req, res) => {
  const event   = req.body?.event   || '';
  const payload = req.body?.payload || {};
  const paymentEntity = payload?.payment?.entity || payload?.payment_link?.entity?.payment || {};
  const linkId  = payload?.payment_link?.entity?.id || null;
  const orderId = paymentEntity.order_id || null;

  // The gateway row names the tenant whose webhook secret must sign this call —
  // found by order id or payment-link id. Unverified input, used ONLY to pick
  // the secret; the HMAC still has to pass (see verifyWebhook).
  let webhookCompanyId = null;
  if (orderId || linkId) {
    const { rows } = await pool.query(
      `SELECT company_id FROM payment_gateway_orders
        WHERE ($1::text IS NOT NULL AND razorpay_order_id = $1) OR ($2::text IS NOT NULL AND payment_link_id = $2)
        LIMIT 1`, [orderId, linkId]).catch(() => ({ rows: [] }));
    webhookCompanyId = rows[0]?.company_id ?? null;
  }
  const { RAZORPAY_WEBHOOK_SECRET: tenantWebhookSecret } =
    await resolveConfig(webhookCompanyId, 'razorpay').catch(() => ({}));
  const verdict = verifyWebhook({
    provider: 'Razorpay',
    secret: tenantWebhookSecret || process.env.RAZORPAY_WEBHOOK_SECRET,
    signature: req.headers['x-razorpay-signature'] || '',
    rawBody: req.rawBody || JSON.stringify(req.body),
  });
  if (!verdict.ok) return res.status(verdict.status).json({ error: verdict.error });

  console.log(`[Webhook/Razorpay] event=${event}`);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let outcome = 'ignored';

    if (event === 'payment.captured' || event === 'payment_link.paid' || event === 'payment.link.paid') {
      const payment = {
        id: paymentEntity.id || null,
        amount: paymentEntity.amount != null ? Number(paymentEntity.amount) / 100 : null,
        mode: linkId ? 'razorpay_link' : 'razorpay',
      };
      // A link payment also raises payment.captured for an order this system
      // never created; payment_link.paid settles it by link id.
      const where = linkId ? { linkId } : { orderId };
      const r = await settleGatewayPayment(client, where, payment);
      outcome = r.status;
    } else if (event === 'payment.failed' && orderId) {
      await client.query(
        `UPDATE payment_gateway_orders SET status = 'failed', updated_at = NOW()
          WHERE razorpay_order_id = $1 AND status <> 'paid'`, [orderId]);
      outcome = 'failed';
    } else if ((event === 'payment_link.expired' || event === 'payment_link.cancelled') && linkId) {
      await client.query(
        `UPDATE payment_gateway_orders SET payment_link_status = $2, updated_at = NOW()
          WHERE payment_link_id = $1 AND status <> 'paid'`, [linkId, event.split('.')[1]]);
      outcome = 'link_closed';
    } else if (event === 'refund.created') {
      const refund = payload?.refund?.entity || {};
      console.log(`[Webhook/Razorpay] refund.created amount=${(refund.amount || 0) / 100} id=${refund.id}`);
      outcome = 'logged';
    }

    await client.query('COMMIT');
    res.json({ status: 'ok', event, outcome });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[Webhook/Razorpay]', e.message);
    // 500 so Razorpay retries; settling is idempotent, a retry cannot double-post.
    res.status(500).json({ status: 'error', message: e.message });
  } finally {
    client.release();
  }
});

export default router;
