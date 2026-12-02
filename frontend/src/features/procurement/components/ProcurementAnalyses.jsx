import { useState, useEffect } from 'react';
import api from '@/services/api/client';

/**
 * Procurement Reports → Award history · Invoice spend · Total cost of ownership.
 *
 * Added 30 Nov 26: the three endpoints below were built (and carry careful
 * caveats — maverick spend excluded where bills could not link a PO, TCO
 * savings frozen at award time, unmeasured awards not counted as zero) but no
 * screen read them. Their notes are shown verbatim, not summarised away.
 */
const inr = n => n == null ? '—' : `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
const pct = n => n == null ? '—' : `${Number(n).toFixed(1)}%`;
const fmtD = d => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : '—';
const card = { background: '#fff', border: '1px solid #f0f0f4', borderRadius: 12, padding: 20, marginBottom: 20 };
const TH = { textAlign: 'left', padding: '8px 10px', fontSize: 12, color: '#6b7280', fontWeight: 600, borderBottom: '1px solid #f0f0f4' };
const TD = { padding: '8px 10px', fontSize: 13, borderBottom: '1px solid #f9f9fb' };
const Note = ({ children }) => children ? <p style={{ fontSize: 12, color: '#6b7280', margin: '8px 0 0' }}>{children}</p> : null;
const Kpi = ({ label, value }) => (
  <div style={{ background: '#f9fafb', borderRadius: 10, padding: '12px 14px', minWidth: 150 }}>
    <div style={{ fontSize: 11, color: '#6b7280' }}>{label}</div>
    <div style={{ fontSize: 18, fontWeight: 700, color: '#111' }}>{value}</div>
  </div>
);

export default function ProcurementAnalyses({ from, to }) {
  const [tab, setTab] = useState('awards');
  const [awards, setAwards] = useState(null);
  const [spend, setSpend] = useState(null);
  const [tco, setTco] = useState(null);
  const [err, setErr] = useState({});

  useEffect(() => {
    const params = {};
    if (from) params.from = from;
    if (to) params.to = to;
    const get = (url, set, key) => api.get(url, { params })
      .then(r => { set(r.data); setErr(e => ({ ...e, [key]: null })); })
      .catch(e => setErr(x => ({ ...x, [key]: e.response?.data?.error || 'Could not load' })));
    get('/procurement/award-decisions', setAwards, 'awards');
    get('/procurement/analytics/invoice-spend', setSpend, 'spend');
    get('/procurement/analytics/tco-portfolio', setTco, 'tco');
  }, [from, to]);

  const tabBtn = id => ({ padding: '7px 16px', borderRadius: 8, border: 'none', cursor: 'pointer', fontWeight: 600, fontSize: 13, background: tab === id ? 'var(--color-primary, #6B3FDB)' : '#f5f3ff', color: tab === id ? '#fff' : 'var(--color-primary, #6B3FDB)' });

  return (
    <div style={card}>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 16 }}>
        <button style={tabBtn('awards')} onClick={() => setTab('awards')}>RFQ Award History</button>
        <button style={tabBtn('spend')} onClick={() => setTab('spend')}>Invoice Spend & Off-PO</button>
        <button style={tabBtn('tco')} onClick={() => setTab('tco')}>Total Cost of Ownership</button>
      </div>

      {tab === 'awards' && (err.awards ? <p style={{ color: '#b91c1c' }}>{err.awards}</p> : (
        <>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 12 }}>
            <Kpi label="Awards decided" value={awards?.summary?.total ?? 0} />
            <Kpi label="Against the recommendation" value={awards?.summary?.overridden ?? 0} />
            <Kpi label="Saving forgone by overrides" value={inr(awards?.summary?.total_saving_forgone)} />
          </div>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead><tr>{['Date', 'RFQ', 'Awarded to', 'Lowest total cost', 'Lowest price', 'Saving forgone', 'Followed?', 'PO', 'Decided by'].map(h => <th key={h} style={TH}>{h}</th>)}</tr></thead>
              <tbody>
                {!(awards?.decisions || []).length && <tr><td colSpan={9} style={{ ...TD, color: '#9ca3af', textAlign: 'center' }}>No RFQ has been awarded yet. Awards are made in Sourcing → RFQs & Quotes.</td></tr>}
                {(awards?.decisions || []).map(d => (
                  <tr key={d.id}>
                    <td style={TD}>{fmtD(d.created_at)}</td><td style={TD}>{d.rfq_number}</td><td style={TD}>{d.awarded_vendor_name}</td>
                    <td style={TD}>{d.lowest_tco_vendor_name || '—'}</td><td style={TD}>{d.lowest_price_vendor_name || '—'}</td>
                    <td style={TD}>{inr(d.tco_saving_forgone)}</td><td style={TD}>{d.followed_recommendation == null ? '—' : d.followed_recommendation ? 'Yes' : 'No'}</td>
                    <td style={TD}>{d.po_number || '—'}</td><td style={TD}>{d.decided_by_name || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ))}

      {tab === 'spend' && (err.spend ? <p style={{ color: '#b91c1c' }}>{err.spend}</p> : (
        <>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 12 }}>
            <Kpi label="Invoice spend" value={inr(spend?.totals?.invoice_spend)} />
            <Kpi label="Backed by a PO" value={inr(spend?.totals?.po_backed_spend)} />
            <Kpi label="Without a PO (maverick)" value={inr(spend?.totals?.non_po_spend)} />
            <Kpi label="Not classifiable" value={inr(spend?.totals?.unclassified_spend)} />
            <Kpi label="Maverick share" value={spend?.maverick?.reliable ? pct(spend?.maverick?.maverick_pct) : 'Not yet reliable'} />
          </div>
          <Note>{spend?.maverick?.note}</Note>
          <h4 style={{ margin: '16px 0 8px', fontSize: 14 }}>Top vendors billed without a PO</h4>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr>{['Vendor', 'Bills', 'Spend'].map(h => <th key={h} style={TH}>{h}</th>)}</tr></thead>
            <tbody>
              {!(spend?.top_non_po_vendors || []).length && <tr><td colSpan={3} style={{ ...TD, color: '#9ca3af' }}>None in this period.</td></tr>}
              {(spend?.top_non_po_vendors || []).map((v, i) => <tr key={i}><td style={TD}>{v.vendor_name}</td><td style={TD}>{v.bill_count}</td><td style={TD}>{inr(v.total_spend)}</td></tr>)}
            </tbody>
          </table>
          <h4 style={{ margin: '16px 0 8px', fontSize: 14 }}>Invoices that differ from their PO</h4>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr>{['PO', 'Vendor', 'PO value', 'Invoiced', 'Difference'].map(h => <th key={h} style={TH}>{h}</th>)}</tr></thead>
            <tbody>
              {!(spend?.po_invoice_variance || []).length && <tr><td colSpan={5} style={{ ...TD, color: '#9ca3af' }}>None in this period.</td></tr>}
              {(spend?.po_invoice_variance || []).map((v, i) => <tr key={i}><td style={TD}>{v.po_number}</td><td style={TD}>{v.vendor_name || '—'}</td><td style={TD}>{inr(v.ordered_spend)}</td><td style={TD}>{inr(v.invoiced_spend)}</td><td style={TD}>{inr(v.variance)}</td></tr>)}
            </tbody>
          </table>
        </>
      ))}

      {tab === 'tco' && (err.tco ? <p style={{ color: '#b91c1c' }}>{err.tco}</p> : (
        <>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 12 }}>
            <Kpi label="Award decisions measured" value={`${tco?.coverage?.measured_events ?? 0} of ${tco?.coverage?.closed_events ?? 0}`} />
            <Kpi label="Saving available" value={inr(tco?.realised?.saving_available)} />
            <Kpi label="Saving captured" value={inr(tco?.realised?.saving_captured)} />
            <Kpi label="Capture rate" value={pct(tco?.realised?.capture_rate_pct)} />
            <Kpi label="Open opportunity (live RFQs)" value={inr(tco?.open_opportunity?.saving_available)} />
          </div>
          <Note>{tco?.realised?.note}</Note>
          <Note>{tco?.coverage?.note}</Note>
          <h4 style={{ margin: '16px 0 8px', fontSize: 14 }}>Biggest misses</h4>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr>{['RFQ', 'Awarded to', 'Recommended (cheapest to own)', 'Saving forgone', 'PO'].map(h => <th key={h} style={TH}>{h}</th>)}</tr></thead>
            <tbody>
              {!(tco?.biggest_misses || []).length && <tr><td colSpan={5} style={{ ...TD, color: '#9ca3af' }}>None recorded.</td></tr>}
              {(tco?.biggest_misses || []).map((m, i) => <tr key={i}><td style={TD}>{m.rfq_number}</td><td style={TD}>{m.awarded_vendor || '—'}</td><td style={TD}>{m.recommended_vendor || '—'}</td><td style={TD}>{inr(m.forgone)}</td><td style={TD}>{m.po_number || '—'}</td></tr>)}
            </tbody>
          </table>
        </>
      ))}
    </div>
  );
}
