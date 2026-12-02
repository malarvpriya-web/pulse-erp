import { useState, useEffect, useRef, useCallback } from 'react';
import { IndianRupee } from 'lucide-react';
import api from '@/services/api/client';
import { useFY } from '@/context/FYContext';
import { PageHero, PageShell } from '@/components/pulse-ui';
import { today, addDays } from '../financeUtils';

// Parties offered for a cheque: customers for one received, suppliers for one
// issued (party_type 'Both' fits either). Untyped parties stay available.
const partyFits = (p, chequeType) => {
  const t = String(p.party_type || p.type || '').toLowerCase();
  if (!t || t === 'both') return true;
  return chequeType === 'receivable' ? t === 'customer' : t === 'supplier';
};

// ── helpers ──────────────────────────────────────────────────────────────────
const fmt = (n) =>
  '₹' + parseFloat(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 0 });

const fmtDate = (d) => {
  if (!d) return '—';
  return new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' });
};

function daysBadge(days) {
  const n = parseInt(days);
  if (isNaN(n)) return null;
  let bg, color, label;
  if (n < 0) { bg = '#fee2e2'; color = '#dc2626'; label = `${Math.abs(n)}d overdue`; }
  else if (n === 0) { bg = '#fee2e2'; color = '#dc2626'; label = 'Due Today'; }
  else if (n <= 7)  { bg = '#ede9fe'; color = '#6d28d9'; label = `${n}d`; }
  else if (n <= 30) { bg = '#ede9fe'; color = '#7c5cf0'; label = `${n}d`; }
  else              { bg = '#dcfce7'; color = '#16a34a'; label = `${n}d`; }
  return (
    <span style={{ background: bg, color, padding: '2px 8px', borderRadius: 4, fontSize: 11, fontWeight: 600, whiteSpace: 'nowrap' }}>
      {label}
    </span>
  );
}

function statusBadge(status) {
  const map = {
    pending:   { bg: '#e0f2fe', color: '#0369a1', label: 'Outstanding' },
    deposited: { bg: '#ede9fe', color: '#6d28d9', label: 'Deposited' },
    cleared:   { bg: '#dcfce7', color: '#16a34a', label: 'Cleared' },
    bounced:   { bg: '#fee2e2', color: '#dc2626', label: 'Bounced' },
    cancelled: { bg: '#f3f4f6', color: '#6b7280', label: 'Cancelled' },
  };
  const s = map[status] || { bg: '#f3f4f6', color: '#374151', label: status };
  return (
    <span style={{ background: s.bg, color: s.color, padding: '2px 8px', borderRadius: 4, fontSize: 11, fontWeight: 600 }}>
      {s.label}
    </span>
  );
}

function typeBadge(type) {
  if (type === 'receivable')
    return <span style={{ background: '#dcfce7', color: '#16a34a', padding: '2px 8px', borderRadius: 4, fontSize: 11, fontWeight: 600 }}>Received</span>;
  return <span style={{ background: '#e0f2fe', color: '#0369a1', padding: '2px 8px', borderRadius: 4, fontSize: 11, fontWeight: 600 }}>Issued</span>;
}

// ── KPI card ─────────────────────────────────────────────────────────────────
function KPICard({ label, value, subtext, color, alert }) {
  const colors = {
    green: { bg: '#f0fdf4', border: '#86efac', accent: '#16a34a' },
    blue:  { bg: '#eff6ff', border: '#93c5fd', accent: '#2563eb' },
    amber: { bg: '#f5f3ff', border: '#c4b5fd', accent: '#6d28d9' },
    red:   { bg: '#fff1f2', border: '#fca5a5', accent: '#dc2626' },
  };
  const c = colors[color] || colors.blue;
  return (
    <div style={{ background: c.bg, border: `1.5px solid ${c.border}`, borderRadius: 12, padding: '16px 20px', minWidth: 0, flex: 1 }}>
      <div style={{ fontSize: 12, color: '#6b7280', fontWeight: 500, marginBottom: 4 }}>{label}</div>
      <div style={{ fontSize: 22, fontWeight: 700, color: c.accent, marginBottom: 2 }}>
        {value}
        {alert && <span style={{ marginLeft: 8, fontSize: 14 }}>⚠</span>}
      </div>
      {subtext && <div style={{ fontSize: 11, color: '#9ca3af' }}>{subtext}</div>}
    </div>
  );
}

// ── Modal wrapper ─────────────────────────────────────────────────────────────
function Modal({ title, onClose, children }) {
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.4)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ background: '#fff', borderRadius: 14, width: 500, maxWidth: '95vw', boxShadow: '0 20px 50px rgba(0,0,0,.2)', padding: 28 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20 }}>
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>{title}</h2>
          <button onClick={onClose} style={{ border: 'none', background: 'none', fontSize: 20, cursor: 'pointer', color: '#9ca3af' }}>×</button>
        </div>
        {children}
      </div>
    </div>
  );
}

