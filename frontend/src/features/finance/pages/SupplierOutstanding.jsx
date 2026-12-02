import { useState, useEffect, useCallback, Fragment, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Download, Printer, RefreshCw, Search, X, ChevronRight, ChevronDown, CreditCard } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { useFY } from '@/context/FYContext';
import { today } from '../financeUtils';
import { fmtDate, dayOf, money, billStatus, statusStyle, statusLabel, errText, downloadCsv } from '../components/payables/payablesUtils';

/**
 * Payables › AP Ageing (rebuilt 2 Dec 26).
 *
 * Fixed: "Pay Now" posted a payment with supplier_id and NO allocation — the
 * money left the bank in the ledger while every bill (and this report) still
 * showed it owed; draft, pending and rejected bills were counted as payables;
 * the default date was UTC (yesterday until 05:30 IST); the drill-down showed
 * bills of every status; supplier names with commas broke the CSV; the page
 * drew its own hero inside the Payables hub; indigo instead of brand purple.
 * Pay Now now applies the payment to the supplier's oldest-due approved bills.
 */

const BUCKETS = [
  { key: 'not_yet_due', label: 'Not yet due', color: '#15803d', bg: '#f0fdf4' },
  { key: 'due_1_30',    label: '1–30 days',   color: '#a16207', bg: '#fefce8' },
  { key: 'due_31_60',   label: '31–60 days',  color: '#c2410c', bg: '#fff7ed' },
  { key: 'due_61_90',   label: '61–90 days',  color: '#dc2626', bg: '#fef2f2' },
  { key: 'due_90plus',  label: '90+ days',    color: '#7f1d1d', bg: '#fdf2f8' },
];
const METHODS = ['NEFT', 'RTGS', 'IMPS', 'Bank Transfer', 'UPI', 'Cheque', 'Cash'];
const inp = { padding: '7px 10px', border: '1px solid #e5e7eb', borderRadius: 7, fontSize: 13, background: '#fff' };
const btn = { display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 14px', borderRadius: 7, border: '1px solid #e5e7eb', background: '#fff', color: '#374151', fontSize: 13, cursor: 'pointer' };
const btnPrimary = { ...btn, background: 'var(--color-primary, #6B3FDB)', color: '#fff', border: 'none', fontWeight: 600 };
const th = (align = 'left', color = '#374151') => ({ padding: '10px 12px', textAlign: align, fontWeight: 600, color, borderBottom: '1px solid #e5e7eb', whiteSpace: 'nowrap', background: '#f9fafb', fontSize: 12 });
const td = (align = 'left') => ({ padding: '9px 12px', textAlign: align, borderBottom: '1px solid #f3f4f6', fontVariantNumeric: 'tabular-nums' });
const dash = (v) => (Number(v || 0) > 0 ? money(v) : '—');

export default function SupplierOutstanding() {
  const toast = useToast();
  const { availableFYs } = useFY();
  const [, setSp] = useSearchParams();
  const [date, setDate] = useState(today());
  const [rows, setRows] = useState([]);
  const [summary, setSummary] = useState(null);
  const [ledger, setLedger] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [q, setQ] = useState('');
  const [bucket, setBucket] = useState('all');
  const [expanded, setExpanded] = useState({});
  const [drill, setDrill] = useState({});
  const [banks, setBanks] = useState([]);
  const [payFor, setPayFor] = useState(null);
  const [payForm, setPayForm] = useState(null);
  const [paying, setPaying] = useState(false);

  useEffect(() => {
    api.get('/finance/bank-accounts').then(r => setBanks((Array.isArray(r.data) ? r.data : r.data?.data || []).filter(b => b.is_active !== false))).catch(() => {});
  }, []);

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const r = await api.get('/finance/supplier-outstanding', { params: { as_of_date: date } });
      setRows(r.data?.rows ?? []);
      setSummary(r.data?.summary ?? null);
      setLedger(r.data?.ledger ?? null);
      setDrill({}); setExpanded({});
    } catch (e) {
      setRows([]); setSummary(null); setError(errText(e, 'Could not load AP ageing.'));
    } finally { setLoading(false); }
  }, [date]);
  useEffect(() => { load(); }, [load]);

  const toggle = async (sid) => {
    const key = sid || 'none';
    if (expanded[key]) { setExpanded(e => ({ ...e, [key]: false })); return; }
    setExpanded(e => ({ ...e, [key]: true }));
    if (drill[key] || !sid) return;
    try {
      const r = await api.get('/finance/bills', { params: { supplier_id: sid, date_to: date } });
      const open = (Array.isArray(r.data) ? r.data : []).filter(b => ['approved', 'part_paid', 'overdue'].includes(billStatus(b)));
      setDrill(d => ({ ...d, [key]: open }));
    } catch { setDrill(d => ({ ...d, [key]: [] })); }
  };

  const filtered = useMemo(() => {
    const s = q.trim().toLowerCase();
    return rows.filter(r => (!s || (r.supplier_name || '').toLowerCase().includes(s) || (r.gstin || '').toLowerCase().includes(s))
      && (bucket === 'all' || Number(r[bucket] || 0) > 0));
  }, [rows, q, bucket]);
  const tot = filtered.reduce((a, r) => {
    for (const k of ['not_yet_due', 'due_1_30', 'due_31_60', 'due_61_90', 'due_90plus', 'unapplied_credit', 'balance']) a[k] += Number(r[k] || 0);
    return a;
  }, { not_yet_due: 0, due_1_30: 0, due_31_60: 0, due_61_90: 0, due_90plus: 0, unapplied_credit: 0, balance: 0 });
  const hasCredit = rows.some(r => Number(r.unapplied_credit) > 0);

  const exportCsv = () => downloadCsv(`AP_Ageing_${date}.csv`, [
    [`AP ageing as of ${fmtDate(date)}`],
    ['Supplier', 'GSTIN', 'Bills', 'Not yet due', '1-30', '31-60', '61-90', '90+', 'Unapplied debit notes', 'Outstanding', 'Oldest overdue (days)'],
    ...filtered.map(r => [r.supplier_name, r.gstin, r.bill_count, ...['not_yet_due', 'due_1_30', 'due_31_60', 'due_61_90', 'due_90plus'].map(k => Number(r[k] || 0).toFixed(2)),
      Number(r.unapplied_credit || 0).toFixed(2), Number(r.balance || 0).toFixed(2), r.max_days_overdue ?? 0]),
    ['Total', '', '', ...['not_yet_due', 'due_1_30', 'due_31_60', 'due_61_90', 'due_90plus', 'unapplied_credit', 'balance'].map(k => tot[k].toFixed(2))],
  ]);

  const openBill = (id) => { const sp = new URLSearchParams(); sp.set('tab', 'bills'); sp.set('bill', String(id)); setSp(sp); };

  const openPay = (r) => {
    setPayFor(r);
    setPayForm({ amount: Math.max(Number(r.balance) || 0, 0).toFixed(2), payment_date: today(), payment_method: 'NEFT', bank_account_id: banks.length === 1 ? String(banks[0].id) : '', reference_number: '', notes: '' });
  };
  const owedOnBills = payFor ? Number(payFor.balance || 0) + Number(payFor.unapplied_credit || 0) : 0;
  const pay = async () => {
    const amt = Number(payForm.amount);
    if (!(amt > 0)) { toast.error('Enter the amount paid'); return; }
    if (amt > owedOnBills + 0.005) { toast.error(`Only ${money(owedOnBills)} is open on this supplier's approved bills`); return; }
    if (payForm.payment_method !== 'Cash' && !payForm.bank_account_id) { toast.error('Choose the bank account it was paid from'); return; }
    setPaying(true);
    try {
      const r = await api.post('/finance/payments', {
        supplier_id: payFor.supplier_id, amount: amt, payment_date: payForm.payment_date, payment_method: payForm.payment_method,
        bank_account_id: payForm.payment_method === 'Cash' ? null : payForm.bank_account_id,
        reference_number: payForm.reference_number, notes: payForm.notes,
      });
      const applied = (r.data?.allocations || []).map(a => `${a.bill_number} ${money(a.amount)}`).join(', ');
      toast.success(`Payment ${r.data?.payment_number} recorded — applied to ${applied}`);
      setPayFor(null); setPayForm(null);
      load();
    } catch (e) {
      toast.error(errText(e, 'Payment failed'));
    } finally { setPaying(false); }
  };

  return (
    <div>
      <p style={{ margin: '0 0 10px', color: '#6b7280', fontSize: 13 }}>
        What is owed to each supplier on approved bills, by how far past due.
      </p>
      {ledger && (Math.abs(ledger.difference) < 0.01 ? (
        <div style={{ fontSize: 12, color: '#15803d', background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: 8, padding: '8px 12px', marginBottom: 12 }}>
          Agrees with Accounts Payable in the ledger ({money(ledger.ap_balance)}).
        </div>
      ) : (
        <div style={{ fontSize: 12, color: '#92400e', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 8, padding: '8px 12px', marginBottom: 12 }}>
          Accounts Payable in the ledger is <strong>{money(ledger.ap_balance)}</strong>; approved bills account for {money(summary?.balance)}.
          {' '}The difference of <strong>{money(ledger.difference)}</strong> was posted to AP without a supplier bill
          {ledger.not_on_bills?.length ? ` (${ledger.not_on_bills.map(p => `${p.source} ${money(p.amount)}`).join(', ')})` : ''} — it cannot be aged or paid here until a bill is recorded for it.
        </div>
      ))}

      {/* Bucket cards */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, marginBottom: 14 }}>
        <BucketCard label="Total outstanding" value={summary?.balance} color="var(--color-primary, #6B3FDB)" bg="#f5f3ff" active={bucket === 'all'} onClick={() => setBucket('all')} />
        {BUCKETS.map(b => (
          <BucketCard key={b.key} label={b.label} value={summary?.[b.key]} color={b.color} bg={b.bg} active={bucket === b.key} onClick={() => setBucket(bucket === b.key ? 'all' : b.key)} />
        ))}
      </div>

      {/* Filters */}
      <div style={{ background: '#fff', borderRadius: 10, padding: '12px 14px', marginBottom: 14, border: '1px solid #eef0f4', display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <label style={{ fontSize: 11, color: '#6b7280' }}>Ageing as of
          <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
            <input type="date" value={date} max={today()} onChange={e => setDate(e.target.value || today())} style={inp} />
            <select value="" onChange={e => { const f = availableFYs.find(x => x.fy === e.target.value); if (f) setDate(f.endStr > today() ? today() : f.endStr); }} style={inp} aria-label="End of financial year">
              <option value="">FY end…</option>
              {availableFYs.map(f => <option key={f.fy} value={f.fy}>{f.label}</option>)}
            </select>
          </div>
        </label>
        <label style={{ fontSize: 11, color: '#6b7280' }}>Supplier
          <div style={{ position: 'relative', marginTop: 4 }}>
            <Search size={13} style={{ position: 'absolute', left: 9, top: 10, color: '#9ca3af' }} />
            <input value={q} onChange={e => setQ(e.target.value)} placeholder="Name or GSTIN" style={{ ...inp, paddingLeft: 28, width: 220 }} />
          </div>
        </label>
        <label style={{ fontSize: 11, color: '#6b7280' }}>Bucket
          <select value={bucket} onChange={e => setBucket(e.target.value)} style={{ ...inp, display: 'block', marginTop: 4 }}>
            <option value="all">All buckets</option>
            {BUCKETS.map(b => <option key={b.key} value={b.key}>{b.label}</option>)}
          </select>
        </label>
        {(q || bucket !== 'all' || date !== today()) && <button style={btn} onClick={() => { setQ(''); setBucket('all'); setDate(today()); }}><X size={12} /> Reset</button>}
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
          <button style={btn} onClick={load} title="Refresh"><RefreshCw size={13} /></button>
          <button style={btn} onClick={exportCsv} disabled={!filtered.length}><Download size={13} /> CSV</button>
          <button style={btn} onClick={() => window.print()}><Printer size={13} /> Print</button>
        </div>
      </div>

      {date !== today() && (
        <div style={{ fontSize: 12, color: '#92400e', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 8, padding: '8px 12px', marginBottom: 12 }}>
          Bills dated after {fmtDate(date)} are left out and ageing is counted to that date; balances are as they stand today.
        </div>
      )}

      <div style={{ background: '#fff', borderRadius: 10, border: '1px solid #eef0f4', overflow: 'hidden' }}>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr>
                <th style={th()} />
                <th style={th()}>Supplier</th>
                <th style={th('right')}>Bills</th>
                {BUCKETS.map(b => <th key={b.key} style={th('right', b.color)}>{b.label}</th>)}
                {hasCredit && <th style={th('right')}>Debit-note credit</th>}
                <th style={th('right')}>Outstanding</th>
                <th style={th('center')}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan={11} style={{ padding: 36, textAlign: 'center', color: '#9ca3af' }}>Loading…</td></tr>
              ) : error ? (
                <tr><td colSpan={11} style={{ padding: 36, textAlign: 'center', color: '#dc2626' }}>{error} <button style={btn} onClick={load}>Retry</button></td></tr>
              ) : filtered.length === 0 ? (
                <tr><td colSpan={11} style={{ padding: 36, textAlign: 'center', color: '#9ca3af' }}>
                  {rows.length ? 'No supplier matches these filters.' : 'Nothing is owed on approved bills as of this date.'}
                </td></tr>
              ) : filtered.map(r => {
                const key = r.supplier_id || 'none';
                return (
                  <Fragment key={key}>
                    <tr style={{ background: Number(r.due_90plus) > 0 ? '#fff5f5' : undefined, cursor: 'pointer' }} onClick={() => toggle(r.supplier_id)}>
                      <td style={{ ...td('center'), width: 28 }}>{expanded[key] ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</td>
                      <td style={td()}>
                        <div style={{ fontWeight: 600 }}>{r.supplier_name}</div>
                        {r.gstin && <div style={{ fontSize: 11, color: '#6b7280', fontFamily: 'monospace' }}>{r.gstin}</div>}
                      </td>
                      <td style={td('right')}>{r.bill_count}</td>
                      {BUCKETS.map(b => <td key={b.key} style={{ ...td('right'), color: Number(r[b.key]) > 0 ? b.color : '#d1d5db' }}>{dash(r[b.key])}</td>)}
                      {hasCredit && <td style={{ ...td('right'), color: '#15803d' }}>{Number(r.unapplied_credit) > 0 ? `– ${money(r.unapplied_credit)}` : '—'}</td>}
                      <td style={{ ...td('right'), fontWeight: 700 }}>{money(r.balance)}</td>
                      <td style={td('center')}>
                        {r.supplier_id && Number(r.balance) > 0 && (
                          <button style={{ ...btn, padding: '4px 10px', fontSize: 12, color: '#15803d', borderColor: '#bbf7d0', background: '#f0fdf4' }} onClick={e => { e.stopPropagation(); openPay(r); }}>
                            <CreditCard size={12} /> Pay
                          </button>
                        )}
                      </td>
                    </tr>
                    {expanded[key] && (
                      <tr><td colSpan={11} style={{ padding: '0 0 0 40px', background: '#fafafa', borderBottom: '1px solid #e5e7eb' }}>
                        {!drill[key] ? <div style={{ padding: 12, fontSize: 12, color: '#6b7280' }}>{r.supplier_id ? 'Loading bills…' : 'These bills have no supplier set — open them from Supplier Bills to fix.'}</div>
                          : !drill[key].length ? <div style={{ padding: 12, fontSize: 12, color: '#9ca3af' }}>No open approved bills.</div>
                          : (
                            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                              <thead><tr style={{ color: '#6b7280' }}>{['Bill #', 'Bill date', 'Due date', 'Net payable', 'Paid', 'Balance', 'Age', 'Status'].map(h => <th key={h} style={{ ...th(['Net payable', 'Paid', 'Balance'].includes(h) ? 'right' : 'left'), background: 'transparent' }}>{h}</th>)}</tr></thead>
                              <tbody>
                                {drill[key].map(b => {
                                  const due = dayOf(b.due_date);
                                  const days = due ? Math.round((new Date(`${date}T00:00:00`) - new Date(`${due}T00:00:00`)) / 86400000) : 0;
                                  const st = billStatus(b);
                                  return (
                                    <tr key={b.id}>
                                      <td style={td()}><button style={{ background: 'none', border: 'none', color: 'var(--color-primary, #6B3FDB)', cursor: 'pointer', fontWeight: 600, padding: 0 }} onClick={() => openBill(b.id)}>{b.bill_number}</button></td>
                                      <td style={td()}>{fmtDate(b.bill_date)}</td>
                                      <td style={{ ...td(), color: days > 0 ? '#dc2626' : undefined }}>{fmtDate(b.due_date)}</td>
                                      <td style={td('right')}>{money(b.net_payable ?? b.total_amount)}</td>
                                      <td style={td('right')}>{money(b.paid_amount)}</td>
                                      <td style={{ ...td('right'), fontWeight: 700 }}>{money(b.balance)}</td>
                                      <td style={td()}>{days > 0 ? `${days}d overdue` : days === 0 ? 'Due today' : `${-days}d left`}</td>
                                      <td style={td()}><span style={statusStyle(st)}>{statusLabel(st)}</span></td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          )}
                      </td></tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
            {filtered.length > 0 && !loading && (
              <tfoot>
                <tr style={{ background: '#f9fafb', fontWeight: 700 }}>
                  <td style={td()} colSpan={3}>Total · {filtered.length} supplier{filtered.length !== 1 ? 's' : ''}</td>
                  {BUCKETS.map(b => <td key={b.key} style={{ ...td('right'), color: b.color }}>{money(tot[b.key])}</td>)}
                  {hasCredit && <td style={{ ...td('right'), color: '#15803d' }}>– {money(tot.unapplied_credit)}</td>}
                  <td style={td('right')}>{money(tot.balance)}</td>
                  <td style={td()} />
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </div>

      {payFor && payForm && (
        <div role="dialog" aria-label="Pay supplier" onClick={e => { if (e.target === e.currentTarget) setPayFor(null); }}
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 16 }}>
          <div style={{ background: '#fff', borderRadius: 12, padding: 22, width: 460, maxWidth: '100%', boxShadow: '0 24px 64px rgba(0,0,0,.18)' }}>
            <h3 style={{ margin: '0 0 2px', fontSize: 16 }}>Pay {payFor.supplier_name}</h3>
            <p style={{ margin: '0 0 16px', fontSize: 12, color: '#6b7280' }}>
              Outstanding {money(payFor.balance)}. The payment is applied to the oldest-due approved bills first.
            </p>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <Field label="Amount *"><input type="number" step="0.01" min="0.01" max={owedOnBills} value={payForm.amount} onChange={e => setPayForm(f => ({ ...f, amount: e.target.value }))} style={{ ...inp, width: '100%' }} /></Field>
              <Field label="Payment date *"><input type="date" max={today()} value={payForm.payment_date} onChange={e => setPayForm(f => ({ ...f, payment_date: e.target.value }))} style={{ ...inp, width: '100%' }} /></Field>
              <Field label="Method *"><select value={payForm.payment_method} onChange={e => setPayForm(f => ({ ...f, payment_method: e.target.value }))} style={{ ...inp, width: '100%' }}>{METHODS.map(m => <option key={m}>{m}</option>)}</select></Field>
              <Field label={payForm.payment_method === 'Cash' ? 'Paid from' : 'Paid from *'}>
                <select value={payForm.bank_account_id} disabled={payForm.payment_method === 'Cash'} onChange={e => setPayForm(f => ({ ...f, bank_account_id: e.target.value }))} style={{ ...inp, width: '100%' }}>
                  <option value="">{payForm.payment_method === 'Cash' ? 'Cash in hand' : '— Bank account —'}</option>
                  {banks.map(b => <option key={b.id} value={b.id}>{b.account_name}</option>)}
                </select>
              </Field>
            </div>
            <Field label="UTR / cheque / reference"><input value={payForm.reference_number} onChange={e => setPayForm(f => ({ ...f, reference_number: e.target.value }))} style={{ ...inp, width: '100%' }} /></Field>
            <Field label="Notes"><input value={payForm.notes} onChange={e => setPayForm(f => ({ ...f, notes: e.target.value }))} style={{ ...inp, width: '100%' }} /></Field>
            <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
              <button style={{ ...btn, flex: 1, justifyContent: 'center' }} onClick={() => setPayFor(null)}>Cancel</button>
              <button style={{ ...btnPrimary, flex: 2, justifyContent: 'center', opacity: paying ? 0.6 : 1 }} disabled={paying} onClick={pay}>{paying ? 'Recording…' : 'Record payment'}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function BucketCard({ label, value, color, bg, active, onClick }) {
  return (
    <button type="button" onClick={onClick}
      style={{ background: bg, border: `1.5px solid ${active ? color : 'transparent'}`, borderRadius: 10, padding: '12px 14px', cursor: 'pointer', textAlign: 'left', font: 'inherit' }}>
      <div style={{ fontSize: 11, color: '#6b7280', fontWeight: 500, marginBottom: 4 }}>{label}</div>
      <div style={{ fontSize: 17, fontWeight: 700, color }}>{money(value)}</div>
    </button>
  );
}

function Field({ label, children }) {
  return <label style={{ display: 'block', fontSize: 12, color: '#374151', fontWeight: 500, marginTop: 10 }}>{label}<div style={{ marginTop: 4 }}>{children}</div></label>;
}
