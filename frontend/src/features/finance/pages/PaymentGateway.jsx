// frontend/src/features/finance/pages/PaymentGateway.jsx
import { useState, useEffect, useCallback, useRef } from 'react';
import { ReceiptIndianRupee } from 'lucide-react';
import api from '@/services/api/client';
import { PageHero, PageShell } from '@/components/pulse-ui';
import { today, localDate, csvCell } from '../financeUtils';

// ── helpers ──────────────────────────────────────────────────────────────────
function formatINR(n) {
  const num = parseFloat(n);
  if (isNaN(num)) return '₹0';
  if (num >= 10000000) return `₹${(num / 10000000).toFixed(2)}Cr`;
  if (num >= 100000)   return `₹${(num / 100000).toFixed(2)}L`;
  return `₹${Math.round(num).toLocaleString('en-IN')}`;
}

function loadRazorpayScript() {
  return new Promise((resolve) => {
    if (window.Razorpay) return resolve(true);
    const script = document.createElement('script');
    script.src     = 'https://checkout.razorpay.com/v1/checkout.js';
    script.onload  = () => resolve(true);
    script.onerror = () => resolve(false);
    document.body.appendChild(script);
  });
}

const LINK_BADGE = {
  not_sent: { bg: '#f3f4f6', color: '#6b7280', label: 'Link Not Sent' },
  sent:     { bg: '#dbeafe', color: '#1d4ed8', label: 'Link Sent'     },
  viewed:   { bg: '#ede9fe', color: '#5b21b6', label: 'Link Opened'   },
  paid:     { bg: '#dcfce7', color: '#16a34a', label: 'Paid'          },
  failed:   { bg: '#fee2e2', color: '#dc2626', label: 'Failed'        },
};

