/**
 * revenue-chain-samples-2026-12-07.mjs — sample tags so the Marketing, CRM and
 * Sales pages that depend on the campaign thread and on tenders show something
 * (owner, 7 Dec 26: "yes fix all"; standing rule: 1–2 sample rows per page).
 *
 *   node scripts/samples/revenue-chain-samples-2026-12-07.mjs
 *
 * It creates no records. It tags existing SEED/sample rows only:
 *   · Campaign "SEED Marketing Campaigns 1" ← enquiries 1 + 5, their deals
 *     (opportunities 1 + 5) and the quotation raised from deal 5. The leads
 *     trigger recounts the campaign's enquiry count (2).
 *   · Campaign "SEED Marketing Campaigns 2" ← quotation QT-0011 and its
 *     dispatched order SO-0187, so Orders Won/Lost and campaign ROI read a
 *     real booked order.
 *   · Tenders tab ← deals 2 and 5 (which already carry tender documents) get a
 *     "(Sample)" tender number, portal, bid type, deadline and EMD.
 *   · Upcoming Closures ← open deals 1 and 3 get a close date in the next
 *     30 days (only if theirs has passed); the other open deals stay overdue.
 *
 * Every row is checked to belong to the campaign's company before it is
 * touched. Idempotent. Undo: set campaign_id = NULL on those rows and clear the
 * tender fields where tender_number LIKE '(Sample)%'.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import dotenv from 'dotenv';

const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(here, '../../.env'), quiet: true });

const pool = new pg.Pool({
  host: process.env.DB_HOST, port: process.env.DB_PORT, database: process.env.DB_NAME,
  user: process.env.DB_USER, password: process.env.DB_PASSWORD,
});

const CAMPAIGN_1 = 'SEED Marketing Campaigns 1';
const CAMPAIGN_2 = 'SEED Marketing Campaigns 2';

async function one(c, sql, params, what) {
  const { rows } = await c.query(sql, params);
  if (rows.length !== 1) throw new Error(`${what}: expected 1 row, got ${rows.length}`);
  return rows[0];
}

const c = await pool.connect();
try {
  await c.query('BEGIN');
  const k1 = await one(c, `SELECT id, company_id FROM marketing_campaigns WHERE campaign_name = $1`, [CAMPAIGN_1], CAMPAIGN_1);
  const k2 = await one(c, `SELECT id, company_id FROM marketing_campaigns WHERE campaign_name = $1`, [CAMPAIGN_2], CAMPAIGN_2);
  const co = k1.company_id;
  if (k2.company_id !== co) throw new Error('the two sample campaigns are in different companies');

  const tag = async (table, ids, campaignId) => {
    const { rowCount } = await c.query(
      `UPDATE ${table} SET campaign_id = $1, updated_at = NOW()
        WHERE id = ANY($2) AND company_id = $3 AND deleted_at IS NULL`, [campaignId, ids, co]);
    if (rowCount !== ids.length) throw new Error(`${table} ${ids}: only ${rowCount} in company ${co}`);
    console.log(`  ${table} ${ids.join(', ')} → campaign ${campaignId}`);
  };

  // Campaign 1: enquiry → deal → quotation.
  await tag('leads', [1, 5], k1.id);
  await tag('opportunities', [1, 5], k1.id);
  const q5 = await one(c, `SELECT id FROM quotations WHERE opportunity_id = 5 AND company_id = $1 AND deleted_at IS NULL`, [co], 'quotation of deal 5');
  await tag('quotations', [q5.id], k1.id);

  // Campaign 2: a direct quotation and the order booked from it.
  const qt11 = await one(c, `SELECT id FROM quotations WHERE quotation_number = 'QT-0011' AND company_id = $1 AND deleted_at IS NULL`, [co], 'QT-0011');
  await tag('quotations', [qt11.id], k2.id);
  const so = await one(c, `SELECT id FROM sales_orders WHERE quotation_id = $1 AND company_id = $2 AND deleted_at IS NULL`, [qt11.id, co], 'order from QT-0011');
  await tag('sales_orders', [so.id], k2.id);

  // Two sample tenders on deals that already hold tender documents.
  const tenders = [
    { id: 2, no: '(Sample) GEM/2026/B/4410', src: 'GeM', bid: 'open', deadline: '2026-12-18', emd: 10800, emdStatus: 'paid' },
    { id: 5, no: '(Sample) CPPP/2027/T/0192', src: 'CPPP', bid: 'limited', deadline: '2027-01-15', emd: 7200, emdStatus: 'exempt' },
  ];
  for (const t of tenders) {
    const { rowCount } = await c.query(
      `UPDATE opportunities
          SET tender_number = $2, tender_source = $3, bid_type = $4, submission_deadline = $5::date,
              emd_amount = $6, emd_status = $7, updated_at = NOW()
        WHERE id = $1 AND company_id = $8 AND deleted_at IS NULL
          AND (tender_number IS NULL OR tender_number LIKE '(Sample)%')`,
      [t.id, t.no, t.src, t.bid, t.deadline, t.emd, t.emdStatus, co]);
    console.log(`  opportunity ${t.id} tender ${rowCount ? t.no : '(skipped: has a real tender number)'}`);
  }

  // Upcoming Closures (Sales Command Center) lists open deals closing in the
  // next 30 days; every open sample deal's date had passed. Two move forward,
  // the rest stay overdue so "Overdue Deals" keeps a sample too.
  for (const [id, days] of [[1, 12], [3, 25]]) {
    const { rowCount } = await c.query(
      `UPDATE opportunities SET expected_closing_date = CURRENT_DATE + $2::int, updated_at = NOW()
        WHERE id = $1 AND company_id = $3 AND deleted_at IS NULL
          AND LOWER(stage) NOT IN ('won', 'lost') AND expected_closing_date < CURRENT_DATE`,
      [id, days, co]);
    console.log(`  opportunity ${id} close date ${rowCount ? `→ today + ${days} days` : '(already current — kept)'}`);
  }

  await c.query('COMMIT');
  const { rows } = await c.query(
    `SELECT campaign_name, actual_leads FROM marketing_campaigns WHERE id = ANY($1) ORDER BY id`, [[k1.id, k2.id]]);
  console.log('Campaign enquiry counts (trigger):', rows.map(r => `${r.campaign_name}=${r.actual_leads}`).join(', '));
} catch (e) {
  await c.query('ROLLBACK');
  console.error('Rolled back:', e.message);
  process.exitCode = 1;
} finally {
  c.release();
  await pool.end();
}
