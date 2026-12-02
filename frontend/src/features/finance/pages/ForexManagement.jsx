import React, { useState, useEffect, useCallback } from 'react';
import { IndianRupee } from 'lucide-react';
import api from '@/services/api/client';
import { PageHero, PageShell } from '@/components/pulse-ui';
import { useAuth } from '@/context/AuthContext';
import {
  LineChart, Line, ResponsiveContainer,
} from 'recharts';

const fmt = (n) => `₹${parseFloat(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
const fmtFx = (n, decimals = 4) => parseFloat(n || 0).toFixed(decimals);
const fmtDate = (d) => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : '';
// The LOCAL calendar date. toISOString() is UTC, which in IST is yesterday
// until 05:30 — a rate entered at 1am was stamped with the previous day.
const localToday = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
// Where a manually entered rate came from. 'api' is set only by the fetch.
const RATE_SOURCES = [
  { value: 'rbi', label: 'RBI reference rate' },
  { value: 'bank', label: 'Bank rate' },
  { value: 'finance_approved', label: 'Finance-approved' },
  { value: 'manual', label: 'Manual' },
];
const STATUS_BADGE = {
  draft:    { bg: '#fef3c7', fg: '#92400e', label: 'Awaiting approval' },
  approved: { bg: '#d1fae5', fg: '#065f46', label: 'Approved' },
  rejected: { bg: '#fee2e2', fg: '#991b1b', label: 'Rejected' },
};
const emptyRateForm = () => ({ from_currency: 'USD', to_currency: 'INR', rate: '', rate_date: localToday(), source: 'rbi' });

const tabStyle = (active) => ({
  padding: '8px 20px', border: 'none', background: active ? '#6B3FDB' : 'transparent',
  color: active ? '#fff' : '#6b7280', cursor: 'pointer', borderRadius: 8,
  fontWeight: active ? 600 : 400, fontSize: 14, transition: 'all 0.2s'
});
const cardStyle = { background: '#fff', border: '1px solid #f0f0f4', borderRadius: 12, overflow: 'hidden', marginBottom: 16 };
const thStyle = { padding: '10px 16px', textAlign: 'left', fontWeight: 600, fontSize: 12, color: '#6b7280', background: '#fafafa', borderBottom: '1px solid #f0f0f4', whiteSpace: 'nowrap' };
const tdStyle = { padding: '10px 16px', fontSize: 13, color: '#111827', borderBottom: '1px solid #f8f8fc' };

// Inline SVG sparkline — 30-day trend
function Sparkline({ data }) {
  if (!data || data.length < 2) return <span style={{ fontSize: 11, color: '#9ca3af' }}>—</span>;
  const rates = data.map(d => d.rate);
  const max = Math.max(...rates);
  const min = Math.min(...rates);
  const range = max - min || 1;
  const pts = rates.map((v, i) =>
    `${(i / (rates.length - 1)) * 60},${20 - ((v - min) / range) * 18}`
  ).join(' ');
  const color = rates[rates.length - 1] >= rates[0] ? '#16a34a' : '#dc2626';
  return (
    <svg width="60" height="20" viewBox="0 0 60 20">
      <polyline points={pts} fill="none" stroke={color} strokeWidth="1.5" strokeLinejoin="round" />
    </svg>
  );
}

export default function ForexManagement({ embedded = false }) {
  const [tab, setTab] = useState(0);
  const [rates, setRates] = useState([]);
  const [exposure, setExposure] = useState([]);
  const [revaluations, setRevaluations] = useState([]);
  const [lastUpdated, setLastUpdated] = useState(null);
  const [fetchingLive, setFetchingLive] = useState(false);
  const [fetchError, setFetchError] = useState(null);
  const [showAddRate, setShowAddRate] = useState(false);
  const [rateForm, setRateForm] = useState(emptyRateForm);
  const [rateMsg, setRateMsg] = useState(null);           // { ok, text } after Save Rate
  const [review, setReview] = useState({ status: 'draft', rows: [], loading: false, error: null });
  const [reviewMsg, setReviewMsg] = useState(null);
  const { hasPermission, user } = useAuth();
  const canApprove = hasPermission('finance', 'approve');
  const myUserId = user?.id ?? user?.userId ?? null;
  const [historyData, setHistoryData] = useState({});
  const [revalRunning, setRevalRunning] = useState(false);
  const [revalPreview, setRevalPreview] = useState(null);
  const [revalDate, setRevalDate] = useState(localToday);
  const [convertForm, setConvertForm] = useState({ amount: '', from: 'USD', to: 'INR', result: null });
  const [revalMsg, setRevalMsg] = useState(null);         // { ok, text } — run / post outcome

  // true if lastUpdated is more than 24 hours ago
  const isStale = lastUpdated && (Date.now() - new Date(lastUpdated).getTime()) > 24 * 60 * 60 * 1000;

  const loadRates = useCallback(async () => {
    const [r1, r2, r3] = await Promise.allSettled([
      api.get('/forex/rates'),
      api.get('/forex/exposure'),
      api.get('/forex/revaluations'),
    ]);
    if (r1.status === 'fulfilled') {
      const d = r1.value.data;
      setRates(d?.rates || (Array.isArray(d) ? d : []));
      if (d?.last_updated) setLastUpdated(d.last_updated);
    }
    setExposure(r2.status === 'fulfilled' ? (r2.value.data || []) : []);
    setRevaluations(r3.status === 'fulfilled' ? (r3.value.data || []) : []);
  }, []);

  useEffect(() => { loadRates(); }, [loadRates]);

  const fetchLiveRates = async () => {
    setFetchingLive(true);
    setFetchError(null);
    try {
      const res = await api.post('/forex/rates/fetch');
      setLastUpdated(res.data.last_updated);
      await loadRates();
    } catch (err) {
      setFetchError(err.response?.data?.error || 'Could not fetch live rates. Try again.');
    } finally {
      setFetchingLive(false);
    }
  };

  const addManualRate = async () => {
    setRateMsg(null);
    try {
      const res = await api.post('/forex/rates', rateForm);
      setShowAddRate(false);
      setRateForm(emptyRateForm());
      setRateMsg({ ok: true, text: res.data?.message || 'Rate saved as a draft.' });
      loadRates();
    } catch (err) {
      // Was `catch (_) {}`: a rejected save closed nothing and said nothing.
      setRateMsg({ ok: false, text: err.response?.data?.error || 'The rate could not be saved.' });
    }
  };

  const loadReview = useCallback(async (status) => {
    setReview(r => ({ ...r, status, loading: true, error: null }));
    try {
      const res = await api.get('/forex/rate-history', { params: status ? { status } : {} });
      setReview({ status, rows: res.data?.data || [], loading: false, error: null });
    } catch (err) {
      setReview({ status, rows: [], loading: false, error: err.response?.data?.error || 'Could not load rates.' });
    }
  }, []);

  useEffect(() => { if (tab === 3) loadReview(review.status); }, [tab]); // eslint-disable-line react-hooks/exhaustive-deps

  const decide = async (row, decision) => {
    setReviewMsg(null);
    let note;
    if (decision === 'reject') {
      note = window.prompt(`Why is the ${row.currency_code} rate of ${row.rate_vs_inr} for ${row.rate_date} rejected?`);
      if (note == null) return;
    }
    try {
      await api.post(`/forex/rate-history/${row.id}/${decision}`, note ? { note } : {});
      setReviewMsg({ ok: true, text: `${row.currency_code} ${row.rate_date} ${decision === 'approve' ? 'approved' : 'rejected'}.` });
      loadReview(review.status);
    } catch (err) {
      setReviewMsg({ ok: false, text: err.response?.data?.error || 'That did not go through.' });
    }
  };

  const loadHistory = async (currency) => {
    if (historyData[currency] !== undefined) return;
    // Optimistically set empty so we don't re-fetch on every hover
    setHistoryData(p => ({ ...p, [currency]: [] }));
    try {
      const res = await api.get(`/forex/rate-history/${currency}`);
      setHistoryData(p => ({ ...p, [currency]: res.data.history || [] }));
    } catch (_) {}
  };

  const runRevaluation = async () => {
    setRevalRunning(true);
    setRevalMsg(null);
    try {
      const res = await api.post('/forex/revalue', { revaluation_date: revalDate });
      setRevalPreview(res.data);
      loadRates();
    } catch (err) {
      // Was `catch (_) {}`: a refused run (no rates, no permission) just did nothing.
      setRevalPreview(null);
      setRevalMsg({ ok: false, text: err.response?.data?.error || 'The revaluation could not be run.' });
    } finally { setRevalRunning(false); }
  };

  const postRevaluation = async (id) => {
    if (!id) return;
    if (!window.confirm('Post the forex gain/loss journal entries for this revaluation? Posted entries go to the ledger.')) return;
    setRevalMsg(null);
    try {
      await api.put(`/forex/revaluations/${id}/post`);
      setRevalPreview(null);
      setRevalMsg({ ok: true, text: 'Revaluation posted to the ledger.' });
      loadRates();
    } catch (err) {
      setRevalMsg({ ok: false, text: err.response?.data?.error || 'The revaluation could not be posted.' });
    }
  };

  // Discard deletes the stored draft too; it used to only hide the preview.
  const discardRevaluation = async (id) => {
    setRevalPreview(null);
    if (!id) return;
    try {
      await api.delete('/forex/revaluations/' + id);
      setRevalMsg({ ok: true, text: 'Draft revaluation discarded.' });
      loadRates();
    } catch (err) {
      setRevalMsg({ ok: false, text: err.response?.data?.error || 'The draft could not be discarded.' });
    }
  };

  const doConvert = async () => {
    if (!convertForm.amount) return;
    try {
      const res = await api.get('/forex/convert', { params: { amount: convertForm.amount, from: convertForm.from, to: convertForm.to } });
      setConvertForm(p => ({ ...p, result: res.data }));
    } catch (err) {
      const errMsg = err.response?.data?.error;
      if (errMsg?.includes('Rate not available')) {
        setConvertForm(p => ({ ...p, result: { error: errMsg } }));
      } else {
        // Local fallback using rates already in state
        const rateMap = { INR: 1 };
        rates.forEach(r => { rateMap[r.from_currency] = r.rate; });
        const fromRate = rateMap[convertForm.from];
        const toRate = rateMap[convertForm.to];
        if (fromRate && toRate) {
          const converted = (parseFloat(convertForm.amount) * fromRate) / toRate;
          const effRate = fromRate / toRate;
          setConvertForm(p => ({ ...p, result: { converted_amount: converted.toFixed(2), rate: effRate.toFixed(4), from: p.from, to: p.to, amount: parseFloat(p.amount) } }));
        }
      }
    }
  };

  const swapCurrencies = () => {
    setConvertForm(p => ({ ...p, from: p.to, to: p.from, result: null }));
  };

  const allCurrencies = ['INR', ...rates.map(r => r.from_currency).filter(c => c !== 'INR')];

  return (
    <PageShell embedded={embedded} dock={
      <PageHero
        icon={IndianRupee}
        eyebrow="Finance"
        title="Forex Management"
        subtitle="Multi-currency exchange rates, exposure & revaluation"
      />
    }>

      <div style={{ display: 'flex', gap: 4, background: '#f0ebff', padding: 4, borderRadius: 10, marginBottom: 16, width: 'fit-content' }}>
        {['Exchange Rates', 'Forex Exposure', 'Revaluation', 'Rate Approval'].map((t, i) => (
          <button key={i} style={tabStyle(tab === i)} onClick={() => setTab(i)}>{t}</button>
        ))}
      </div>

      {/* Staleness warning banner */}
      {isStale && (
        <div style={{ background: '#f5f3ff', border: '1px solid #c4b5fd', borderRadius: 8, padding: '10px 16px', marginBottom: 16, display: 'flex', alignItems: 'center', gap: 12, fontSize: 13 }}>
          <span style={{ fontSize: 16 }}>⚠</span>
          <span style={{ color: '#5b21b6' }}>
            Exchange rates may be outdated — last updated {fmtDate(lastUpdated)}.
          </span>
          <button onClick={fetchLiveRates} disabled={fetchingLive}
            style={{ marginLeft: 'auto', padding: '4px 12px', background: '#7c5cf0', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>
            {fetchingLive ? 'Fetching…' : 'Fetch Live Rates'}
          </button>
        </div>
      )}

      {fetchError && (
        <div style={{ background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 8, padding: '10px 16px', marginBottom: 16, fontSize: 13, color: '#991b1b' }}>
          {fetchError}
        </div>
      )}

      {/* ── Tab 0: Exchange Rates ── */}
      {tab === 0 && (
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <button onClick={fetchLiveRates} disabled={fetchingLive}
                style={{ padding: '8px 16px', background: '#6B3FDB', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer', fontWeight: 600, fontSize: 13, opacity: fetchingLive ? 0.7 : 1 }}>
                {fetchingLive ? '⟳ Fetching…' : '⟳ Fetch Live Rates'}
              </button>
              <button onClick={() => setShowAddRate(v => !v)}
                style={{ padding: '8px 16px', background: '#fff', color: '#6B3FDB', border: '1px solid #e9e4ff', borderRadius: 8, cursor: 'pointer', fontWeight: 600, fontSize: 13 }}>
                + Add Manual Rate
              </button>
            </div>
            {lastUpdated && !isStale && (
              <span style={{ fontSize: 12, color: '#6b7280' }}>Last updated: {fmtDate(lastUpdated)}</span>
            )}
          </div>

          {showAddRate && (
            <div style={{ ...cardStyle, padding: 20, marginBottom: 16 }}>
              <h3 style={{ margin: '0 0 4px', fontSize: 15, color: '#111827' }}>Add Manual Rate</h3>
              <p style={{ margin: '0 0 16px', fontSize: 12, color: '#6b7280' }}>
                Saved as a draft. Vendor comparisons and awards use it only after another Finance approver approves it under Rate Approval.
              </p>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 12 }}>
                {[
                  { label: 'From Currency', key: 'from_currency', type: 'text', placeholder: 'USD' },
                  { label: 'To Currency', key: 'to_currency', type: 'text', placeholder: 'INR', disabled: true },
                  { label: 'Rate (1 unit = ₹)', key: 'rate', type: 'number', placeholder: '83.45' },
                  { label: 'Effective Date', key: 'rate_date', type: 'date' },
                ].map(f => (
                  <div key={f.key}>
                    <label style={{ fontSize: 12, color: '#6b7280', display: 'block', marginBottom: 4 }}>{f.label}</label>
                    <input type={f.type} value={rateForm[f.key]} placeholder={f.placeholder}
                      disabled={f.disabled}
                      onChange={e => setRateForm(p => ({ ...p, [f.key]: e.target.value }))}
                      style={{ width: '100%', padding: '8px 12px', border: '1px solid #e9e4ff', borderRadius: 8, fontSize: 13, boxSizing: 'border-box', background: f.disabled ? '#f9f9f9' : '#fff' }} />
                  </div>
                ))}
                <div>
                  <label htmlFor="fx-source" style={{ fontSize: 12, color: '#6b7280', display: 'block', marginBottom: 4 }}>Source</label>
                  <select id="fx-source" value={rateForm.source}
                    onChange={e => setRateForm(p => ({ ...p, source: e.target.value }))}
                    style={{ width: '100%', padding: '8px 12px', border: '1px solid #e9e4ff', borderRadius: 8, fontSize: 13, boxSizing: 'border-box' }}>
                    {RATE_SOURCES.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
                  </select>
                </div>
              </div>
              <div style={{ marginTop: 12, display: 'flex', gap: 8 }}>
                <button onClick={addManualRate} disabled={!rateForm.from_currency || !rateForm.rate}
                  style={{ padding: '8px 16px', background: '#6B3FDB', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer', fontSize: 13 }}>
                  Save Rate
                </button>
                <button onClick={() => setShowAddRate(false)}
                  style={{ padding: '8px 16px', background: '#f5f3ff', color: '#6b7280', border: 'none', borderRadius: 8, cursor: 'pointer', fontSize: 13 }}>
                  Cancel
                </button>
              </div>
            </div>
          )}

          {rateMsg && (
            <div role="status" style={{ marginBottom: 16, padding: '10px 14px', borderRadius: 8, fontSize: 13,
              background: rateMsg.ok ? '#f0fdf4' : '#fef2f2', color: rateMsg.ok ? '#166534' : '#991b1b' }}>
              {rateMsg.text}
            </div>
          )}

          <div style={cardStyle}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr>
                  {['Currency', 'Name', 'Rate (per 1 unit = ₹)', 'Date', 'Source', '30-Day Trend'].map(h => (
                    <th key={h} style={thStyle}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rates.length === 0 ? (
                  <tr>
                    <td colSpan={6} style={{ padding: '48px 16px', textAlign: 'center', color: '#9ca3af' }}>
                      <div style={{ fontSize: 36, marginBottom: 8 }}>💱</div>
                      <div style={{ fontWeight: 600, color: '#6b7280', marginBottom: 4 }}>No exchange rates yet</div>
                      <div style={{ fontSize: 13 }}>Click <strong>Fetch Live Rates</strong> to load rates from frankfurter.app (free, no API key required)</div>
                    </td>
                  </tr>
                ) : rates.map((r, i) => {
                  const isRateStale = r.source === 'manual'
                    ? (Date.now() - new Date(r.rate_date).getTime()) > 7 * 24 * 60 * 60 * 1000
                    : (Date.now() - new Date(r.fetched_at || r.rate_date).getTime()) > 24 * 60 * 60 * 1000;
                  return (
                    <tr key={i} onMouseEnter={() => loadHistory(r.from_currency)}
                      style={{ background: i % 2 === 0 ? '#fff' : '#fafafa' }}>
                      <td style={tdStyle}>
                        <span style={{ fontWeight: 700, color: '#6B3FDB', fontSize: 14 }}>{r.from_currency}</span>
                      </td>
                      <td style={tdStyle}>{r.currency_name}</td>
                      <td style={{ ...tdStyle, fontWeight: 600, fontSize: 15 }}>
                        ₹{fmtFx(r.rate, 4)}
                        {isRateStale && (
                          <span title={`Last updated ${fmtDate(r.fetched_at || r.rate_date)}`}
                            style={{ marginLeft: 6, padding: '1px 6px', borderRadius: 4, fontSize: 10, background: '#ede9fe', color: '#5b21b6' }}>
                            ⚠ Stale
                          </span>
                        )}
                      </td>
                      <td style={tdStyle}>{fmtDate(r.rate_date)}</td>
                      <td style={tdStyle}>
                        <span style={{ padding: '2px 8px', borderRadius: 4, fontSize: 11, background: r.source === 'api' ? '#d1fae5' : '#f0ebff', color: r.source === 'api' ? '#065f46' : '#6B3FDB' }}>
                          {r.source}
                        </span>
                      </td>
                      <td style={{ ...tdStyle, width: 80, padding: '6px 16px' }}>
                        <Sparkline data={historyData[r.from_currency]} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Currency Converter */}
          <div style={{ ...cardStyle, padding: 20 }}>
            <h3 style={{ margin: '0 0 16px', fontSize: 15, color: '#111827' }}>Currency Converter</h3>
            <div style={{ display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}>
              <div>
                <label style={{ fontSize: 12, color: '#6b7280', display: 'block', marginBottom: 4 }}>Amount</label>
                <input type="number" value={convertForm.amount}
                  onChange={e => setConvertForm(p => ({ ...p, amount: e.target.value, result: null }))}
                  placeholder="10000"
                  style={{ padding: '8px 12px', border: '1px solid #e9e4ff', borderRadius: 8, fontSize: 13, width: 120 }} />
              </div>
              <div>
                <label style={{ fontSize: 12, color: '#6b7280', display: 'block', marginBottom: 4 }}>From</label>
                <select value={convertForm.from}
                  onChange={e => setConvertForm(p => ({ ...p, from: e.target.value, result: null }))}
                  style={{ padding: '8px 12px', border: '1px solid #e9e4ff', borderRadius: 8, fontSize: 13 }}>
                  {allCurrencies.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
              </div>
              <button onClick={swapCurrencies} title="Swap currencies"
                style={{ padding: '8px 10px', background: '#f0ebff', color: '#6B3FDB', border: '1px solid #e9e4ff', borderRadius: 8, cursor: 'pointer', fontSize: 16, marginBottom: 0, lineHeight: 1 }}>
                ⇄
              </button>
              <div>
                <label style={{ fontSize: 12, color: '#6b7280', display: 'block', marginBottom: 4 }}>To</label>
                <select value={convertForm.to}
                  onChange={e => setConvertForm(p => ({ ...p, to: e.target.value, result: null }))}
                  style={{ padding: '8px 12px', border: '1px solid #e9e4ff', borderRadius: 8, fontSize: 13 }}>
                  {allCurrencies.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
              </div>
              <button onClick={doConvert}
                disabled={rates.length === 0 || convertForm.from === convertForm.to}
                style={{ padding: '9px 20px', background: '#6B3FDB', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer', fontWeight: 600, fontSize: 13, opacity: (rates.length === 0 || convertForm.from === convertForm.to) ? 0.5 : 1 }}>
                Convert
              </button>
            </div>

            {convertForm.from === convertForm.to && (
              <div style={{ marginTop: 12, fontSize: 13, color: '#9ca3af' }}>
                Select different currencies to convert.
              </div>
            )}

            {convertForm.result && !convertForm.result.error && (
              <div style={{ marginTop: 16, padding: '12px 16px', background: '#f0ebff', borderRadius: 8 }}>
                <span style={{ fontWeight: 700, color: '#6B3FDB', fontSize: 20 }}>
                  {parseFloat(convertForm.amount).toLocaleString('en-IN')} {convertForm.from} = {convertForm.to === 'INR' ? '₹' : ''}{parseFloat(convertForm.result.converted_amount).toLocaleString('en-IN')} {convertForm.to !== 'INR' ? convertForm.to : ''}
                </span>
                <span style={{ color: '#6b7280', fontSize: 12, marginLeft: 10 }}>
                  @ rate {fmtFx(convertForm.result.rate, 4)}
                  {convertForm.result.rate_date && ` · as of ${fmtDate(convertForm.result.rate_date)}`}
                </span>
              </div>
            )}
            {convertForm.result?.error && (
              <div style={{ marginTop: 12, padding: '10px 14px', background: '#fef2f2', borderRadius: 8, fontSize: 13, color: '#991b1b' }}>
                {convertForm.result.error} — <button onClick={() => setShowAddRate(true)}
                  style={{ background: 'none', border: 'none', color: '#6B3FDB', cursor: 'pointer', textDecoration: 'underline', fontSize: 13, padding: 0 }}>
                  add it manually
                </button>
              </div>
            )}
            {rates.length === 0 && (
              <div style={{ marginTop: 12, fontSize: 13, color: '#9ca3af' }}>
                Fetch live rates first to enable conversion.
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── Tab 1: Forex Exposure ── */}
      {tab === 1 && (
        <div>
          {exposure.length === 0 ? (
            <div style={{ ...cardStyle, padding: '48px 24px', textAlign: 'center' }}>
              <div style={{ fontSize: 36, marginBottom: 8 }}>📊</div>
              <div style={{ fontWeight: 600, color: '#6b7280', marginBottom: 4 }}>No foreign currency exposure</div>
              <div style={{ fontSize: 13, color: '#9ca3af' }}>
                Forex exposure is calculated from open invoices and supplier bills in non-INR currencies.
                No such transactions exist for this company yet.
              </div>
            </div>
          ) : (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 16, marginBottom: 24 }}>
                {exposure.map((e, i) => (
                  <div key={i} style={{ ...cardStyle, padding: 20, marginBottom: 0 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                      <div>
                        <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 4 }}>Net Exposure</div>
                        <div style={{ fontSize: 22, fontWeight: 700, color: '#111827' }}>{e.currency}</div>
                        <div style={{ fontSize: 13, color: '#6b7280', marginTop: 2 }}>@ ₹{fmtFx(e.current_rate)}</div>
                      </div>
                      <div style={{ textAlign: 'right' }}>
                        <div style={{ fontSize: 18, fontWeight: 700, color: e.net_exposure_inr >= 0 ? '#059669' : '#dc2626' }}>
                          {fmt(Math.abs(e.net_exposure_inr))}
                        </div>
                        <div style={{ fontSize: 12, color: '#6b7280' }}>
                          {e.net_exposure_foreign > 0 ? '+' : ''}{e.net_exposure_foreign.toLocaleString('en-IN')} {e.currency}
                        </div>
                      </div>
                    </div>
                    <div style={{ marginTop: 12, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                      <div style={{ background: '#f0fdf4', borderRadius: 8, padding: '8px 12px' }}>
                        <div style={{ fontSize: 11, color: '#6b7280' }}>Receivable</div>
                        <div style={{ fontSize: 14, fontWeight: 600, color: '#059669' }}>{e.total_receivable_foreign.toLocaleString('en-IN')} {e.currency}</div>
                      </div>
                      <div style={{ background: '#fef2f2', borderRadius: 8, padding: '8px 12px' }}>
                        <div style={{ fontSize: 11, color: '#6b7280' }}>Payable</div>
                        <div style={{ fontSize: 14, fontWeight: 600, color: '#dc2626' }}>{e.total_payable_foreign.toLocaleString('en-IN')} {e.currency}</div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              <div style={cardStyle}>
                <div style={{ padding: '16px 20px', borderBottom: '1px solid #f0f0f4' }}>
                  <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>Sensitivity Analysis</h3>
                  <p style={{ margin: '4px 0 0', fontSize: 13, color: '#6b7280' }}>P&amp;L impact for rate movements on net INR exposure</p>
                </div>
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr>
                      {['Currency', 'Net Exposure (INR)', '+1%', '+5%', '+10%', '-1%', '-5%', '-10%'].map(h => <th key={h} style={thStyle}>{h}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {exposure.map((e, i) => (
                      <tr key={i} style={{ background: i % 2 === 0 ? '#fff' : '#fafafa' }}>
                        <td style={{ ...tdStyle, fontWeight: 700, color: '#6B3FDB' }}>{e.currency}</td>
                        <td style={tdStyle}>{fmt(e.net_exposure_inr)}</td>
                        {[e.impact_1pct, e.impact_5pct, e.impact_10pct].map((v, j) => (
                          <td key={j} style={{ ...tdStyle, color: '#059669', fontWeight: 500 }}>+{fmt(v)}</td>
                        ))}
                        {[e.impact_1pct, e.impact_5pct, e.impact_10pct].map((v, j) => (
                          <td key={j} style={{ ...tdStyle, color: '#dc2626', fontWeight: 500 }}>-{fmt(v)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}

      {/* ── Tab 2: Revaluation ── */}
      {tab === 2 && (
        <div>
          <div style={{ display: 'flex', gap: 12, alignItems: 'center', marginBottom: 16 }}>
            <div>
              <label style={{ fontSize: 12, color: '#6b7280', display: 'block', marginBottom: 4 }}>Revaluation Date</label>
              <input type="date" value={revalDate} onChange={e => setRevalDate(e.target.value)}
                style={{ padding: '8px 12px', border: '1px solid #e9e4ff', borderRadius: 8, fontSize: 13 }} />
            </div>
            <button onClick={runRevaluation} disabled={revalRunning || rates.length === 0}
              style={{ padding: '9px 20px', background: '#6B3FDB', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer', fontWeight: 600, fontSize: 13, marginTop: 20, opacity: (revalRunning || rates.length === 0) ? 0.6 : 1 }}>
              {revalRunning ? 'Computing…' : 'Run Revaluation'}
            </button>
            {rates.length === 0 && (
              <span style={{ marginTop: 20, fontSize: 12, color: '#9ca3af' }}>Fetch exchange rates first</span>
            )}
          </div>

          {revalMsg && (
            <div role="status" style={{ marginBottom: 16, padding: '10px 14px', borderRadius: 8, fontSize: 13,
              background: revalMsg.ok ? '#f0fdf4' : '#fef2f2', color: revalMsg.ok ? '#166534' : '#991b1b' }}>
              {revalMsg.text}
            </div>
          )}

          {revalPreview && (
            <div style={cardStyle}>
              <div style={{ padding: '16px 20px', borderBottom: '1px solid #f0f0f4', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>Revaluation Preview — {fmtDate(revalDate)}</h3>
                <div style={{ display: 'flex', gap: 24 }}>
                  {[
                    { label: 'Total Gain', val: revalPreview.summary?.totalGain, color: '#059669' },
                    { label: 'Total Loss', val: revalPreview.summary?.totalLoss, color: '#dc2626' },
                    { label: 'Net P&L', val: revalPreview.summary?.netPgl, color: revalPreview.summary?.netPgl >= 0 ? '#059669' : '#dc2626' },
                  ].map(({ label, val, color }) => (
                    <div key={label} style={{ textAlign: 'center' }}>
                      <div style={{ fontSize: 11, color: '#6b7280' }}>{label}</div>
                      <div style={{ fontSize: 16, fontWeight: 700, color }}>{val >= 0 ? '' : '-'}{fmt(Math.abs(val || 0))}</div>
                    </div>
                  ))}
                </div>
              </div>
              {revalPreview.details?.length > 0 ? (
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr>
                      {['Reference', 'Party', 'CCY', 'Foreign Amount', 'Booked Rate', 'Current Rate', 'Booked ₹', 'Current ₹', 'Difference', 'G/L'].map(h => (
                        <th key={h} style={thStyle}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {revalPreview.details.map((d, i) => (
                      <tr key={i} style={{ background: i % 2 === 0 ? '#fff' : '#fafafa' }}>
                        <td style={{ ...tdStyle, fontWeight: 600 }}>{d.reference}</td>
                        <td style={tdStyle}>{d.party}</td>
                        <td style={{ ...tdStyle, color: '#6B3FDB', fontWeight: 600 }}>{d.currency}</td>
                        <td style={tdStyle}>{parseFloat(d.foreign_amount).toLocaleString('en-IN')}</td>
                        <td style={tdStyle}>{fmtFx(d.booked_rate)}</td>
                        <td style={tdStyle}>{fmtFx(d.current_rate)}</td>
                        <td style={tdStyle}>{fmt(d.booked_inr)}</td>
                        <td style={tdStyle}>{fmt(d.current_inr)}</td>
                        <td style={{ ...tdStyle, fontWeight: 600, color: parseFloat(d.difference) >= 0 ? '#059669' : '#dc2626' }}>
                          {parseFloat(d.difference) >= 0 ? '+' : ''}{fmt(d.difference)}
                        </td>
                        <td style={tdStyle}>
                          <span style={{ padding: '2px 8px', borderRadius: 4, fontSize: 11, background: d.gl === 'gain' ? '#d1fae5' : '#fee2e2', color: d.gl === 'gain' ? '#065f46' : '#991b1b' }}>
                            {d.gl === 'gain' ? 'Gain' : 'Loss'}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div style={{ padding: '32px 24px', textAlign: 'center', color: '#9ca3af', fontSize: 13 }}>
                  No open foreign-currency invoices or bills found for revaluation.
                </div>
              )}
              <div style={{ padding: 16, display: 'flex', gap: 8, borderTop: '1px solid #f0f0f4' }}>
                <button onClick={() => postRevaluation(revalPreview.revaluation?.id)}
                  style={{ padding: '8px 20px', background: '#6B3FDB', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer', fontWeight: 600, fontSize: 13 }}>
                  Post Journal Entries
                </button>
                <button onClick={() => discardRevaluation(revalPreview.revaluation?.id)}
                  style={{ padding: '8px 16px', background: '#f5f3ff', color: '#6b7280', border: 'none', borderRadius: 8, cursor: 'pointer', fontSize: 13 }}>
                  Discard
                </button>
              </div>
            </div>
          )}

          <div style={cardStyle}>
            <div style={{ padding: '16px 20px', borderBottom: '1px solid #f0f0f4' }}>
              <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>Revaluation History</h3>
            </div>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr>
                  {['Date', 'Period', 'Status', 'Total Gain', 'Total Loss', 'Net P&L', ''].map(h => <th key={h || 'act'} style={thStyle}>{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {revaluations.length === 0 ? (
                  <tr>
                    <td colSpan={7} style={{ padding: '32px 16px', textAlign: 'center', color: '#9ca3af', fontSize: 13 }}>
                      No revaluations run yet. Run a revaluation above to create journal entries for forex gain/loss.
                    </td>
                  </tr>
                ) : revaluations.map((r, i) => (
                  <tr key={i} style={{ background: i % 2 === 0 ? '#fff' : '#fafafa' }}>
                    <td style={{ ...tdStyle, fontWeight: 600 }}>{fmtDate(r.revaluation_date)}</td>
                    <td style={tdStyle}>{r.period}</td>
                    <td style={tdStyle}>
                      <span style={{ padding: '2px 8px', borderRadius: 4, fontSize: 11, background: r.status === 'posted' ? '#d1fae5' : '#ede9fe', color: r.status === 'posted' ? '#065f46' : '#5b21b6' }}>
                        {r.status}
                      </span>
                    </td>
                    <td style={{ ...tdStyle, color: '#059669', fontWeight: 500 }}>{fmt(r.total_gain)}</td>
                    <td style={{ ...tdStyle, color: '#dc2626', fontWeight: 500 }}>{fmt(r.total_loss)}</td>
                    <td style={{ ...tdStyle, fontWeight: 700, color: parseFloat(r.net_pgl) >= 0 ? '#059669' : '#dc2626' }}>
                      {parseFloat(r.net_pgl) >= 0 ? '+' : ''}{fmt(r.net_pgl)}
                    </td>
                    <td style={tdStyle}>
                      {r.status === 'draft' && (
                        <button onClick={() => { if (window.confirm('Discard this unposted revaluation?')) discardRevaluation(r.id); }}
                          style={{ padding: '3px 10px', background: '#fff', color: '#991b1b', border: '1px solid #fecaca', borderRadius: 6, cursor: 'pointer', fontSize: 12 }}>
                          Discard
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ── Tab 3: Rate Approval (§215) ── */}
      {tab === 3 && (
        <div>
          <p style={{ margin: '0 0 12px', fontSize: 13, color: '#4b5563', maxWidth: 820 }}>
            Vendor comparisons, RFQ cost scores and awards convert foreign quotes using <strong>approved</strong> rates only:
            the latest approved rate on or before the comparison date, within the age limit set in Procurement Settings.
            A rate must be approved by someone other than the person who entered it.
          </p>
          <div style={{ display: 'flex', gap: 6, marginBottom: 12 }}>
            {[['draft', 'Awaiting approval'], ['approved', 'Approved'], ['rejected', 'Rejected'], ['', 'All']].map(([s, label]) => (
              <button key={label} onClick={() => loadReview(s || null)}
                style={{ ...tabStyle((review.status || '') === s), padding: '6px 14px', fontSize: 13,
                  border: '1px solid #e9e4ff' }}>
                {label}
              </button>
            ))}
          </div>
          {reviewMsg && (
            <div role="status" style={{ marginBottom: 12, padding: '10px 14px', borderRadius: 8, fontSize: 13,
              background: reviewMsg.ok ? '#f0fdf4' : '#fef2f2', color: reviewMsg.ok ? '#166534' : '#991b1b' }}>
              {reviewMsg.text}
            </div>
          )}
          {review.error && (
            <div role="alert" style={{ marginBottom: 12, padding: '10px 14px', borderRadius: 8, fontSize: 13, background: '#fef2f2', color: '#991b1b' }}>
              {review.error}
            </div>
          )}
          <div style={cardStyle}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr>
                  {['Currency', 'Rate (1 unit = ₹)', 'Effective date', 'Source', 'Status', 'Entered by', 'Reviewed by', ''].map(h => (
                    <th key={h || 'actions'} style={thStyle}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {review.loading ? (
                  <tr><td colSpan={8} style={{ ...tdStyle, textAlign: 'center', color: '#9ca3af' }}>Loading…</td></tr>
                ) : review.rows.length === 0 ? (
                  <tr><td colSpan={8} style={{ padding: '32px 16px', textAlign: 'center', color: '#9ca3af', fontSize: 13 }}>
                    No rates in this list.
                  </td></tr>
                ) : review.rows.map(r => {
                  const badge = STATUS_BADGE[r.status] || STATUS_BADGE.draft;
                  const mine = myUserId != null && Number(r.entered_by_user_id) === Number(myUserId);
                  return (
                    <tr key={r.id}>
                      <td style={tdStyle}><span style={{ fontWeight: 700, color: '#6B3FDB' }}>{r.currency_code}</span></td>
                      <td style={{ ...tdStyle, fontWeight: 600 }}>₹{fmtFx(r.rate_vs_inr, 4)}</td>
                      <td style={tdStyle}>{fmtDate(r.rate_date)}</td>
                      <td style={tdStyle}>{RATE_SOURCES.find(s => s.value === r.source)?.label || r.source}</td>
                      <td style={tdStyle}>
                        <span style={{ padding: '2px 8px', borderRadius: 4, fontSize: 11, fontWeight: 600, background: badge.bg, color: badge.fg }}
                              title={r.review_note || undefined}>
                          {badge.label}
                        </span>
                      </td>
                      <td style={tdStyle}>{r.entered_by_name || (r.entered_by_user_id ? `User #${r.entered_by_user_id}` : 'Not recorded')}</td>
                      <td style={tdStyle}>
                        {r.approved_by_name || (r.approved_by_user_id ? `User #${r.approved_by_user_id}` : '—')}
                        {r.approved_at && <div style={{ fontSize: 11, color: '#9ca3af' }}>{fmtDate(r.approved_at)}</div>}
                      </td>
                      <td style={{ ...tdStyle, whiteSpace: 'nowrap' }}>
                        {r.status === 'draft' && canApprove && (mine ? (
                          <span style={{ fontSize: 11, color: '#9ca3af' }}>You entered this — another approver must review it</span>
                        ) : (
                          <>
                            <button onClick={() => decide(r, 'approve')}
                              style={{ padding: '4px 12px', background: '#16a34a', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 12, fontWeight: 600, marginRight: 6 }}>
                              Approve
                            </button>
                            <button onClick={() => decide(r, 'reject')}
                              style={{ padding: '4px 12px', background: '#fff', color: '#991b1b', border: '1px solid #fecaca', borderRadius: 6, cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>
                              Reject
                            </button>
                          </>
                        ))}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </PageShell>
  );
}
