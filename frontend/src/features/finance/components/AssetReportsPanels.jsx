// Fixed Assets → "By Department" and "Income Tax Blocks" tabs (27 Nov 26).
// Both read the one asset register (fixed_assets) through
// /fixed-assets/department-report and /fixed-assets/it-act-blocks.
import { useEffect, useState } from 'react';
import api from '@/services/api/client';

const inr = (n) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`;
const th = { textAlign: 'left', padding: '10px 12px', fontSize: 12.5, color: '#6b7280', fontWeight: 600, borderBottom: '1px solid #e9e4ff', whiteSpace: 'nowrap' };
const td = { padding: '10px 12px', fontSize: 13.5, color: '#374151', borderBottom: '1px solid #f3f0ff' };
const num = { ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums' };
const thR = { ...th, textAlign: 'right' };

function useLoad(url, fy) {
  const [state, setState] = useState({ loading: true, data: null, error: '' });
  useEffect(() => {
    let live = true;
    setState(s => ({ ...s, loading: true, error: '' }));
    api.get(url, { params: fy ? { fy } : {} })
      .then(r => { if (live) setState({ loading: false, data: r.data, error: '' }); })
      .catch(e => { if (live) setState({ loading: false, data: null, error: e.response?.data?.error || 'Could not load.' }); });
    return () => { live = false; };
  }, [url, fy]);
  return state;
}

function Shell({ title, note, state, children }) {
  return (
    <div>
      <h3 style={{ color: '#4c1d95', margin: '0 0 4px' }}>{title}</h3>
      {note && <p style={{ color: '#6b7280', fontSize: 13, margin: '0 0 16px' }}>{note}</p>}
      {state.loading ? <p style={{ color: '#9ca3af' }}>Loading…</p>
        : state.error ? <p style={{ color: '#dc2626' }}>{state.error}</p>
        : children}
    </div>
  );
}

export function DepartmentAssetsPanel({ fy, onPickDepartment }) {
  const state = useLoad('/fixed-assets/department-report', fy);
  const d = state.data;
  return (
    <Shell title={`Assets by department${d ? ` — FY ${d.financial_year}` : ''}`}
      note="Every asset the company owns, grouped by the department that uses it. Click a department to list its assets. Depreciation and maintenance are for the financial year picked above."
      state={state}>
      {d && (d.departments.length === 0 ? <p style={{ color: '#9ca3af' }}>No assets in the register yet.</p> : (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr>
              <th style={th}>Department</th><th style={thR}>Assets</th><th style={thR}>Cost</th>
              <th style={thR}>Accumulated depreciation</th><th style={thR}>Book value</th>
              <th style={thR}>Depreciation this year</th><th style={thR}>Maintenance this year</th><th style={thR}>Under repair</th>
            </tr></thead>
            <tbody>
              {[...d.departments, d.total].map(r => (
                <tr key={r.department} style={r.department === 'Total' ? { background: '#f8f6ff', fontWeight: 600 } : undefined}>
                  <td style={td}>{r.department !== 'Total' && onPickDepartment
                    ? <button onClick={() => onPickDepartment(r.department)} title="Show this department's assets"
                        style={{ background: 'none', border: 'none', padding: 0, color: '#6B3FDB', fontWeight: 600, cursor: 'pointer', fontSize: 13.5 }}>{r.department} →</button>
                    : r.department}</td><td style={num}>{r.assets}</td><td style={num}>{inr(r.cost)}</td>
                  <td style={num}>{inr(r.accumulated_depreciation)}</td><td style={num}>{inr(r.book_value)}</td>
                  <td style={num}>{inr(r.depreciation_this_year)}</td><td style={num}>{inr(r.maintenance_this_year)}</td>
                  <td style={num}>{r.under_repair}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {d.assets?.length > 0 && (
            <>
              <h3 style={{ color: '#4c1d95', margin: '22px 0 4px', fontSize: 15 }}>Each asset this year — cost and return</h3>
              <p style={{ color: '#6b7280', fontSize: 13, margin: '0 0 10px' }}>
                Cost of ownership = depreciation + maintenance. Return needs the asset's yearly income or saving — add it on the asset (Edit).
              </p>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead><tr>
                  <th style={th}>Asset</th><th style={th}>Department</th><th style={thR}>Book value</th><th style={thR}>Depreciation</th>
                  <th style={thR}>Maintenance</th><th style={thR}>Downtime</th><th style={thR}>Income / saving</th><th style={thR}>Return on book value</th>
                </tr></thead>
                <tbody>
                  {d.assets.map(a => (
                    <tr key={a.id}>
                      <td style={td}>{a.asset_code} · {a.name}</td><td style={td}>{a.department}</td>
                      <td style={num}>{inr(a.book_value)}</td><td style={num}>{inr(a.depreciation)}</td><td style={num}>{inr(a.maintenance)}</td>
                      <td style={num}>{a.downtime_hours ? `${a.downtime_hours} h` : '—'}</td>
                      <td style={num}>{a.annual_benefit != null ? inr(a.annual_benefit) : <span style={{ color: '#9ca3af' }}>not given</span>}</td>
                      <td style={{ ...num, color: a.roi_pct == null ? '#9ca3af' : a.roi_pct >= 0 ? '#16a34a' : '#dc2626', fontWeight: 600 }}>
                        {a.roi_pct == null ? '—' : `${a.roi_pct.toFixed(1)}%`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </div>
      ))}
    </Shell>
  );
}

export function ItActBlocksPanel({ fy }) {
  const state = useLoad('/fixed-assets/it-act-blocks', fy);
  const d = state.data;
  return (
    <Shell title={`Income Tax Act depreciation by block${d ? ` — FY ${d.financial_year}` : ''}`}
      note="For the tax return, not the books. Assets are pooled by block and written down at the block rate; an asset used for under 180 days in the year gets half the rate."
      state={state}>
      {d && (d.blocks.length === 0 ? <p style={{ color: '#9ca3af' }}>No assets with a purchase date yet.</p> : (
        <>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead><tr>
                <th style={th}>Block</th><th style={thR}>Rate</th><th style={thR}>Assets</th><th style={thR}>Opening WDV</th>
                <th style={thR}>Added, 180+ days</th><th style={thR}>Added, under 180 days</th>
                <th style={thR}>Sold</th><th style={thR}>Depreciation</th><th style={thR}>Closing WDV</th>
              </tr></thead>
              <tbody>
                {d.blocks.map(b => (
                  <tr key={b.block}>
                    <td style={td}>{b.block}</td><td style={num}>{b.rate}%</td><td style={num}>{b.assets}</td>
                    <td style={num}>{inr(b.opening_wdv)}</td><td style={num}>{inr(b.additions_full)}</td>
                    <td style={num}>{inr(b.additions_half)}</td><td style={num}>{b.sales ? inr(b.sales) : '—'}</td><td style={num}>{inr(b.depreciation)}</td>
                    <td style={num}>{inr(b.closing_wdv)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p style={{ color: '#9ca3af', fontSize: 12.5, marginTop: 10 }}>{d.note}</p>
        </>
      ))}
    </Shell>
  );
}
