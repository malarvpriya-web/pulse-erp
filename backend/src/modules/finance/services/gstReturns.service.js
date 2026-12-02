// GSTR-1 / GSTR-3B figures — ONE source (1 Dec 26, Finance → Tax & Compliance).
//
// The JSON endpoints and the CSV exports each had their own SQL and disagreed:
//  • drafts were counted (status != 'cancelled' only) while GSTR-9 excluded them;
//  • credit notes (reduce output tax) and debit notes with ITC reversal were
//    never in either return;
//  • RCM liability (Table 3.1(d)) was absent — the RCM table endpoint queried a
//    company_id column that did not exist;
//  • the 3B export set ITC off head-by-head (IGST only against IGST), the JSON
//    used the Section 49 order — two different "net payable" figures.

const n = (v) => Math.round((Number(v) || 0) * 100) / 100;
const INVOICE_LIVE = `LOWER(COALESCE(i.status, '')) NOT IN ('draft', 'cancelled', 'void')`;
const BILL_LIVE = `b.deleted_at IS NULL AND LOWER(COALESCE(b.status, '')) NOT IN ('draft', 'cancelled', 'rejected')`;

export function parsePeriod(period) {
  if (!/^\d{6}$/.test(String(period || ''))) return null;
  const month = Number(period.slice(0, 2));
  const year = Number(period.slice(2));
  if (month < 1 || month > 12 || year < 2000) return null;
  const from = `${year}-${String(month).padStart(2, '0')}-01`;
  return { month, year, from };
}

/** GSTR-1: invoices + credit notes of the month, B2B/B2C split, HSN summary. */
export async function gstr1Data(db, companyId, period) {
  const p = parsePeriod(period);
  const { rows } = await db.query(`
    SELECT i.id, i.invoice_number, i.invoice_date, i.total_amount, i.status,
           p.name AS party_name, p.gstin AS party_gstin, p.state AS party_state,
           COALESCE(i.cgst, 0)::float AS cgst, COALESCE(i.sgst, 0)::float AS sgst, COALESCE(i.igst, 0)::float AS igst,
           (i.total_amount - COALESCE(i.cgst,0) - COALESCE(i.sgst,0) - COALESCE(i.igst,0))::float AS taxable_value,
           COALESCE(i.gst_rate, 0)::float AS gst_rate, COALESCE(NULLIF(i.hsn_sac, ''), '—') AS hsn_sac,
           COALESCE(i.reverse_charge, false) AS reverse_charge, i.irn
      FROM invoices i
      LEFT JOIN parties p ON i.customer_id = p.id
     WHERE i.invoice_date >= $1::date AND i.invoice_date < ($1::date + INTERVAL '1 month')
       AND i.company_id = $2 AND ${INVOICE_LIVE}
     ORDER BY i.invoice_date, i.invoice_number`, [p.from, companyId]);

  const { rows: notes } = await db.query(`
    SELECT c.id, c.credit_note_number AS note_number, c.credit_note_date AS note_date, c.reason,
           COALESCE(c.party_name, pp.name) AS party_name, COALESCE(c.party_gstin, pp.gstin) AS party_gstin,
           inv.invoice_number AS original_invoice,
           COALESCE(c.taxable_value, 0)::float AS taxable_value, COALESCE(c.cgst, 0)::float AS cgst,
           COALESCE(c.sgst, 0)::float AS sgst, COALESCE(c.igst, 0)::float AS igst, COALESCE(c.total_amount, 0)::float AS total_amount
      FROM credit_notes c
      LEFT JOIN invoices inv ON inv.id = c.original_invoice_id
      LEFT JOIN parties pp ON pp.id = inv.customer_id
     WHERE c.company_id = $2 AND c.deleted_at IS NULL AND c.status = 'issued'
       AND c.credit_note_date >= $1::date AND c.credit_note_date < ($1::date + INTERVAL '1 month')
     ORDER BY c.credit_note_date`, [p.from, companyId]).catch(() => ({ rows: [] }));

  const b2b = rows.filter(r => r.party_gstin);
  const b2c = rows.filter(r => !r.party_gstin);
  const hsnMap = new Map();
  for (const r of rows) {
    const k = `${r.hsn_sac}|${r.gst_rate}`;
    const h = hsnMap.get(k) || { hsn_sac: r.hsn_sac, gst_rate: r.gst_rate, invoices: 0, taxable_value: 0, igst: 0, cgst: 0, sgst: 0 };
    h.invoices += 1; h.taxable_value += r.taxable_value; h.igst += r.igst; h.cgst += r.cgst; h.sgst += r.sgst;
    hsnMap.set(k, h);
  }
  const sum = (list, k) => n(list.reduce((s, r) => s + (Number(r[k]) || 0), 0));
  return {
    summary: {
      period,
      b2b_invoices: b2b.length,
      b2c_invoices: b2c.length,
      credit_notes: notes.length,
      total_taxable_value: sum(rows, 'taxable_value'),
      total_igst: sum(rows, 'igst'),
      total_cgst: sum(rows, 'cgst'),
      total_sgst: sum(rows, 'sgst'),
      credit_note_tax: n(sum(notes, 'igst') + sum(notes, 'cgst') + sum(notes, 'sgst')),
      missing_hsn: rows.filter(r => r.hsn_sac === '—').length,
    },
    b2b, b2c, credit_notes: notes, invoices: rows,
    hsn: [...hsnMap.values()].map(h => ({ ...h, taxable_value: n(h.taxable_value), igst: n(h.igst), cgst: n(h.cgst), sgst: n(h.sgst) })),
  };
}