// collection_status comes from the server, derived from the amounts and the
// due date — invoices keep status 'sent' when part-paid and nothing writes
// 'overdue', so filtering on the raw status matched nothing.
const STATUS_BADGE = {
  open:     { bg: '#dbeafe', color: '#2563eb', label: 'Open'    },
  overdue:  { bg: '#fee2e2', color: '#dc2626', label: 'Overdue' },
  partial:  { bg: '#ede9fe', color: '#6d28d9', label: 'Part paid' },
};
const fmtD = (d) => d ? new Date(String(d).length === 10 ? `${d}T00:00:00` : d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : '—';
const monthStart = () => { const d = new Date(); d.setDate(1); return localDate(d); };

// ── component ─────────────────────────────────────────────────────────────────
export default function PaymentGateway({ embedded = false }) {
  const [invoices,    setInvoices]    = useState([]);
  const [history,     setHistory]     = useState([]);
  const [kpis,        setKpis]        = useState(null);
  const [gwMode,      setGwMode]      = useState(null);   // 'live' | 'test' | 'unconfigured' | null
  const [loading,     setLoading]     = useState(true);
  const [histLoading, setHistLoading] = useState(false);
  const [tab,         setTab]         = useState('collect');

  // action state
  const [sending,     setSending]     = useState(null);   // invoice id being link-sent
  const [paying,      setPaying]      = useState(null);   // invoice id in checkout
  const [msg,         setMsg]         = useState({ text: '', type: '' });

  // filters (client-side)
  const [search,      setSearch]      = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [dueFilter,   setDueFilter]   = useState('all');

  // history date range
  const [histFrom, setHistFrom] = useState(monthStart);
  const [histTo,   setHistTo]   = useState(today);
  const [histSource, setHistSource] = useState('all');
  const [histError, setHistError] = useState('');

  const abortRef = useRef(null);

  const flash = (text, type = 'success') => {
    setMsg({ text, type });
    setTimeout(() => setMsg({ text: '', type: '' }), 5000);
  };

  // ── load config-status (once) ──
  useEffect(() => {
    api.get('/payments/config-status')
      .then(r => setGwMode(r.data?.mode ?? 'unconfigured'))
      .catch(() => setGwMode('unconfigured'));
  }, []);

  // ── load invoices + kpis ──
  const loadCollect = useCallback(async () => {
    setLoading(true);
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const [invRes, kpiRes] = await Promise.all([
        api.get('/payments/unpaid-invoices', { signal: ctrl.signal }).catch(() => null),
        api.get('/payments/kpis',            { signal: ctrl.signal }).catch(() => null),
      ]);
      setInvoices(invRes?.data?.data  || []);
      setKpis(kpiRes?.data?.data      || null);
    } catch (e) {
      if (e?.name !== 'AbortError' && e?.name !== 'CanceledError') {
        setInvoices([]);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  // ── load payment history ──
  const loadHistory = useCallback(async () => {
    setHistLoading(true);
    try {
      const params = {};
      if (histFrom) params.from = histFrom;
      if (histTo)   params.to   = histTo;
      setHistError('');
      const res = await api.get('/payments/history', { params });
      setHistory(res?.data?.data || []);
    } catch (e) {
      setHistory([]);
      setHistError(e.response?.data?.message || 'Payment history could not be loaded');
    } finally {
      setHistLoading(false);
    }
  }, [histFrom, histTo]);

  useEffect(() => { loadCollect(); }, [loadCollect]);
  useEffect(() => { if (tab === 'history') loadHistory(); }, [tab, loadHistory]);

  // ── client-side filtering ──
  const filtered = invoices.filter(inv => {
    const q = search.toLowerCase();
    if (q && !inv.invoice_number?.toLowerCase().includes(q) && !inv.client_name?.toLowerCase().includes(q)) return false;
    if (statusFilter !== 'all' && inv.collection_status !== statusFilter) return false;
    if (dueFilter === 'overdue' && !(inv.days_overdue > 0)) return false;
    if (dueFilter === 'this_week') {
      // Calendar dates as strings — new Date('Y-M-D') is UTC midnight.
      const due = String(inv.due_date || '').slice(0, 10);
      const t = today();
      const wk = new Date(); wk.setDate(wk.getDate() + 7);
      if (!due || due < t || due > localDate(wk)) return false;
    }
    return true;
  });
  const filteredHistory = history.filter(h => histSource === 'all' || h.source === histSource);

  // ── actions ──
  const sendLink = async (inv) => {
    setSending(inv.id);
    try {
      const res = await api.post('/payments/create-link', { invoice_id: inv.id });
      if (res.data?.url) {
        flash(`Payment link sent${res.data.simulated ? ' (demo)' : ''}: ${res.data.url}`);
        loadCollect();
      }
    } catch (e) {
      flash(e.response?.data?.message || 'Failed to create payment link', 'error');
    } finally {
      setSending(null);
    }
  };

  const copyLink = (url) => {
    navigator.clipboard?.writeText(url).then(() => flash('Link copied to clipboard'));
  };

  const collectNow = async (inv) => {
    setPaying(inv.id);
    try {
      // The server charges the invoice's balance; the screen used to send the
      // full total, so a part-paid invoice was charged in full again.
      const orderRes = await api.post('/payments/create-order', {
        invoice_id:  inv.id,
        description: `Invoice ${inv.invoice_number}`,
      });
      const { order_id, amount, currency, key_id, simulated } = orderRes.data;

      if (simulated) {
        flash(`Demo mode: a checkout for ${formatINR(inv.amount_due)} on ${inv.invoice_number} was simulated — nothing was recorded.`);
        setPaying(null);
        return;
      }

      const loaded = await loadRazorpayScript();
      if (!loaded) { flash('Failed to load Razorpay. Check internet connection.', 'error'); setPaying(null); return; }

      const options = {
        key: key_id,
        amount, currency,
        name:        'Pulse ERP',
        description: `Invoice ${inv.invoice_number}`,
        order_id,
        handler: async (response) => {
          try {
            await api.post('/payments/verify', {
              razorpay_order_id:   response.razorpay_order_id,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature:  response.razorpay_signature,
            });
            flash(`Payment of ${formatINR(inv.amount_due)} received from ${inv.client_name}.`);
            loadCollect();
          } catch {
            flash('Payment received but verification failed. Contact support.', 'error');
          }
        },
        prefill: { name: inv.client_name, email: inv.client_email || '' },
        theme:   { color: '#6B3FDB' },
        modal:   { ondismiss: () => setPaying(null) },
      };
      new window.Razorpay(options).open();
    } catch (e) {
      flash(e.response?.data?.message || 'Payment initiation failed', 'error');
    } finally {
      setPaying(null);
    }
  };

  // ── CSV export for history ──
  const exportCSV = () => {
    if (!filteredHistory.length) return;
    const hdr = ['Invoice', 'Client', 'Amount', 'Mode', 'Reference', 'Paid On', 'Recorded In'].map(csvCell).join(',');
    const rows = filteredHistory.map(h =>
      [h.invoice_number, h.party_name, h.amount, h.payment_mode, h.transaction_id, fmtD(h.paid_at), h.source]
        .map(csvCell).join(',')
    );
    const blob = new Blob([[hdr, ...rows].join('\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `payment-history-${today()}.csv`;
    a.click();
  };

  // ── styles ────────────────────────────────────────────────────────────────
  const tabBtn = (t) => ({
    padding: '8px 20px', border: 'none', cursor: 'pointer',
    borderRadius: '6px 6px 0 0', fontWeight: 600, fontSize: 14,
    background: tab === t ? '#6B3FDB' : '#e9e4ff',
    color:      tab === t ? '#fff'    : '#6B3FDB',
  });

  const btn = (variant, small) => {
    const base = { border: 'none', borderRadius: 6, cursor: 'pointer', fontWeight: 600, fontSize: small ? 11 : 12, padding: small ? '4px 9px' : '5px 11px', whiteSpace: 'nowrap' };
    if (variant === 'primary')   return { ...base, background: '#6B3FDB', color: '#fff' };
    if (variant === 'secondary') return { ...base, background: '#e9e4ff', color: '#6B3FDB' };
    if (variant === 'success')   return { ...base, background: '#dcfce7', color: '#16a34a' };
    if (variant === 'danger')    return { ...base, background: '#fee2e2', color: '#dc2626' };
    return base;
  };

  const kpiCard = (label, value, sub, color) => (
    <div key={label} style={{ background: '#fff', border: `1px solid ${color}33`, borderRadius: 10, padding: '14px 18px', flex: '1 1 160px', minWidth: 150 }}>
      <div style={{ fontSize: 11, color: '#6b7280', marginBottom: 4 }}>{label}</div>
      <div style={{ fontSize: 20, fontWeight: 700, color }}>{value}</div>
      {sub && <div style={{ fontSize: 11, color: '#9ca3af', marginTop: 2 }}>{sub}</div>}
    </div>
  );

  const linkBadge = (status) => {
    const m = LINK_BADGE[status] || LINK_BADGE.not_sent;
    return <span style={{ padding: '2px 7px', borderRadius: 10, fontSize: 10, fontWeight: 700, background: m.bg, color: m.color }}>{m.label}</span>;
  };

  const statusBadge = (status, daysOverdue) => {
    const m = STATUS_BADGE[status] || STATUS_BADGE.open;
    return (
      <span style={{ padding: '2px 8px', borderRadius: 10, fontSize: 11, fontWeight: 700, background: m.bg, color: m.color }}>
        {status === 'overdue' ? `Overdue ${daysOverdue}d` : m.label}
      </span>
    );
  };

  // ── render ────────────────────────────────────────────────────────────────
  return (
    <PageShell embedded={embedded} dock={
      <PageHero
        icon={ReceiptIndianRupee}
        eyebrow="Finance"
        title="Payment Collection"
        subtitle="Collect payments via Razorpay — UPI, Cards, Net Banking, Wallets"
      />
    }>

      {/* header */}

      {/* gateway mode banner — generic, no env var names */}
      {gwMode === 'unconfigured' && (
        <div style={{ background: '#ede9fe', border: '1px solid #c4b5fd', borderRadius: 8, padding: '10px 16px', marginBottom: 14, display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: 18 }}>⚠️</span>
          <div style={{ fontSize: 13, color: '#5b21b6' }}>
            <strong>Test Mode:</strong> Payment gateway is in test mode. Contact your administrator to enable live payments.
          </div>
        </div>
      )}
      {gwMode === 'test' && (
        <div style={{ background: '#ede9fe', border: '1px solid #c4b5fd', borderRadius: 8, padding: '10px 16px', marginBottom: 14, display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: 18 }}>🧪</span>
          <div style={{ fontSize: 13, color: '#5b21b6' }}>
            <strong>Razorpay Test Mode</strong> — Payments processed in test environment. Switch to live mode when ready.
          </div>
        </div>
      )}
      {gwMode === 'live' && (
        <div style={{ background: '#dcfce7', border: '1px solid #86efac', borderRadius: 8, padding: '10px 16px', marginBottom: 14, display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: 18 }}>✅</span>
          <div style={{ fontSize: 13, color: '#166534' }}>
            <strong>Razorpay Live Mode</strong> — Real payments active.
          </div>
        </div>
      )}

      {/* flash message */}
      {msg.text && (
        <div style={{
          marginBottom: 12, padding: '10px 16px', borderRadius: 8, fontWeight: 500, fontSize: 13,
          background: msg.type === 'error' ? '#fef2f2' : '#f0fdf4',
          color:      msg.type === 'error' ? '#dc2626'  : '#16a34a',
          border:     `1px solid ${msg.type === 'error' ? '#fecaca' : '#bbf7d0'}`,
        }}>
          {msg.text}
        </div>
      )}

      {/* KPI cards */}
      {tab === 'collect' && kpis && (
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 16 }}>
          {kpiCard('Total Outstanding',     formatINR(kpis.total_outstanding),    'across open invoices',   '#dc2626')}
          {kpiCard('Collected This Month',  formatINR(kpis.collected_this_month), 'gateway + Receivables receipts', '#16a34a')}
          {kpiCard('Overdue Invoices',      kpis.overdue_count,                   'past due date',          '#6d28d9')}
          {kpiCard('Payment Links Sent',    kpis.links_sent,                      'this month',             '#2563eb')}
        </div>
      )}

      {/* tabs */}
      <div style={{ display: 'flex', gap: 4, borderBottom: '2px solid #e9e4ff', marginBottom: 0 }}>
        <button style={tabBtn('collect')} onClick={() => setTab('collect')}>Collect Payment</button>
        <button style={tabBtn('history')} onClick={() => setTab('history')}>Payment History</button>
      </div>

      <div style={{ background: '#fff', border: '1px solid #e9e4ff', borderTop: 'none', borderRadius: '0 8px 8px 8px', padding: 20 }}>

        {/* ── COLLECT TAB ── */}
        {tab === 'collect' && (
          <>
            {/* filters */}
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 14, alignItems: 'center' }}>
              <input
                placeholder="Search invoice or client…"
                value={search}
                onChange={e => setSearch(e.target.value)}
                style={{ flex: '1 1 180px', padding: '6px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13 }}
              />
              <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)}
                style={{ padding: '6px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13 }}>
                <option value="all">All Status</option>
                <option value="open">Open</option>
                <option value="partial">Part paid</option>
                <option value="overdue">Overdue</option>
              </select>
              <select value={dueFilter} onChange={e => setDueFilter(e.target.value)}
                style={{ padding: '6px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13 }}>
                <option value="all">All Due Dates</option>
                <option value="this_week">Due This Week</option>
                <option value="overdue">Overdue Only</option>
              </select>
              <button onClick={loadCollect} style={{ ...btn('secondary'), padding: '6px 12px' }}>↻ Refresh</button>
            </div>
            <p style={{ margin: '0 0 12px', fontSize: 12, color: '#6b7280' }}>
              Cash, cheque or bank-transfer receipts are recorded in <strong>Finance → Receivables → Customer Outstanding</strong> (Record Payment), where a part payment and the bank account can be entered. This tab collects online through the gateway.
            </p>

            {loading ? (
              <div style={{ textAlign: 'center', padding: 40, color: '#6B3FDB' }}>Loading…</div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                  <thead>
                    <tr style={{ background: '#f5f3ff' }}>
                      {['Invoice', 'Client', 'Invoice Total', 'Amount Due', 'Due Date', 'Status', 'Link Status', 'Actions'].map(h => (
                        <th key={h} style={{ padding: '9px 10px', textAlign: 'left', borderBottom: '1px solid #e9e4ff', color: '#4c1d95', fontWeight: 600, whiteSpace: 'nowrap' }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {filtered.map(inv => {
                      const linkStatus = inv.payment_link_status || 'not_sent';
                      const hasLink    = !!inv.payment_link_url;
                      return (
                        <tr key={inv.id} style={{ borderBottom: '1px solid #f0ebff' }}>
                          <td style={{ padding: '8px 10px', fontWeight: 600, color: '#6B3FDB', whiteSpace: 'nowrap' }}>{inv.invoice_number}</td>
                          <td style={{ padding: '8px 10px' }}>{inv.client_name}</td>
                          <td style={{ padding: '8px 10px', color: '#6b7280', whiteSpace: 'nowrap' }}>{formatINR(inv.total_amount)}</td>
                          <td style={{ padding: '8px 10px', fontWeight: 700, whiteSpace: 'nowrap' }}>{formatINR(inv.amount_due)}</td>
                          <td style={{ padding: '8px 10px', color: '#6b7280', whiteSpace: 'nowrap' }}>{fmtD(inv.due_date)}</td>
                          <td style={{ padding: '8px 10px' }}>{statusBadge(inv.collection_status, inv.days_overdue)}</td>
                          <td style={{ padding: '8px 10px' }}>{linkBadge(linkStatus)}</td>
                          <td style={{ padding: '8px 10px' }}>
                            <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                              {/* Send Link */}
                              {!hasLink && (
                                <button
                                  onClick={() => sendLink(inv)}
                                  disabled={sending === inv.id}
                                  style={{ ...btn('primary', true), opacity: sending === inv.id ? 0.6 : 1 }}
                                  title="Create and send Razorpay payment link to client"
                                >
                                  {sending === inv.id ? '…' : '🔗 Send Link'}
                                </button>
                              )}
                              {/* Copy Link */}
                              {hasLink && (
                                <button onClick={() => copyLink(inv.payment_link_url)} style={btn('secondary', true)} title="Copy link URL">
                                  📋 Copy Link
                                </button>
                              )}
                              {/* Collect Now */}
                              <button
                                onClick={() => collectNow(inv)}
                                disabled={paying === inv.id}
                                style={{ ...btn('primary', true), opacity: paying === inv.id ? 0.6 : 1 }}
                                title="Open Razorpay checkout for in-person collection"
                              >
                                {paying === inv.id ? 'Opening…' : '💳 Collect Now'}
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                    {filtered.length === 0 && (
                      <tr>
                        <td colSpan={8} style={{ textAlign: 'center', padding: 30, color: '#9ca3af' }}>
                          {loading ? 'Loading…' : invoices.length === 0 ? 'No unpaid invoices found.' : 'No invoices match the current filters.'}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}

        {/* ── HISTORY TAB ── */}
        {tab === 'history' && (
          <>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 14, alignItems: 'center' }}>
              <label style={{ fontSize: 13, color: '#6b7280' }}>From:
                <input type="date" value={histFrom} onChange={e => setHistFrom(e.target.value)}
                  style={{ marginLeft: 6, padding: '4px 8px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13 }} />
              </label>
              <label style={{ fontSize: 13, color: '#6b7280' }}>To:
                <input type="date" value={histTo} onChange={e => setHistTo(e.target.value)}
                  style={{ marginLeft: 6, padding: '4px 8px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13 }} />
              </label>
              <select value={histSource} onChange={e => setHistSource(e.target.value)} aria-label="Recorded in"
                style={{ padding: '5px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13 }}>
                <option value="all">All sources</option>
                <option value="Gateway">Gateway</option>
                <option value="Receivables">Receivables receipts</option>
                <option value="Invoices">Invoices (marked paid)</option>
              </select>
              <button onClick={loadHistory} style={{ ...btn('secondary'), padding: '6px 12px' }}>↻ Refresh</button>
              <button onClick={exportCSV} disabled={!filteredHistory.length}
                style={{ ...btn('primary'), padding: '6px 12px', opacity: filteredHistory.length ? 1 : 0.5 }}>
                ⬇ Export CSV
              </button>
              <div style={{ marginLeft: 'auto', fontSize: 13, color: '#6b7280' }}>{filteredHistory.length} records</div>
              {filteredHistory.length > 0 && (
                <div style={{ fontSize: 13, fontWeight: 700, color: '#16a34a' }}>
                  Total: {formatINR(filteredHistory.reduce((s, h) => s + parseFloat(h.amount || 0), 0))}
                </div>
              )}
            </div>
            {histError && (
              <div role="alert" style={{ marginBottom: 12, padding: '8px 12px', borderRadius: 6, background: '#fef2f2', color: '#dc2626', fontSize: 13 }}>{histError}</div>
            )}

            {histLoading ? (
              <div style={{ textAlign: 'center', padding: 40, color: '#6B3FDB' }}>Loading…</div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                  <thead>
                    <tr style={{ background: '#f5f3ff' }}>
                      {['Invoice', 'Client', 'Amount', 'Mode', 'Reference', 'Paid On', 'Recorded In'].map(h => (
                        <th key={h} style={{ padding: '9px 10px', textAlign: 'left', borderBottom: '1px solid #e9e4ff', color: '#4c1d95', fontWeight: 600 }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {filteredHistory.map((p, i) => (
                      <tr key={p.key || i} style={{ borderBottom: '1px solid #f0ebff' }}>
                        <td style={{ padding: '8px 10px', fontWeight: 600, color: '#6B3FDB' }}>{p.invoice_number || '—'}</td>
                        <td style={{ padding: '8px 10px' }}>{p.party_name}</td>
                        <td style={{ padding: '8px 10px', fontWeight: 700 }}>{formatINR(p.amount)}</td>
                        <td style={{ padding: '8px 10px', textTransform: 'capitalize' }}>{p.payment_mode}</td>
                        <td style={{ padding: '8px 10px', fontFamily: 'monospace', fontSize: 11, color: '#6b7280' }}>
                          {p.transaction_id || '—'}
                        </td>
                        <td style={{ padding: '8px 10px', color: '#6b7280' }}>{fmtD(p.paid_at)}</td>
                        <td style={{ padding: '8px 10px' }}>
                          <span style={{ padding: '2px 8px', borderRadius: 10, fontSize: 11, fontWeight: 700, background: p.source === 'Gateway' ? '#d1fae5' : '#ede9fe', color: p.source === 'Gateway' ? '#16a34a' : '#6d28d9' }}>
                            {p.source}
                          </span>
                        </td>
                      </tr>
                    ))}
                    {filteredHistory.length === 0 && (
                      <tr><td colSpan={7} style={{ textAlign: 'center', padding: 30, color: '#9ca3af' }}>No payment transactions found for this period.</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>

    </PageShell>
  );
}
