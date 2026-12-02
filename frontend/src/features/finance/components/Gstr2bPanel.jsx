// GST → GSTR-2B Match (27 Nov 26). Compares the GSTR-2B the portal published
// for a month with the purchase bills in Pulse, so input credit is claimed only
// on invoices the supplier has actually filed. Read-only: POST
// /gst/gstr2b/reconcile stores nothing.
import { useState } from 'react';
import api from '@/services/api/client';
import { parseCsv, parseAmount, parseDate } from '../bankStatementCsv';

const inr = (n) => `₹${(Number(n) || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

/** Portal GSTR-2B JSON (docdata.b2b[].inv[].items[]) or GSTR-2A (b2b[].inv[].itms[].itm_det) or a CSV. */
export function parse2b(text) {
  const t = String(text || '').trim();
  if (t.startsWith('{')) {
    const j = JSON.parse(t);
    const b2b = j?.data?.docdata?.b2b || j?.docdata?.b2b || j?.b2b || [];
    const out = [];
    for (const s of b2b) for (const inv of s.inv || []) {
      const items = (inv.items || []).map(i => ({ tx: i.txval, i: i.igst, c: i.cgst, s: i.sgst }))
        .concat((inv.itms || []).map(i => ({ tx: i.itm_det?.txval, i: i.itm_det?.iamt, c: i.itm_det?.camt, s: i.itm_det?.samt })));
      const sum = (k) => items.reduce((a, x) => a + (Number(x[k]) || 0), 0);
      out.push({ gstin: s.ctin, supplier: s.trdnm || null, invoice_number: inv.inum, invoice_date: parseDate(inv.dt),
        taxable: sum('tx'), igst: sum('i'), cgst: sum('c'), sgst: sum('s') });
    }
    return out;
  }
  const rows = parseCsv(t);
  const hIdx = rows.findIndex(r => r.some(c => /gstin/i.test(c)) && r.some(c => /invoice/i.test(c)));
  if (hIdx < 0) throw new Error('Could not find GSTIN and Invoice number columns.');
  const h = rows[hIdx].map(c => c.toLowerCase());
  const at = (re) => h.findIndex(c => re.test(c));
  const ci = { g: at(/gstin/), n: at(/invoice\s*(no|number)/), d: at(/invoice\s*date|^date/), tx: at(/taxable/), i: at(/integrated|igst/), c: at(/central|cgst/), s: at(/state|sgst|ut tax/) };
  return rows.slice(hIdx + 1).filter(r => r[ci.g] && r[ci.n]).map(r => ({
    gstin: r[ci.g], invoice_number: r[ci.n], invoice_date: ci.d >= 0 ? parseDate(r[ci.d]) : null,
    taxable: parseAmount(r[ci.tx]), igst: parseAmount(r[ci.i]), cgst: parseAmount(r[ci.c]), sgst: parseAmount(r[ci.s]),
  }));
}

export default function Gstr2bPanel() {
  const now = new Date();
  const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const [period, setPeriod] = useState(`${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}`);
  const [res, setRes] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const onFile = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async (ev) => {
      setErr(''); setRes(null); setBusy(true);
      try {
        const rows = parse2b(ev.target.result);
        const r = await api.post('/gst/gstr2b/reconcile', { period, rows });
        setRes(r.data);
      } catch (x) { setErr(x.response?.data?.error || x.message || 'Could not read the file.'); }
      finally { setBusy(false); }
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const th = { textAlign: 'left', padding: '6px 8px', fontSize: 12, color: '#6b7280', borderBottom: '1px solid #e9e4ff' };
  const td = { padding: '6px 8px', fontSize: 13, borderBottom: '1px solid #f5f3ff' };
  const tdR = { ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums' };
  const Section = ({ title, note, rows, cols }) => rows.length === 0 ? null : (
    <div style={{ marginTop: 18 }}>
      <h4 style={{ margin: '0 0 2px', fontSize: 14, color: '#1e1b4b' }}>{title} ({rows.length})</h4>
      {note && <p style={{ margin: '0 0 6px', fontSize: 12.5, color: '#6b7280' }}>{note}</p>}
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{cols.map(c => <th key={c[0]} style={c[2] ? { ...th, textAlign: 'right' } : th}>{c[0]}</th>)}</tr></thead>
          <tbody>{rows.map((r, i) => <tr key={i}>{cols.map(c => <td key={c[0]} style={c[2] ? tdR : td}>{c[1](r)}</td>)}</tr>)}</tbody>
        </table>
      </div>
    </div>
  );

  const s = res?.summary;
  return (
    <div style={{ background: '#fff', border: '1px solid #ece8fb', borderRadius: 12, padding: 20 }}>
      <h3 style={{ margin: '0 0 4px', color: '#1e1b4b' }}>GSTR-2B match</h3>
      <p style={{ margin: '0 0 14px', fontSize: 13, color: '#6b7280' }}>
        Download GSTR-2B for the month from the GST portal (Returns → GSTR-2B → Download JSON), choose the month here and upload it.
        Claim input credit only on invoices that appear in both.
      </p>
      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <label style={{ fontSize: 12.5, color: '#374151' }}>Month
          <input type="month" value={period} onChange={e => setPeriod(e.target.value)} style={{ display: 'block', padding: '6px 8px', border: '1px solid #e5e7eb', borderRadius: 6 }} />
        </label>
        <label className="pulse-btn-primary" style={{ cursor: 'pointer' }}>{busy ? 'Matching…' : 'Upload GSTR-2B (JSON or CSV)'}
          <input type="file" accept=".json,.csv" onChange={onFile} style={{ display: 'none' }} disabled={busy} />
        </label>
      </div>
      {err && <p style={{ color: '#dc2626', fontSize: 13 }}>{err}</p>}
      {s && (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, marginTop: 16 }}>
            {[['Matched', s.matched, '#16a34a'], ['Amounts differ', s.mismatched, '#d97706'], ['In 2B, not in books', s.not_in_books, '#2563eb'], ['In books, not in 2B', s.not_in_2b, '#dc2626']].map(([l, v, c]) => (
              <div key={l} style={{ border: '1px solid #ece8fb', borderRadius: 10, padding: 12 }}>
                <div style={{ fontSize: 12, color: '#6b7280' }}>{l}</div>
                <div style={{ fontSize: 20, fontWeight: 700, color: c }}>{v}</div>
              </div>
            ))}
          </div>
          <p style={{ fontSize: 13, color: '#374151', marginTop: 12 }}>
            Input tax in 2B {inr(s.itc_in_2b)} · in your bills {inr(s.itc_in_books)} · <strong style={{ color: '#dc2626' }}>at risk {inr(s.itc_at_risk)}</strong> (bills the supplier has not filed).
          </p>
          <Section title="In your books, not in 2B" note="Do not claim this credit yet. Ask the supplier to file, or check the GSTIN and invoice number on the bill."
            rows={res.not_in_2b} cols={[['Bill', r => r.bill_number], ['Supplier', r => r.supplier], ['GSTIN', r => r.gstin || '—'], ['Tax', r => inr(r.itc_at_risk), 1], ['Why', r => r.reason]]} />
          <Section title="Amounts differ" note="Same invoice, different figures. Correct the bill or get a credit/debit note from the supplier."
            rows={res.mismatched} cols={[['Bill', r => r.bill_number], ['Supplier', r => r.supplier], ['Differences', r => r.diffs.map(d => `${d.field.toUpperCase()} books ${inr(d.books)} vs 2B ${inr(d.portal)}`).join('; ')]]} />
          <Section title="In 2B, not in your books" note="The supplier billed you but there is no bill in Pulse for it — enter the bill, or dispute it with the supplier."
            rows={res.not_in_books} cols={[['Invoice', r => r.invoice_number], ['GSTIN', r => r.gstin], ['Date', r => r.invoice_date || '—'], ['Taxable', r => inr(r.taxable), 1], ['Tax', r => inr(r.igst + r.cgst + r.sgst), 1]]} />
          <Section title="Matched" rows={res.matched} cols={[['Bill', r => r.bill_number], ['Supplier', r => r.supplier], ['Taxable', r => inr(r.taxable), 1], ['Tax', r => inr(r.igst + r.cgst + r.sgst), 1]]} />
        </>
      )}
    </div>
  );
}