/** Section 49 set-off of ITC against output tax. Returns what is left to pay per head. */
export function setOff(liab, itc) {
  let [L_i, L_c, L_s] = [liab.igst, liab.cgst, liab.sgst];
  let [I_i, I_c, I_s] = [itc.igst, itc.cgst, itc.sgst];
  const use = (l, i) => { const u = Math.min(l, i); return [l - u, i - u]; };
  // IGST credit → IGST, then CGST, then SGST
  [L_i, I_i] = use(L_i, I_i); [L_c, I_i] = use(L_c, I_i); [L_s, I_i] = use(L_s, I_i);
  // CGST credit → CGST, then IGST (never SGST)
  [L_c, I_c] = use(L_c, I_c); [L_i, I_c] = use(L_i, I_c);
  // SGST credit → SGST, then IGST (never CGST)
  [L_s, I_s] = use(L_s, I_s); [L_i, I_s] = use(L_i, I_s);
  return {
    igst_payable: n(Math.max(0, L_i)), cgst_payable: n(Math.max(0, L_c)), sgst_payable: n(Math.max(0, L_s)),
    itc_carried_forward: { igst: n(I_i), cgst: n(I_c), sgst: n(I_s) },
  };
}

/** GSTR-3B for a month. */
export async function gstr3bData(db, companyId, period) {
  const p = parsePeriod(period);
  const one = async (sql) => (await db.query(sql, [p.from, companyId]).catch(() => ({ rows: [{}] }))).rows[0] || {};
  const sales = await one(`
    SELECT COALESCE(SUM(i.total_amount - COALESCE(i.cgst,0) - COALESCE(i.sgst,0) - COALESCE(i.igst,0)), 0)::float AS taxable_value,
           COALESCE(SUM(i.igst), 0)::float AS igst, COALESCE(SUM(i.cgst), 0)::float AS cgst, COALESCE(SUM(i.sgst), 0)::float AS sgst,
           COUNT(*)::int AS docs
      FROM invoices i
     WHERE i.invoice_date >= $1::date AND i.invoice_date < ($1::date + INTERVAL '1 month') AND i.company_id = $2 AND ${INVOICE_LIVE}`);
  const cn = await one(`
    SELECT COALESCE(SUM(taxable_value), 0)::float AS taxable_value, COALESCE(SUM(igst), 0)::float AS igst,
           COALESCE(SUM(cgst), 0)::float AS cgst, COALESCE(SUM(sgst), 0)::float AS sgst, COUNT(*)::int AS docs
      FROM credit_notes
     WHERE credit_note_date >= $1::date AND credit_note_date < ($1::date + INTERVAL '1 month')
       AND company_id = $2 AND deleted_at IS NULL AND status = 'issued'`);
  const purchases = await one(`
    SELECT COALESCE(SUM(COALESCE(b.subtotal, b.total_amount - COALESCE(b.cgst,0) - COALESCE(b.sgst,0) - COALESCE(b.igst,0))), 0)::float AS taxable_value,
           COALESCE(SUM(b.igst), 0)::float AS igst, COALESCE(SUM(b.cgst), 0)::float AS cgst, COALESCE(SUM(b.sgst), 0)::float AS sgst,
           COUNT(*)::int AS docs
      FROM bills b
     WHERE b.bill_date >= $1::date AND b.bill_date < ($1::date + INTERVAL '1 month') AND b.company_id = $2 AND ${BILL_LIVE}
       AND NOT COALESCE(b.is_rcm, false)`);
  const dn = await one(`
    SELECT COALESCE(SUM(igst), 0)::float AS igst, COALESCE(SUM(cgst), 0)::float AS cgst, COALESCE(SUM(sgst), 0)::float AS sgst, COUNT(*)::int AS docs
      FROM debit_notes
     WHERE debit_note_date >= $1::date AND debit_note_date < ($1::date + INTERVAL '1 month')
       AND company_id = $2 AND deleted_at IS NULL AND LOWER(COALESCE(status, '')) NOT IN ('draft', 'cancelled')
       AND COALESCE(itc_reversal, true)`);
  const rcm = await one(`
    SELECT COALESCE(SUM(taxable_value), 0)::float AS taxable_value, COALESCE(SUM(igst_amount), 0)::float AS igst,
           COALESCE(SUM(cgst_amount), 0)::float AS cgst, COALESCE(SUM(sgst_amount), 0)::float AS sgst, COUNT(*)::int AS docs
      FROM rcm_self_invoices
     WHERE invoice_date >= $1::date AND invoice_date < ($1::date + INTERVAL '1 month') AND company_id = $2`);

  const g = (o, k) => Number(o?.[k] || 0);
  // 3.1(a) outward taxable supplies, net of credit notes issued in the month
  const outward = {
    taxable_value: n(g(sales, 'taxable_value') - g(cn, 'taxable_value')),
    igst: n(g(sales, 'igst') - g(cn, 'igst')), cgst: n(g(sales, 'cgst') - g(cn, 'cgst')), sgst: n(g(sales, 'sgst') - g(cn, 'sgst')),
  };
  outward.total_tax = n(outward.igst + outward.cgst + outward.sgst);
  const rcmRow = { taxable_value: n(g(rcm, 'taxable_value')), igst: n(g(rcm, 'igst')), cgst: n(g(rcm, 'cgst')), sgst: n(g(rcm, 'sgst')) };
  rcmRow.total_tax = n(rcmRow.igst + rcmRow.cgst + rcmRow.sgst);
  // 4(A)(5) all other ITC + 4(A)(3) RCM ITC; 4(B) reversal on debit notes
  const itcGross = { igst: n(g(purchases, 'igst') + rcmRow.igst), cgst: n(g(purchases, 'cgst') + rcmRow.cgst), sgst: n(g(purchases, 'sgst') + rcmRow.sgst) };
  const reversal = { igst: n(g(dn, 'igst')), cgst: n(g(dn, 'cgst')), sgst: n(g(dn, 'sgst')) };
  const itc = { igst: n(Math.max(0, itcGross.igst - reversal.igst)), cgst: n(Math.max(0, itcGross.cgst - reversal.cgst)), sgst: n(Math.max(0, itcGross.sgst - reversal.sgst)) };
  itc.total_itc = n(itc.igst + itc.cgst + itc.sgst);
  // RCM tax must be paid in cash (it cannot be set off with ITC) — liability of
  // the month = outward tax (set off with ITC) + RCM tax (cash).
  const liab = { igst: Math.max(0, outward.igst), cgst: Math.max(0, outward.cgst), sgst: Math.max(0, outward.sgst) };
  const so = setOff(liab, itc);
  const cashRcm = rcmRow.total_tax;
  return {
    period,
    outward_supplies: outward,
    sales_before_notes: { taxable_value: n(g(sales, 'taxable_value')), igst: n(g(sales, 'igst')), cgst: n(g(sales, 'cgst')), sgst: n(g(sales, 'sgst')), docs: g(sales, 'docs') },
    credit_notes: { taxable_value: n(g(cn, 'taxable_value')), igst: n(g(cn, 'igst')), cgst: n(g(cn, 'cgst')), sgst: n(g(cn, 'sgst')), docs: g(cn, 'docs') },
    rcm_inward: { ...rcmRow, docs: g(rcm, 'docs') },
    itc_gross: { ...itcGross, docs: g(purchases, 'docs') },
    itc_reversed: { ...reversal, docs: g(dn, 'docs') },
    itc_available: itc,
    igst_payable: n(so.igst_payable + rcmRow.igst),
    cgst_payable: n(so.cgst_payable + rcmRow.cgst),
    sgst_payable: n(so.sgst_payable + rcmRow.sgst),
    net_tax_payable: n(so.igst_payable + so.cgst_payable + so.sgst_payable + cashRcm),
    rcm_cash: cashRcm,
    itc_carried_forward: so.itc_carried_forward,
  };
}