// ── Add PDC form ──────────────────────────────────────────────────────────────
function AddPDCModal({ onClose, onSaved, pdc = null }) {
  // pdc = a pending cheque being corrected; null = a new one.
  const [form, setForm] = useState(pdc ? {
    cheque_type: pdc.cheque_type, cheque_number: pdc.cheque_number || '',
    cheque_date: pdc.cheque_date ? String(pdc.cheque_date).slice(0, 10) : '',
    amount: pdc.amount ?? '', party_id: pdc.party_id || '', bank_name: pdc.bank_name || '',
    bank_account_id: pdc.bank_account_id ? String(pdc.bank_account_id) : '',
    reference_type: pdc.reference_type || '', notes: pdc.notes || '',
    reference_id: pdc.reference_id ? String(pdc.reference_id) : '',
  } : {
    cheque_type: 'receivable', cheque_number: '', cheque_date: '',
    amount: '', party_id: '', bank_name: '', bank_account_id: '',
    reference_type: '', notes: '', reference_id: '', payment_request_line_id: '',
  });
  const [parties, setParties] = useState([]);
  // Daily Payment Request (2 Dec 26): an issued cheque pays money, so it needs
  // the super admin's approval — its bill's approved line, or (no bill) an
  // approved "other payment" line chosen here.
  const [payLines, setPayLines] = useState([]);
  useEffect(() => {
    if (pdc || form.cheque_type !== 'payable') return;
    api.get('/finance/daily-payments/approved-lines', { params: { types: 'other' } })
      .then(r => setPayLines(Array.isArray(r.data) ? r.data : [])).catch(() => setPayLines([]));
  }, [pdc, form.cheque_type]);
  const [bankAccounts, setBankAccounts] = useState([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api.get('/finance/parties').then(r => setParties(Array.isArray(r.data) ? r.data : [])).catch(() => {});
    api.get('/finance/bank-accounts').then(r => setBankAccounts(Array.isArray(r.data) ? r.data : [])).catch(() => {});
  }, []);

  const set = (k, v) => setForm(p => ({ ...p, [k]: v }));

  // What the cheque settles: the party's open invoices (received) or bills
  // (issued). Clearing the cheque then settles that document.
  const [docs, setDocs] = useState([]);
  useEffect(() => {
    if (!form.party_id) { setDocs([]); return; }
    const isRecv = form.cheque_type === 'receivable';
    api.get(isRecv ? '/finance/invoices' : '/finance/bills', { params: isRecv ? { customer_id: form.party_id } : { supplier_id: form.party_id } })
      .then(r => {
        const rows = Array.isArray(r.data) ? r.data : (r.data?.rows || r.data?.invoices || r.data?.bills || []);
        setDocs(rows.filter(d => !['paid', 'cancelled', 'void', 'draft'].includes(String(d.status || '').toLowerCase())
          && (parseFloat(d.balance ?? (d.total_amount - (d.paid_amount || 0))) > 0)));
      })
      .catch(() => setDocs([]));
  }, [form.party_id, form.cheque_type]);
  const docKind = form.cheque_type === 'receivable' ? 'invoice' : 'bill';

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    // Calendar dates compared as strings: new Date('Y-M-D') is UTC midnight,
    // which in IST let today's date pass as "future" before 05:30.
    const dateChanged = !pdc || form.cheque_date !== String(pdc.cheque_date || '').slice(0, 10);
    if (!form.cheque_date || (dateChanged && form.cheque_date <= today())) {
      setError('Cheque date must be a future date for a post-dated cheque.');
      return;
    }
    if (!form.amount || parseFloat(form.amount) <= 0) {
      setError('Amount must be greater than zero.');
      return;
    }
    setSaving(true);
    try {
      const body = {
        ...form,
        party_id: form.party_id || null,
        bank_account_id: form.bank_account_id || null,
        amount: parseFloat(form.amount),
        reference_type: form.reference_id ? docKind : null,
        reference_id: form.reference_id || null,
        payment_request_line_id: form.cheque_type === 'payable' && !form.reference_id ? (form.payment_request_line_id || null) : null,
      };
      if (pdc) delete body.payment_request_line_id;
      if (pdc) {
        if (!dateChanged) delete body.cheque_date;
        await api.put(`/finance/pdc/${pdc.id}`, body);
      } else {
        await api.post('/finance/pdc', body);
      }
      onSaved();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to save PDC.');
    } finally {
      setSaving(false);
    }
  };

  const inp = { width: '100%', padding: '8px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13, boxSizing: 'border-box' };
  const row = { marginBottom: 14 };
  const lbl = { display: 'block', fontSize: 12, fontWeight: 600, color: '#374151', marginBottom: 4 };

  return (
    <Modal title={pdc ? `Edit Cheque #${pdc.cheque_number}` : 'Add Post-Dated Cheque'} onClose={onClose}>
      <form onSubmit={handleSubmit}>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0 16px' }}>
          <div style={row}>
            <label style={lbl}>Type *</label>
            <select style={inp} value={form.cheque_type} onChange={e => { set('cheque_type', e.target.value); set('party_id', ''); set('reference_id', ''); }}>
              <option value="receivable">Received (from customer)</option>
              <option value="payable">Issued (to supplier)</option>
            </select>
          </div>
          <div style={row}>
            <label style={lbl}>Party</label>
            <select style={inp} value={form.party_id} onChange={e => { set('party_id', e.target.value); set('reference_id', ''); }}>
              <option value="">— Select party —</option>
              {parties.filter(p => partyFits(p, form.cheque_type) || String(p.id) === String(form.party_id)).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>
          <div style={row}>
            <label style={lbl}>Cheque Number *</label>
            <input style={inp} required value={form.cheque_number} onChange={e => set('cheque_number', e.target.value)} placeholder="e.g. 001234" />
          </div>
          <div style={row}>
            <label style={lbl}>Bank Name</label>
            <input style={inp} value={form.bank_name} onChange={e => set('bank_name', e.target.value)} placeholder="e.g. HDFC Bank" />
          </div>
          <div style={row}>
            <label style={lbl}>Cheque Date * (must be future)</label>
            <input type="date" style={inp} required min={addDays(today(), 1)} value={form.cheque_date} onChange={e => set('cheque_date', e.target.value)} />
          </div>
          <div style={row}>
            <label style={lbl}>Amount (₹) *</label>
            <input type="number" style={inp} required min="0.01" step="0.01" value={form.amount} onChange={e => set('amount', e.target.value)} placeholder="0.00" />
          </div>
          <div style={{ ...row, gridColumn: '1 / -1' }}>
            <label style={lbl}>Against {docKind === 'invoice' ? 'Invoice' : 'Bill'} (optional)</label>
            <select style={inp} value={form.reference_id} disabled={!form.party_id}
              onChange={e => {
                const d = docs.find(x => String(x.id) === e.target.value);
                set('reference_id', e.target.value);
                if (d && !form.amount) set('amount', String(d.balance ?? d.total_amount));
              }}>
              <option value="">{form.party_id ? (docs.length ? `— On account (no ${docKind}) —` : `— No open ${docKind}s —`) : '— Choose the party first —'}</option>
              {docs.map(d => (
                <option key={d.id} value={d.id}>
                  {d.invoice_number || d.bill_number} — {fmt(d.balance ?? d.total_amount)} due
                </option>
              ))}
            </select>
          </div>
          {!pdc && form.cheque_type === 'payable' && (
            <div style={{ ...row, gridColumn: '1 / -1' }}>
              <label style={lbl}>{form.reference_id ? 'Approval' : 'Approved payment (Daily Payment Request) *'}</label>
              {form.reference_id ? (
                <div style={{ fontSize: 12, color: '#6b7280' }}>The bill must be approved for this amount on the Daily Payment Request.</div>
              ) : (
                <select style={inp} value={form.payment_request_line_id} onChange={e => {
                  const l = payLines.find(x => String(x.id) === e.target.value);
                  set('payment_request_line_id', e.target.value);
                  if (l && !form.amount) set('amount', String(l.remaining));
                }}>
                  <option value="">{payLines.length ? '— Choose the approved "other payment" line —' : '— No approved "other payment" line waiting —'}</option>
                  {payLines.map(l => (
                    <option key={l.id} value={l.id}>{l.payee_name}{l.reference ? ` · ${l.reference}` : ''} — {fmt(l.remaining)} left</option>
                  ))}
                </select>
              )}
            </div>
          )}
          <div style={{ ...row, gridColumn: '1 / -1' }}>
            <label style={lbl}>Bank Account (optional — needed when it clears)</label>
            <select style={inp} value={form.bank_account_id} onChange={e => set('bank_account_id', e.target.value)}>
              <option value="">— Link to bank account —</option>
              {bankAccounts.map(b => <option key={b.id} value={b.id}>{b.account_name}</option>)}
            </select>
          </div>
          <div style={{ ...row, gridColumn: '1 / -1' }}>
            <label style={lbl}>Notes</label>
            <textarea style={{ ...inp, resize: 'vertical', minHeight: 60 }} value={form.notes} onChange={e => set('notes', e.target.value)} placeholder="Optional notes..." />
          </div>
        </div>

        {error && <div style={{ background: '#fee2e2', color: '#dc2626', padding: '8px 12px', borderRadius: 6, fontSize: 12, marginBottom: 12 }}>{error}</div>}

        <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
          <button type="button" onClick={onClose} style={{ padding: '8px 18px', border: '1px solid #d1d5db', borderRadius: 6, background: '#fff', cursor: 'pointer', fontSize: 13 }}>Cancel</button>
          <button type="submit" disabled={saving} style={{ padding: '8px 18px', background: '#6B3FDB', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 13, fontWeight: 600 }}>
            {saving ? 'Saving…' : (pdc ? 'Save Changes' : 'Add PDC')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// ── Deposit modal ─────────────────────────────────────────────────────────────
function DepositModal({ pdc, onClose, onSaved }) {
  const [depositDate, setDepositDate] = useState(today);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const handleDeposit = async () => {
    setSaving(true);
    try {
      await api.post(`/finance/pdc/${pdc.id}/deposit`, { deposit_date: depositDate });
      onSaved();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to mark as deposited.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title="Mark as Deposited" onClose={onClose}>
      <p style={{ color: '#374151', fontSize: 13, marginBottom: 16 }}>
        Cheque <strong>#{pdc.cheque_number}</strong> — {fmt(pdc.amount)} — {pdc.party_name || '—'}
      </p>
      <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#374151', marginBottom: 6 }}>Deposit Date</label>
      <input type="date" value={depositDate} onChange={e => setDepositDate(e.target.value)}
        style={{ width: '100%', padding: '8px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13, boxSizing: 'border-box', marginBottom: 16 }} />
      {error && <div style={{ background: '#fee2e2', color: '#dc2626', padding: '8px 12px', borderRadius: 6, fontSize: 12, marginBottom: 12 }}>{error}</div>}
      <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
        <button onClick={onClose} style={{ padding: '8px 18px', border: '1px solid #d1d5db', borderRadius: 6, background: '#fff', cursor: 'pointer', fontSize: 13 }}>Cancel</button>
        <button onClick={handleDeposit} disabled={saving} style={{ padding: '8px 18px', background: '#16a34a', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 13, fontWeight: 600 }}>
          {saving ? 'Saving…' : 'Confirm Deposit'}
        </button>
      </div>
    </Modal>
  );
}

// ── Bounce modal ──────────────────────────────────────────────────────────────
function BounceModal({ pdc, onClose, onSaved }) {
  const [bounceReason, setBounceReason] = useState('');
  const [bounceCharges, setBounceCharges] = useState('');
  const [bankId, setBankId] = useState(pdc.bank_account_id ? String(pdc.bank_account_id) : '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const handleBounce = async () => {
    if (!bounceReason.trim()) { setError('Please enter a bounce reason.'); return; }
    setSaving(true);
    try {
      if ((parseFloat(bounceCharges) || 0) > 0 && !bankId) { setError('Choose the bank account that levied the charges.'); setSaving(false); return; }
      await api.post(`/finance/pdc/${pdc.id}/bounce`, { bounce_reason: bounceReason, bounce_charges: parseFloat(bounceCharges) || 0, bank_account_id: bankId || null });
      onSaved();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to mark as bounced.');
    } finally {
      setSaving(false);
    }
  };

  const inp = { width: '100%', padding: '8px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13, boxSizing: 'border-box', marginBottom: 12 };

  return (
    <Modal title="Mark as Bounced" onClose={onClose}>
      <p style={{ color: '#374151', fontSize: 13, marginBottom: 16 }}>
        Cheque <strong>#{pdc.cheque_number}</strong> — {fmt(pdc.amount)} — {pdc.party_name || '—'}
      </p>
      <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#374151', marginBottom: 4 }}>Bounce Reason *</label>
      <select value={bounceReason} onChange={e => setBounceReason(e.target.value)} style={inp}>
        <option value="">— Select reason —</option>
        <option value="Insufficient funds">Insufficient funds</option>
        <option value="Signature mismatch">Signature mismatch</option>
        <option value="Account closed">Account closed</option>
        <option value="Stop payment">Stop payment</option>
        <option value="Post-dated">Post-dated</option>
        <option value="Stale cheque">Stale cheque</option>
        <option value="Other">Other</option>
      </select>
      <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#374151', marginBottom: 4 }}>Bounce Charges (₹)</label>
      <input type="number" min="0" step="0.01" value={bounceCharges} onChange={e => setBounceCharges(e.target.value)} style={inp} placeholder="0.00" />
      {(parseFloat(bounceCharges) || 0) > 0 && (<>
        <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#374151', marginBottom: 4 }}>Charged By (Bank Account) — posted to Bank Charges</label>
        <BankSelect value={bankId} onChange={setBankId} />
      </>)}
      {error && <div style={{ background: '#fee2e2', color: '#dc2626', padding: '8px 12px', borderRadius: 6, fontSize: 12, marginBottom: 12 }}>{error}</div>}
      <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
        <button onClick={onClose} style={{ padding: '8px 18px', border: '1px solid #d1d5db', borderRadius: 6, background: '#fff', cursor: 'pointer', fontSize: 13 }}>Cancel</button>
        <button onClick={handleBounce} disabled={saving} style={{ padding: '8px 18px', background: '#dc2626', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 13, fontWeight: 600 }}>
          {saving ? 'Saving…' : 'Mark Bounced'}
        </button>
      </div>
    </Modal>
  );
}

// ── Mark Cleared modal ────────────────────────────────────────────────────────
function BankSelect({ value, onChange }) {
  const [accounts, setAccounts] = useState([]);
  useEffect(() => {
    api.get('/finance/bank-accounts', { params: { is_active: true } })
      .then(r => setAccounts(Array.isArray(r.data) ? r.data : [])).catch(() => setAccounts([]));
  }, []);
  return (
    <select value={value} onChange={e => onChange(e.target.value)}
      style={{ width: '100%', padding: '8px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13, boxSizing: 'border-box', marginBottom: 16 }}>
      <option value="">— Choose bank account —</option>
      {accounts.map(b => <option key={b.id} value={b.id}>{b.account_name}{b.account_number_last4 ? ` ••${b.account_number_last4}` : ''}</option>)}
    </select>
  );
}

function ClearModal({ pdc, onClose, onSaved }) {
  const [clearedDate, setClearedDate] = useState(today);
  const [bankId, setBankId] = useState(pdc.bank_account_id ? String(pdc.bank_account_id) : '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  // Clearing accounts for the money: a received cheque becomes a customer
  // receipt (Dr bank / Cr receivables, settling the linked invoice); an issued
  // one is posted Dr payables / Cr bank (settling the linked bill).
  const handleClear = async () => {
    if (!bankId) { setError('Choose the bank account the cheque cleared through.'); return; }
    setSaving(true);
    try {
      await api.post(`/finance/pdc/${pdc.id}/clear`, { cleared_date: clearedDate, bank_account_id: bankId });
      onSaved();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to mark as cleared.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title="Mark as Cleared" onClose={onClose}>
      <p style={{ color: '#374151', fontSize: 13, marginBottom: 16 }}>
        Cheque <strong>#{pdc.cheque_number}</strong> — {fmt(pdc.amount)} — {pdc.party_name || '—'}
      </p>
      <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#374151', marginBottom: 6 }}>Cleared Date</label>
      <input type="date" value={clearedDate} max={today()} onChange={e => setClearedDate(e.target.value)}
        style={{ width: '100%', padding: '8px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13, boxSizing: 'border-box', marginBottom: 16 }} />
      <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#374151', marginBottom: 6 }}>Cleared Through (Bank Account) *</label>
      <BankSelect value={bankId} onChange={setBankId} />
      <p style={{ fontSize: 12, color: '#6b7280', margin: '-8px 0 14px' }}>
        {pdc.cheque_type === 'receivable'
          ? 'Records a customer receipt and posts it to the ledger' + (pdc.reference_id ? ' against the linked invoice.' : ' on account (no invoice linked).')
          : 'Posts the payment to the ledger' + (pdc.reference_id ? ' and settles the linked bill.' : ' against payables.')}
      </p>
      {error && <div style={{ background: '#fee2e2', color: '#dc2626', padding: '8px 12px', borderRadius: 6, fontSize: 12, marginBottom: 12 }}>{error}</div>}
      <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
        <button onClick={onClose} style={{ padding: '8px 18px', border: '1px solid #d1d5db', borderRadius: 6, background: '#fff', cursor: 'pointer', fontSize: 13 }}>Cancel</button>
        <button onClick={handleClear} disabled={saving} style={{ padding: '8px 18px', background: '#16a34a', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 13, fontWeight: 600 }}>
          {saving ? 'Saving…' : 'Mark Cleared'}
        </button>
      </div>
    </Modal>
  );
}

// ── Cancel PDC modal ──────────────────────────────────────────────────────────
function CancelModal({ pdc, onClose, onSaved }) {
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const handleCancel = async () => {
    setSaving(true);
    try {
      await api.post(`/finance/pdc/${pdc.id}/cancel`, { reason });
      onSaved();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to cancel PDC.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title="Cancel PDC" onClose={onClose}>
      <p style={{ color: '#374151', fontSize: 13, marginBottom: 16 }}>
        Cancel cheque <strong>#{pdc.cheque_number}</strong> — {fmt(pdc.amount)}?
      </p>
      <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#374151', marginBottom: 4 }}>Reason (optional)</label>
      <input value={reason} onChange={e => setReason(e.target.value)}
        style={{ width: '100%', padding: '8px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13, boxSizing: 'border-box', marginBottom: 16 }}
        placeholder="e.g. Duplicate entry, party request…" />
      {error && <div style={{ background: '#fee2e2', color: '#dc2626', padding: '8px 12px', borderRadius: 6, fontSize: 12, marginBottom: 12 }}>{error}</div>}
      <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
        <button onClick={onClose} style={{ padding: '8px 18px', border: '1px solid #d1d5db', borderRadius: 6, background: '#fff', cursor: 'pointer', fontSize: 13 }}>Back</button>
        <button onClick={handleCancel} disabled={saving} style={{ padding: '8px 18px', background: '#6b7280', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 13, fontWeight: 600 }}>
          {saving ? 'Cancelling…' : 'Cancel PDC'}
        </button>
      </div>
    </Modal>
  );
}

// ── Re-present modal ──────────────────────────────────────────────────────────
function RepresentModal({ pdc, onClose, onSaved }) {
  const tomorrow = addDays(today(), 1);
  const [form, setForm] = useState({
    cheque_type: pdc.cheque_type,
    cheque_number: '',
    cheque_date: tomorrow,
    amount: pdc.amount,
    party_id: pdc.party_id || '',
    bank_name: pdc.bank_name || '',
    bank_account_id: pdc.bank_account_id || '',
    notes: `Re-presented (was #${pdc.cheque_number})`,
    // An issued cheque keeps what it pays: the bounce gave its approval back,
    // and the new cheque uses it again (Daily Payment Request).
    ...(pdc.cheque_type === 'payable' ? {
      reference_type: pdc.reference_type || null, reference_id: pdc.reference_id || null,
      payment_request_line_id: pdc.payment_request_line_id || null,
    } : {}),
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const set = (k, v) => setForm(p => ({ ...p, [k]: v }));

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!form.cheque_date || form.cheque_date <= today()) {
      setError('New cheque date must be a future date.');
      return;
    }
    setSaving(true);
    try {
      await api.post('/finance/pdc', {
        ...form,
        party_id: form.party_id || null,
        bank_account_id: form.bank_account_id || null,
        amount: parseFloat(form.amount),
      });
      onSaved();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to create re-presented PDC.');
    } finally {
      setSaving(false);
    }
  };

  const inp = { width: '100%', padding: '8px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13, boxSizing: 'border-box' };

  return (
    <Modal title="Re-present Bounced Cheque" onClose={onClose}>
      <p style={{ color: '#6b7280', fontSize: 12, marginBottom: 16 }}>
        Creates a new PDC record. Original cheque <strong>#{pdc.cheque_number}</strong> ({fmt(pdc.amount)}) remains as bounced.
      </p>
      <form onSubmit={handleSubmit}>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0 16px' }}>
          <div style={{ marginBottom: 14 }}>
            <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#374151', marginBottom: 4 }}>New Cheque Number *</label>
            <input style={inp} required value={form.cheque_number} onChange={e => set('cheque_number', e.target.value)} placeholder="e.g. 001235" />
          </div>
          <div style={{ marginBottom: 14 }}>
            <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#374151', marginBottom: 4 }}>New Cheque Date * (must be future)</label>
            <input type="date" style={inp} required value={form.cheque_date} onChange={e => set('cheque_date', e.target.value)} />
          </div>
          <div style={{ marginBottom: 14 }}>
            <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#374151', marginBottom: 4 }}>Amount (₹) *</label>
            <input type="number" style={inp} required min="0.01" step="0.01" value={form.amount} onChange={e => set('amount', e.target.value)} />
          </div>
          <div style={{ marginBottom: 14 }}>
            <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#374151', marginBottom: 4 }}>Bank Name</label>
            <input style={inp} value={form.bank_name} onChange={e => set('bank_name', e.target.value)} />
          </div>
        </div>
        {error && <div style={{ background: '#fee2e2', color: '#dc2626', padding: '8px 12px', borderRadius: 6, fontSize: 12, marginBottom: 12 }}>{error}</div>}
        <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
          <button type="button" onClick={onClose} style={{ padding: '8px 18px', border: '1px solid #d1d5db', borderRadius: 6, background: '#fff', cursor: 'pointer', fontSize: 13 }}>Cancel</button>
          <button type="submit" disabled={saving} style={{ padding: '8px 18px', background: '#0369a1', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 13, fontWeight: 600 }}>
            {saving ? 'Saving…' : 'Re-present'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// ── Outstanding tab ───────────────────────────────────────────────────────────
function OutstandingTab() {
  const { availableFYs } = useFY();
  const [summary, setSummary] = useState(null);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [type, setType] = useState('');
  const [statusFilter, setStatusFilter] = useState('outstanding');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [partySearch, setPartySearch] = useState('');
  const [showAdd, setShowAdd] = useState(false);
  const [depositPdc, setDepositPdc] = useState(null);
  const [bouncePdc, setBouncePdc] = useState(null);
  const [clearPdc, setClearPdc] = useState(null);
  const [cancelPdc, setCancelPdc] = useState(null);
  const [representPdc, setRepresentPdc] = useState(null);
  const [editPdc, setEditPdc] = useState(null);
  const abortRef = useRef(null);

  // The controller's signal never reached the requests, so abort() did nothing
  // and a superseded filter change both raced for the table and cleared
  // `loading` early (empty table while the current request was still running).
  const load = useCallback(() => {
    abortRef.current?.abort();
    const myCtrl = new AbortController();
    abortRef.current = myCtrl;
    const { signal } = myCtrl;
    const isStale = () => signal.aborted || abortRef.current !== myCtrl;
    setLoading(true);

    const statusMap = { outstanding: 'pending', deposited: 'deposited', bounced: 'bounced', all: '' };
    const params = new URLSearchParams();
    if (type) params.set('cheque_type', type);
    const mapped = statusMap[statusFilter] ?? statusFilter;
    if (mapped) params.set('status', mapped);
    // when mapped='' (all), omit status param to return all records
    if (fromDate) params.set('from_date', fromDate);
    if (toDate) params.set('to_date', toDate);

    Promise.all([
      api.get('/finance/pdc/summary', { signal }),
      api.get(`/finance/pdc?${params}`, { signal }),
    ])
      .then(([s, r]) => {
        if (isStale()) return;
        setSummary(s.data);
        setRows(Array.isArray(r.data) ? r.data : []);
      })
      .catch(() => { if (!isStale()) { setRows([]); setSummary(null); } })
      .finally(() => { if (!isStale()) setLoading(false); });
  }, [type, statusFilter, fromDate, toDate]);

  useEffect(() => { load(); }, [load]);

  const filtered = rows.filter(r => {
    if (!partySearch) return true;
    const q = partySearch.toLowerCase();
    return (r.party_name || '').toLowerCase().includes(q) || String(r.cheque_number || '').toLowerCase().includes(q);
  });

  const handleExport = () => {
    const header = 'Type,Party,Cheque #,Bank,Cheque Date,Amount,Status,Days\n';
    const body = filtered.map(r =>
      [r.cheque_type, r.party_name || '', r.cheque_number, r.bank_name || r.account_name || '',
       fmtDate(r.cheque_date), r.amount, r.status, r.days_until_due ?? ''].join(',')
    ).join('\n');
    const blob = new Blob([header + body], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `pdc-outstanding-${today()}.csv`;
    a.click();
  };

  const onSaved = () => { setShowAdd(false); setEditPdc(null); setDepositPdc(null); setBouncePdc(null); setClearPdc(null); setCancelPdc(null); setRepresentPdc(null); load(); };

  const sel = { padding: '7px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13, background: '#fff', cursor: 'pointer' };
  const inp = { padding: '7px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13, background: '#fff' };

  return (
    <div>
      {/* KPI Summary */}
      {summary && (
        <div style={{ display: 'flex', gap: 14, marginBottom: 22, flexWrap: 'wrap' }}>
          <KPICard label="Cheques to Receive" value={fmt(summary.receivable_total)} subtext={`${summary.receivable_count} cheque${summary.receivable_count !== 1 ? 's' : ''}`} color="green" />
          <KPICard label="Cheques to Issue" value={fmt(summary.payable_total)} subtext={`${summary.payable_count} cheque${summary.payable_count !== 1 ? 's' : ''}`} color="blue" />
          <KPICard label="Due This Week" value={fmt(summary.due_week)} subtext="Deposit by end of week" color="amber" />
          <KPICard label="Bounced (unresolved)" value={fmt(summary.bounced_amount)} subtext={`${summary.bounced_count} cheque${summary.bounced_count !== 1 ? 's' : ''}`} color="red" alert={summary.bounced_count > 0} />
        </div>
      )}

      {/* Filters */}
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginBottom: 16 }}>
        <select style={sel} value={type} onChange={e => setType(e.target.value)}>
          <option value="">All Types</option>
          <option value="receivable">Received</option>
          <option value="payable">Issued</option>
        </select>
        <select style={sel} value={statusFilter} onChange={e => setStatusFilter(e.target.value)}>
          <option value="outstanding">Outstanding (Pending)</option>
          <option value="deposited">Deposited</option>
          <option value="bounced">Bounced</option>
          <option value="all">All</option>
        </select>
        <select style={sel}
          value={availableFYs.find(f => f.startStr === fromDate && f.endStr === toDate)?.fy || ''}
          onChange={e => {
            const f = availableFYs.find(x => x.fy === e.target.value);
            if (f) { setFromDate(f.startStr); setToDate(f.endStr); }
            else   { setFromDate(''); setToDate(''); }
          }}
          title="Filter by cheque-date Financial Year">
          <option value="">All FY</option>
          {availableFYs.map(f => <option key={f.fy} value={f.fy}>{f.label}</option>)}
        </select>
        <input style={inp} type="date" value={fromDate} onChange={e => setFromDate(e.target.value)} title="From date" />
        <input style={inp} type="date" value={toDate} onChange={e => setToDate(e.target.value)} title="To date" />
        <input style={{ ...inp, minWidth: 180 }} placeholder="Search party or cheque #…" value={partySearch} onChange={e => setPartySearch(e.target.value)} />
        <div style={{ flex: 1 }} />
        <button onClick={handleExport} style={{ padding: '7px 14px', border: '1px solid #d1d5db', borderRadius: 6, background: '#fff', cursor: 'pointer', fontSize: 13 }}>Export CSV</button>
        <button onClick={() => setShowAdd(true)} style={{ padding: '7px 16px', background: '#6B3FDB', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 13, fontWeight: 600 }}>+ Add PDC</button>
      </div>

      {/* Table */}
      {loading && <div style={{ textAlign: 'center', padding: 60, color: '#9ca3af' }}>Loading…</div>}

      {!loading && filtered.length === 0 && (
        <div style={{ background: '#fff', borderRadius: 12, padding: 60, textAlign: 'center', color: '#9ca3af', boxShadow: '0 1px 4px rgba(0,0,0,.08)', fontSize: 14 }}>
          No post-dated cheques match these filters.
        </div>
      )}

      {!loading && filtered.length > 0 && (
        <div style={{ background: '#fff', borderRadius: 12, boxShadow: '0 1px 4px rgba(0,0,0,.08)', overflow: 'hidden' }}>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr style={{ background: '#f9fafb' }}>
                  {['Type', 'Party', 'Cheque #', 'Bank', 'Cheque Date', 'Amount', 'Status', 'Days', 'Actions'].map(h => (
                    <th key={h} style={{ padding: '10px 14px', textAlign: 'left', fontWeight: 600, color: '#374151', borderBottom: '1px solid #e5e7eb', whiteSpace: 'nowrap' }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {filtered.map((row) => (
                  <tr key={row.id} style={{ borderBottom: '1px solid #f3f4f6' }}>
                    <td style={{ padding: '10px 14px' }}>{typeBadge(row.cheque_type)}</td>
                    <td style={{ padding: '10px 14px', fontWeight: 500 }}>{row.party_name || '—'}</td>
                    <td style={{ padding: '10px 14px', fontFamily: 'monospace', fontSize: 12 }}>{row.cheque_number || '—'}</td>
                    <td style={{ padding: '10px 14px', color: '#6b7280' }}>{row.bank_name || row.account_name || '—'}</td>
                    <td style={{ padding: '10px 14px', whiteSpace: 'nowrap' }}>{fmtDate(row.cheque_date)}</td>
                    <td style={{ padding: '10px 14px', fontWeight: 600, whiteSpace: 'nowrap' }}>{fmt(row.amount)}</td>
                    <td style={{ padding: '10px 14px' }}>{statusBadge(row.status)}</td>
                    <td style={{ padding: '10px 14px' }}>{daysBadge(row.days_until_due)}</td>
                    <td style={{ padding: '10px 14px' }}>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        {row.status === 'pending' && (<>
                          <button onClick={() => setEditPdc(row)}
                            style={{ padding: '3px 10px', background: '#f5f3ff', color: '#6B3FDB', border: '1px solid #ddd6fe', borderRadius: 4, cursor: 'pointer', fontSize: 11, fontWeight: 600 }}>
                            Edit
                          </button>
                          <button onClick={() => setDepositPdc(row)}
                            style={{ padding: '3px 10px', background: '#dcfce7', color: '#16a34a', border: '1px solid #86efac', borderRadius: 4, cursor: 'pointer', fontSize: 11, fontWeight: 600 }}>
                            Deposit
                          </button>
                          <button onClick={() => setCancelPdc(row)}
                            style={{ padding: '3px 10px', background: '#f3f4f6', color: '#6b7280', border: '1px solid #d1d5db', borderRadius: 4, cursor: 'pointer', fontSize: 11, fontWeight: 600 }}>
                            Cancel
                          </button>
                        </>)}
                        {row.status === 'deposited' && (<>
                          <button onClick={() => setClearPdc(row)}
                            style={{ padding: '3px 10px', background: '#dcfce7', color: '#16a34a', border: '1px solid #86efac', borderRadius: 4, cursor: 'pointer', fontSize: 11, fontWeight: 600 }}>
                            Cleared
                          </button>
                          <button onClick={() => setBouncePdc(row)}
                            style={{ padding: '3px 10px', background: '#fee2e2', color: '#dc2626', border: '1px solid #fca5a5', borderRadius: 4, cursor: 'pointer', fontSize: 11, fontWeight: 600 }}>
                            Bounce
                          </button>
                        </>)}
                        {row.status === 'bounced' && (
                          <button onClick={() => setRepresentPdc(row)}
                            style={{ padding: '3px 10px', background: '#e0f2fe', color: '#0369a1', border: '1px solid #93c5fd', borderRadius: 4, cursor: 'pointer', fontSize: 11, fontWeight: 600 }}>
                            Re-present
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div style={{ padding: '10px 16px', borderTop: '1px solid #f3f4f6', fontSize: 12, color: '#6b7280' }}>
            {filtered.length} record{filtered.length !== 1 ? 's' : ''} · Total: {fmt(filtered.reduce((s, r) => s + parseFloat(r.amount || 0), 0))}
          </div>
        </div>
      )}

      {showAdd && <AddPDCModal onClose={() => setShowAdd(false)} onSaved={onSaved} />}
      {editPdc && <AddPDCModal pdc={editPdc} onClose={() => setEditPdc(null)} onSaved={onSaved} />}
      {depositPdc && <DepositModal pdc={depositPdc} onClose={() => setDepositPdc(null)} onSaved={onSaved} />}
      {bouncePdc && <BounceModal pdc={bouncePdc} onClose={() => setBouncePdc(null)} onSaved={onSaved} />}
      {clearPdc && <ClearModal pdc={clearPdc} onClose={() => setClearPdc(null)} onSaved={onSaved} />}
      {cancelPdc && <CancelModal pdc={cancelPdc} onClose={() => setCancelPdc(null)} onSaved={onSaved} />}
      {representPdc && <RepresentModal pdc={representPdc} onClose={() => setRepresentPdc(null)} onSaved={onSaved} />}
    </div>
  );
}

// ── History / Report tab ──────────────────────────────────────────────────────
function HistoryTab() {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [type, setType] = useState('');
  const [status, setStatus] = useState('');
  const [fromDate, setFromDate] = useState(() => addDays(today(), -91));
  const [toDate, setToDate] = useState(today);
  const abortRef = useRef(null);

  // Same as the list above: signal threaded through so abort() actually
  // cancels, and no state write from a call that has already been superseded.
  const load = useCallback(() => {
    abortRef.current?.abort();
    const myCtrl = new AbortController();
    abortRef.current = myCtrl;
    const { signal } = myCtrl;
    const isStale = () => signal.aborted || abortRef.current !== myCtrl;
    setLoading(true);
    const params = new URLSearchParams();
    if (type) params.set('cheque_type', type);
    if (status) params.set('status', status);
    if (fromDate) params.set('from_date', fromDate);
    if (toDate) params.set('to_date', toDate);

    api.get(`/finance/pdc/history?${params}`, { signal })
      .then(r => { if (!isStale()) setRows(Array.isArray(r.data?.cheques) ? r.data.cheques : []); })
      .catch(() => { if (!isStale()) setRows([]); })
      .finally(() => { if (!isStale()) setLoading(false); });
  }, [type, status, fromDate, toDate]);

  useEffect(() => { load(); }, [load]);

  const cleared   = rows.filter(r => r.status === 'cleared');
  const bounced   = rows.filter(r => r.status === 'bounced');
  const totalCleared  = cleared.reduce((s, r) => s + parseFloat(r.amount || 0), 0);
  const totalBounced  = bounced.reduce((s, r) => s + parseFloat(r.amount || 0), 0);
  const bounceRate    = rows.length > 0 ? ((bounced.length / rows.length) * 100).toFixed(1) : '0.0';

  const handleExport = () => {
    const header = 'Type,Party,Cheque #,Bank,Cheque Date,Amount,Status,Cleared Date,Bounce Reason\n';
    const body = rows.map(r =>
      [r.cheque_type, r.party_name || '', r.cheque_number, r.bank_name || r.account_name || '',
       fmtDate(r.cheque_date), r.amount, r.status, fmtDate(r.cleared_date), r.bounce_reason || ''].join(',')
    ).join('\n');
    const blob = new Blob([header + body], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `pdc-history-${today()}.csv`;
    a.click();
  };

  const sel = { padding: '7px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13, background: '#fff', cursor: 'pointer' };
  const inp = { padding: '7px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13, background: '#fff' };

  return (
    <div>
      {/* Summary pills */}
      <div style={{ display: 'flex', gap: 14, marginBottom: 22, flexWrap: 'wrap' }}>
        <KPICard label="Total Cleared" value={fmt(totalCleared)} subtext={`${cleared.length} cheques`} color="green" />
        <KPICard label="Total Bounced" value={fmt(totalBounced)} subtext={`${bounced.length} cheques`} color="red" alert={bounced.length > 0} />
        <KPICard label="Bounce Rate" value={`${bounceRate}%`} subtext="of all history records" color={parseFloat(bounceRate) > 5 ? 'red' : 'amber'} />
      </div>

      {/* Filters */}
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginBottom: 16 }}>
        <select style={sel} value={type} onChange={e => setType(e.target.value)}>
          <option value="">All Types</option>
          <option value="receivable">Received</option>
          <option value="payable">Issued</option>
        </select>
        <select style={sel} value={status} onChange={e => setStatus(e.target.value)}>
          <option value="">All Statuses</option>
          <option value="cleared">Cleared</option>
          <option value="bounced">Bounced</option>
          <option value="cancelled">Cancelled</option>
          <option value="deposited">Deposited</option>
        </select>
        <input style={inp} type="date" value={fromDate} onChange={e => setFromDate(e.target.value)} />
        <input style={inp} type="date" value={toDate} onChange={e => setToDate(e.target.value)} />
        <div style={{ flex: 1 }} />
        <button onClick={handleExport} style={{ padding: '7px 14px', border: '1px solid #d1d5db', borderRadius: 6, background: '#fff', cursor: 'pointer', fontSize: 13 }}>Export CSV</button>
      </div>

      {loading && <div style={{ textAlign: 'center', padding: 60, color: '#9ca3af' }}>Loading…</div>}

      {!loading && rows.length === 0 && (
        <div style={{ background: '#fff', borderRadius: 12, padding: 60, textAlign: 'center', color: '#9ca3af', boxShadow: '0 1px 4px rgba(0,0,0,.08)', fontSize: 14 }}>
          No PDC history records found for the selected filters.
        </div>
      )}

      {!loading && rows.length > 0 && (
        <div style={{ background: '#fff', borderRadius: 12, boxShadow: '0 1px 4px rgba(0,0,0,.08)', overflow: 'hidden' }}>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr style={{ background: '#f9fafb' }}>
                  {['Type', 'Party', 'Cheque #', 'Bank', 'Cheque Date', 'Amount', 'Status', 'Cleared Date', 'Bounce Reason', 'Charges'].map(h => (
                    <th key={h} style={{ padding: '10px 14px', textAlign: 'left', fontWeight: 600, color: '#374151', borderBottom: '1px solid #e5e7eb', whiteSpace: 'nowrap' }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id} style={{ borderBottom: '1px solid #f3f4f6' }}>
                    <td style={{ padding: '10px 14px' }}>{typeBadge(row.cheque_type)}</td>
                    <td style={{ padding: '10px 14px', fontWeight: 500 }}>{row.party_name || '—'}</td>
                    <td style={{ padding: '10px 14px', fontFamily: 'monospace', fontSize: 12 }}>{row.cheque_number || '—'}</td>
                    <td style={{ padding: '10px 14px', color: '#6b7280' }}>{row.bank_name || row.account_name || '—'}</td>
                    <td style={{ padding: '10px 14px', whiteSpace: 'nowrap' }}>{fmtDate(row.cheque_date)}</td>
                    <td style={{ padding: '10px 14px', fontWeight: 600, whiteSpace: 'nowrap' }}>{fmt(row.amount)}</td>
                    <td style={{ padding: '10px 14px' }}>{statusBadge(row.status)}</td>
                    <td style={{ padding: '10px 14px', whiteSpace: 'nowrap', color: '#6b7280' }}>{fmtDate(row.cleared_date)}</td>
                    <td style={{ padding: '10px 14px', color: '#dc2626', fontSize: 12 }}>{row.bounce_reason || '—'}</td>
                    <td style={{ padding: '10px 14px', whiteSpace: 'nowrap' }}>{row.bounce_charges > 0 ? fmt(row.bounce_charges) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div style={{ padding: '10px 16px', borderTop: '1px solid #f3f4f6', fontSize: 12, color: '#6b7280' }}>
            {rows.length} record{rows.length !== 1 ? 's' : ''}
          </div>
        </div>
      )}
    </div>
  );
}

// ── Main page ─────────────────────────────────────────────────────────────────
export default function PDCManagement({ embedded = false }) {
  const [tab, setTab] = useState(() => {
    const p = new URLSearchParams(window.location.search);
    return p.get('tab') === 'history' ? 'history' : 'outstanding';
  });

  const tabStyle = (t) => ({
    padding: '9px 20px',
    border: 'none',
    borderBottom: tab === t ? '2px solid #6B3FDB' : '2px solid transparent',
    background: 'none',
    cursor: 'pointer',
    fontSize: 14,
    fontWeight: tab === t ? 700 : 500,
    color: tab === t ? '#6B3FDB' : '#6b7280',
    transition: 'all .15s',
  });

  return (
    <PageShell embedded={embedded} dock={
      <PageHero
        icon={IndianRupee}
        eyebrow="Finance"
        title="PDC Management"
        subtitle="Post-Dated Cheques — Outstanding & History"
      />
    }>

      {/* Tabs */}
      <div style={{ borderBottom: '1px solid #e5e7eb', marginBottom: 24, display: 'flex', gap: 4 }}>
        <button style={tabStyle('outstanding')} onClick={() => setTab('outstanding')}>Outstanding PDCs</button>
        <button style={tabStyle('history')} onClick={() => setTab('history')}>PDC History / Report</button>
      </div>

      {tab === 'outstanding' && <OutstandingTab />}
      {tab === 'history' && <HistoryTab />}
    </PageShell>
  );
}
