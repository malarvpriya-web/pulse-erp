// frontend/src/features/finance/pages/AccountingEngine.jsx
import React, { useState, useEffect, useCallback, Suspense } from 'react';
import { useNavigate } from 'react-router-dom';
import { Contact } from 'lucide-react';
import api from '@/services/api/client';
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend,
  LineChart, Line, ResponsiveContainer,
} from 'recharts';
import { useToast } from '@/context/ToastContext';
import { useFY } from '@/context/FYContext';
import FYSelector from '@/components/core/FYSelector';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import { PageHero, PageShell } from '@/components/pulse-ui';
import VoucherImport from '../components/VoucherImport';

// ─── Currency formatter ────────────────────────────────────────────────────────
function formatINR(val) {
  const n = parseFloat(val) || 0;
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (abs >= 10000000) return `${sign}₹${(abs / 10000000).toFixed(2)} Cr`;
  if (abs >= 100000) return `${sign}₹${(abs / 100000).toFixed(2)} L`;
  return `${sign}₹${abs.toLocaleString('en-IN')}`;
}

// Local calendar date. toISOString() is UTC, so between 00:00 and 05:30 IST
// it gave yesterday as "today" (1 Dec 26).
const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
/** DD Mon YY (the app's date standard) from a 'YYYY-MM-DD…' value. */
function fmtDate(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v || ''));
  return m ? `${m[3]} ${MON[+m[2] - 1]} ${m[1].slice(2)}` : (v || '—');
}

function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ─── Status badge ──────────────────────────────────────────────────────────────
// `reversed` is no longer a STATUS. A reversed entry stays `'posted'` so it
// remains in the ledger and nets against its reversing leg (finance audit F06).
// The API returns a derived `is_reversed` instead; passing it here wins over
// the status label. The status map keeps its `'reversed'` key because other
// record types on this page still carry that literal.
function StatusBadge({ status, reversed = false }) {
  if (reversed) {
    return <span style={{ background: '#fee2e2', color: '#dc2626', padding: '3px 9px', borderRadius: 6, fontSize: 11, fontWeight: 600 }}>Reversed</span>;
  }
  const colors = {
    draft: { bg: '#f3f4f6', color: '#6b7280', label: 'Draft' },
    posted: { bg: '#dcfce7', color: '#16a34a', label: 'Posted' },
    reversed: { bg: '#fee2e2', color: '#dc2626', label: 'Reversed' },
    open: { bg: '#ede9fe', color: '#6B3FDB', label: 'Open' },
    closed: { bg: '#f3f4f6', color: '#6b7280', label: 'Closed' },
    locked: { bg: '#ede9fe', color: '#6d28d9', label: 'Locked' },
  };
  const c = colors[status] || { bg: '#f3f4f6', color: '#6b7280', label: status };
  return (
    <span style={{ background: c.bg, color: c.color, padding: '2px 10px', borderRadius: 20, fontSize: 12, fontWeight: 600 }}>
      {c.label}
    </span>
  );
}

// ─── Tab bar ───────────────────────────────────────────────────────────────────
// Index-keyed: the tab bodies below test `activeTab === n`. Slots 1, 2, 3 and 5
// (Trial Balance, P&L, Balance Sheet, Ratios) were copies of Financial Reports
// and were removed 2026-11-27; they stay as null so the other indexes hold.
// Slot 12 (Funds Flow) moved to Financial Reports on 2026-12-01.
// The API defaults to 50 rows; a whole financial year silently showed only the
// latest 50 vouchers. Ask for more and say so when the cap is reached.
const JE_PAGE_LIMIT = 1000;

const TABS = ['Journal Entries', null, null, null, 'General Ledger', null, 'Contra', 'Day Book', 'Cash/Bank Book', 'Interest', 'Advanced Vouchers', 'Cheque Print', null];


// ─── Main Component ────────────────────────────────────────────────────────────
export default function AccountingEngine({ embedded = false }) {
  const toast = useToast();
  const navigate = useNavigate();
  const { fyParams, isCurrentFY } = useFY();
  const [activeTab, setActiveTab] = useState(0);
  const today = localToday();
  const currentYear = new Date().getMonth() >= 3 ? new Date().getFullYear() : new Date().getFullYear() - 1;
  const fyStart = `${currentYear}-04-01`;

  // Shared
  const [accounts, setAccounts] = useState([]);
  const [showImport, setShowImport] = useState(false);

  // Tab 0 — Journal Entries
  const [journalEntries, setJournalEntries] = useState([]);
  const [jeLoading, setJeLoading] = useState(false);
  const [jeFilterFrom, setJeFilterFrom] = useState(fyStart);
  const [jeFilterTo, setJeFilterTo] = useState(today);
  const [jeFilterStatus, setJeFilterStatus] = useState('');
  const [jeSearch, setJeSearch] = useState('');
  const [showJEForm, setShowJEForm] = useState(false);
  const [editingEntry, setEditingEntry] = useState(null); // a draft being edited
  const [selectedEntry, setSelectedEntry] = useState(null);
  const [showDrawer, setShowDrawer] = useState(false);

  // Tab 4 — General Ledger
  const [glAccountId, setGlAccountId] = useState('');
  const [glData, setGlData] = useState(null);
  const [glLoading, setGlLoading] = useState(false);
  const [glDateFrom, setGlDateFrom] = useState(fyStart);
  const [glDateTo, setGlDateTo] = useState(today);
  const [glSearch, setGlSearch] = useState('');
  const [pendingReverseEntry, setPendingReverseEntry] = useState(null);

  // Tab 6 — Contra Voucher
  const [cashBankAccounts, setCashBankAccounts] = useState([]);
  const [contra, setContra] = useState({ entry_date: today, from_account_id: '', to_account_id: '', amount: '', reference_number: '', narration: '' });
  const [contraSaving, setContraSaving] = useState(false);

  // Tab 7 — Day Book
  const [dbFrom, setDbFrom] = useState(today);
  const [dbTo, setDbTo] = useState(today);
  const [dbType, setDbType] = useState('');
  const [dayBook, setDayBook] = useState(null);
  const [dbLoading, setDbLoading] = useState(false);
  const [dbExpanded, setDbExpanded] = useState({});

  // Tab 8 — Cash/Bank Book
  const [cbBook, setCbBook] = useState('both');
  const [cbFrom, setCbFrom] = useState(fyStart);
  const [cbTo, setCbTo] = useState(today);
  const [cashBankBook, setCashBankBook] = useState(null);
  const [cbLoading, setCbLoading] = useState(false);

  // Tab 9 — Interest Calculation
  const [intKind, setIntKind] = useState('receivable'); // receivable | payable
  const [intRate, setIntRate] = useState('18');
  const [intGrace, setIntGrace] = useState('0');
  const [intAsOf, setIntAsOf] = useState(today);
  const [intData, setIntData] = useState(null);
  const [intLoading, setIntLoading] = useState(false);

  // Tab 10 — Advanced Vouchers (Memorandum / Optional / Recurring)
  const [specialType, setSpecialType] = useState('memorandum');
  const [specialVouchers, setSpecialVouchers] = useState([]);
  const [recurring, setRecurring] = useState([]);
  const [recForm, setRecForm] = useState({ name: '', frequency: 'monthly', next_run_date: today, source_entry_id: '' });

  // Tab 11 — Cheque Printing
  const [cheque, setCheque] = useState({ payee: '', amount: '', date: today, bank_name: '', reference: '' });
  const [chequeData, setChequeData] = useState(null);

  // Snap all financial-year-based date ranges when the global FY changes.
  // "To" caps at today for the current FY so we never query into the future.
  useEffect(() => {
    const from = fyParams.fyStart;
    const to   = isCurrentFY ? today : fyParams.fyEnd;
    setJeFilterFrom(from); setJeFilterTo(to);
    setGlDateFrom(from);   setGlDateTo(to);
    setCbFrom(from);       setCbTo(to);
  }, [fyParams.fyStart, fyParams.fyEnd, isCurrentFY]); // eslint-disable-line react-hooks/exhaustive-deps

  // Load accounts and journal entries on mount
  useEffect(() => {
    Promise.allSettled([
      api.get('/accounting/chart-of-accounts'),
      api.get('/accounting/cash-bank-accounts'),
    ]).then(([accRes, cbRes]) => {
      if (accRes.status === 'fulfilled' && Array.isArray(accRes.value?.data)) {
        // The API returns code / name; this page reads account_code /
        // account_name — the GL account picker listed blank rows (1 Dec 26).
        setAccounts(accRes.value.data.map(a => ({
          ...a, account_code: a.account_code ?? a.code, account_name: a.account_name ?? a.name,
        })));
      }
      if (cbRes.status === 'fulfilled' && Array.isArray(cbRes.value?.data)) {
        setCashBankAccounts(cbRes.value.data);
      }
    });
  }, []);

  // ── Contra Voucher ────────────────────────────────────────────────────────────
  async function saveContra() {
    if (!contra.from_account_id || !contra.to_account_id || !contra.amount) {
      toast.error('Select both accounts and enter an amount.');
      return;
    }
    if (contra.from_account_id === contra.to_account_id) {
      toast.error('Source and destination accounts must differ.');
      return;
    }
    setContraSaving(true);
    const [res] = await Promise.allSettled([api.post('/accounting/contra', {
      entry_date: contra.entry_date,
      // chart_of_accounts.id is a UUID: parseInt() sent NaN (null), so a
      // contra voucher could never be saved (1 Dec 26).
      from_account_id: contra.from_account_id,
      to_account_id: contra.to_account_id,
      amount: parseFloat(contra.amount),
      reference_number: contra.reference_number || undefined,
      narration: contra.narration || undefined,
    })]);
    setContraSaving(false);
    if (res.status === 'fulfilled') {
      toast.success(`Contra voucher ${res.value.data.entry_number} posted.`);
      setContra({ entry_date: today, from_account_id: '', to_account_id: '', amount: '', reference_number: '', narration: '' });
      fetchJournalEntries();
    } else {
      toast.error(res.reason?.response?.data?.error || 'Failed to post contra voucher');
    }
  }

  // ── Day Book ──────────────────────────────────────────────────────────────────
  async function fetchDayBook() {
    setDbLoading(true);
    const params = { date_from: dbFrom, date_to: dbTo };
    if (dbType) params.voucher_type = dbType;
    const [res] = await Promise.allSettled([api.get('/accounting/day-book', { params })]);
    setDayBook(res.status === 'fulfilled' ? res.value.data : null);
    setDbExpanded({});
    setDbLoading(false);
  }

  // ── Cash/Bank Book ────────────────────────────────────────────────────────────
  async function fetchCashBankBook() {
    setCbLoading(true);
    const [res] = await Promise.allSettled([
      api.get('/accounting/cash-bank-book', { params: { book: cbBook, date_from: cbFrom, date_to: cbTo } })
    ]);
    setCashBankBook(res.status === 'fulfilled' ? res.value.data : null);
    setCbLoading(false);
  }

  // ── Interest Calculation ──────────────────────────────────────────────────────
  async function fetchInterest() {
    const rate = parseFloat(intRate);
    if (!Number.isFinite(rate) || rate < 0) { toast.error('Enter a valid annual interest rate.'); return; }
    setIntLoading(true);
    const endpoint = intKind === 'receivable' ? 'receivables' : 'payables';
    const [res] = await Promise.allSettled([
      api.get(`/accounting/interest/${endpoint}`, { params: { rate, as_of_date: intAsOf, grace_days: parseInt(intGrace) || 0 } })
    ]);
    if (res.status === 'fulfilled') setIntData(res.value.data);
    else { setIntData(null); toast.error(res.reason?.response?.data?.error || 'Failed to calculate interest'); }
    setIntLoading(false);
  }

  // ── Advanced Vouchers ─────────────────────────────────────────────────────────
  const fetchSpecial = useCallback(async (type) => {
    const [res] = await Promise.allSettled([api.get('/accounting/vouchers/special', { params: { type } })]);
    setSpecialVouchers(res.status === 'fulfilled' ? (res.value.data?.vouchers || []) : []);
  }, []);
  const fetchRecurring = useCallback(async () => {
    const [res] = await Promise.allSettled([api.get('/accounting/recurring-vouchers')]);
    setRecurring(res.status === 'fulfilled' ? (res.value.data || []) : []);
  }, []);

  async function convertVoucher(id) {
    const [res] = await Promise.allSettled([api.post(`/accounting/journal-entries/${id}/convert`)]);
    if (res.status === 'fulfilled') { toast.success('Converted to draft entry.'); fetchSpecial(specialType); fetchJournalEntries(); }
    else toast.error(res.reason?.response?.data?.error || 'Convert failed');
  }
  async function createRecurring() {
    if (!recForm.name || !recForm.source_entry_id) { toast.error('Enter a name and pick a source entry.'); return; }
    const [res] = await Promise.allSettled([api.post('/accounting/recurring-vouchers', recForm)]);
    if (res.status === 'fulfilled') { toast.success('Recurring template saved.'); setRecForm({ name: '', frequency: 'monthly', next_run_date: today, source_entry_id: '' }); fetchRecurring(); }
    else toast.error(res.reason?.response?.data?.error || 'Failed to save template');
  }
  async function generateRecurring(id) {
    const [res] = await Promise.allSettled([api.post(`/accounting/recurring-vouchers/${id}/generate`)]);
    if (res.status === 'fulfilled') { toast.success(`Generated ${res.value.data?.entry?.entry_number}. Next run: ${res.value.data?.next_run_date}`); fetchRecurring(); fetchJournalEntries(); }
    else toast.error(res.reason?.response?.data?.error || 'Generate failed');
  }
  async function deleteRecurring(id) {
    const [res] = await Promise.allSettled([api.delete(`/accounting/recurring-vouchers/${id}`)]);
    if (res.status === 'fulfilled') { fetchRecurring(); } else toast.error('Delete failed');
  }

  // ── Cheque Printing ───────────────────────────────────────────────────────────
  async function fetchChequeData() {
    if (!cheque.payee || !cheque.amount) { toast.error('Enter payee and amount.'); return; }
    const [res] = await Promise.allSettled([api.post('/accounting/cheque/print-data', {
      payee: cheque.payee, amount: parseFloat(cheque.amount), date: cheque.date,
      bank_name: cheque.bank_name, reference: cheque.reference,
    })]);
    if (res.status === 'fulfilled') setChequeData(res.value.data);
    else toast.error(res.reason?.response?.data?.error || 'Failed to build cheque data');
  }

  // Lazy-load advanced-voucher data when the tabs open
  useEffect(() => { if (activeTab === 10) { fetchSpecial(specialType); fetchRecurring(); } }, [activeTab, specialType, fetchSpecial, fetchRecurring]);

  // ── Fetch Journal Entries ────────────────────────────────────────────────────
  const fetchJournalEntries = useCallback(async () => {
    setJeLoading(true);
    try {
      const params = { limit: JE_PAGE_LIMIT };
      if (jeFilterFrom) params.date_from = jeFilterFrom;
      if (jeFilterTo) params.date_to = jeFilterTo;
      if (jeFilterStatus) params.status = jeFilterStatus;
      const [res] = await Promise.allSettled([api.get('/accounting/journal-entries', { params })]);
      if (res.status === 'fulfilled') {
        setJournalEntries(res.value?.data?.entries || []);
      } else {
        setJournalEntries([]);
        toast.error(res.reason?.response?.data?.error || 'Could not load journal entries.');
      }
    } finally {
      setJeLoading(false);
    }
  }, [jeFilterFrom, jeFilterTo, jeFilterStatus]);

  // Reload whenever the period / status filter changes — including when the
  // global FY selector moves them. The list used to load once on mount, so
  // after an FY change it showed one year while the filters showed another.
  useEffect(() => { fetchJournalEntries(); }, [fetchJournalEntries]);

  const filteredEntries = journalEntries.filter(e => {
    if (!jeSearch) return true;
    const s = jeSearch.toLowerCase();
    return e.entry_number?.toLowerCase().includes(s) || e.description?.toLowerCase().includes(s);
  });

  // ── Post entry ───────────────────────────────────────────────────────────────
  async function postEntry(id) {
    const [res] = await Promise.allSettled([api.post(`/accounting/journal-entries/${id}/post`)]);
    if (res.status === 'fulfilled') {
      fetchJournalEntries();
      if (selectedEntry?.id === id) setSelectedEntry(res.value.data);
    } else {
      toast.error(res.reason?.response?.data?.error || 'Failed to post entry');
    }
  }

  // ── Reverse entry ────────────────────────────────────────────────────────────
  async function reverseEntry() {
    if (!pendingReverseEntry) return;
    const id = pendingReverseEntry;
    setPendingReverseEntry(null);
    const [res] = await Promise.allSettled([api.post(`/accounting/journal-entries/${id}/reverse`)]);
    if (res.status === 'fulfilled') {
      fetchJournalEntries();
      setShowDrawer(false);
    } else {
      toast.error(res.reason?.response?.data?.error || 'Failed to reverse entry');
    }
  }

  // ── Delete a draft ───────────────────────────────────────────────────────────
  const [pendingDeleteEntry, setPendingDeleteEntry] = useState(null);
  async function deleteEntry() {
    if (!pendingDeleteEntry) return;
    const id = pendingDeleteEntry;
    setPendingDeleteEntry(null);
    const [res] = await Promise.allSettled([api.delete(`/accounting/journal-entries/${id}`)]);
    if (res.status === 'fulfilled') { toast.success('Draft deleted.'); setShowDrawer(false); fetchJournalEntries(); }
    else toast.error(res.reason?.response?.data?.error || 'Failed to delete the draft');
  }

  // ── General Ledger ────────────────────────────────────────────────────────────
  async function fetchGL() {
    if (!glAccountId) return;
    setGlLoading(true);
    const [res] = await Promise.allSettled([
      api.get(`/accounting/general-ledger/${glAccountId}`, { params: { date_from: glDateFrom, date_to: glDateTo } })
    ]);
    if (res.status === 'fulfilled') {
      setGlData(res.value.data);
      // A deep-linked account has no picker text yet — show which one it is.
      const acc = res.value.data?.account;
      if (acc) setGlSearch(s => s || `${acc.code ?? acc.account_code} - ${acc.name ?? acc.account_name}`);
    } else {
      // No made-up rows: a failed load shows nothing and says so.
      setGlData(null);
      toast.error(res.reason?.response?.data?.error || 'Could not load the ledger.');
    }
    setGlLoading(false);
  }

  // Ledger row → the journal entry behind it (lines, post / reverse).
  async function openEntryById(id) {
    const [res] = await Promise.allSettled([api.get(`/accounting/journal-entries/${id}`)]);
    if (res.status === 'fulfilled' && res.value?.data) {
      setSelectedEntry(res.value.data);
      setShowDrawer(true);
    } else {
      toast.error(res.reason?.response?.data?.error || 'Could not open the journal entry.');
    }
  }

  // The ledger API returns NATURAL balances (positive = the account's normal
  // side), so a positive revenue / liability / equity balance is a CREDIT.
  // "positive ⇒ DR" showed a ₹5.6 L sales account as a debit (1 Dec 26).
  const glSide = (bal) => {
    const debitNormal = ['asset', 'expense'].includes(String(glData?.account?.account_type || '').toLowerCase());
    const onNormal = (parseFloat(bal) || 0) >= 0;
    return (debitNormal ? onNormal : !onNormal) ? 'DR' : 'CR';
  };

  // Deep link (1 Dec 26): Financial Reports opens an account's ledger with
  // ?gl=<account id>&from=YYYY-MM-DD&to=YYYY-MM-DD — jump to the General
  // Ledger tab with that account and period, then load it once.
  const [glDeepLink, setGlDeepLink] = useState(false);
  useEffect(() => {
    const sp = new URLSearchParams(window.location.search);
    const gl = sp.get('gl');
    if (!gl) return;
    const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
    setActiveTab(4);
    setGlAccountId(gl);
    if (isDate(sp.get('from'))) setGlDateFrom(sp.get('from'));
    if (isDate(sp.get('to'))) setGlDateTo(sp.get('to'));
    setGlDeepLink(true);
  }, []);
  useEffect(() => {
    if (glDeepLink && glAccountId) { setGlDeepLink(false); fetchGL(); }
  }, [glDeepLink, glAccountId]); // eslint-disable-line react-hooks/exhaustive-deps


  // ─── Render ────────────────────────────────────────────────────────────────────
  return (
    <PageShell embedded={embedded} dock={
      <PageHero
        icon={Contact}
        eyebrow="Finance"
        title="Accounting Engine"
        subtitle="Journal entries, financial statements & ledger management"
      />
    }>

      <ConfirmDialog
        open={!!pendingDeleteEntry}
        title="Delete draft entry"
        message="Delete this draft journal entry? It was never posted, so the books do not change."
        confirmLabel="Delete"
        variant="danger"
        onConfirm={deleteEntry}
        onCancel={() => setPendingDeleteEntry(null)}
      />
      <ConfirmDialog
        open={!!pendingReverseEntry}
        title="Reverse Journal Entry"
        message="Create a reversal entry for this journal entry?"
        confirmLabel="Reverse"
        variant="warning"
        onConfirm={reverseEntry}
        onCancel={() => setPendingReverseEntry(null)}
      />

      {/* Tab Bar */}
      <div style={{ display: 'flex', gap: 4, background: '#fff', borderRadius: 10, padding: 4, border: '1px solid #e9e4ff', marginBottom: 24, width: 'fit-content' }}>
        {TABS.map((tab, i) => tab && (
          <button key={i} onClick={() => setActiveTab(i)} style={{
            padding: '8px 18px', borderRadius: 8, border: 'none', cursor: 'pointer', fontWeight: 500, fontSize: 14,
            background: activeTab === i ? '#6B3FDB' : 'transparent',
            color: activeTab === i ? '#fff' : '#6b7280',
            transition: 'all 0.15s',
          }}>
            {tab}
          </button>
        ))}
      </div>
      <div style={{ fontSize: 12.5, color: '#6b7280', margin: '-14px 0 18px' }}>
        Trial Balance, P&amp;L, Balance Sheet, Funds Flow and ratios are in{' '}
        <button type="button" onClick={() => navigate('/FinanceReports?tab=ff')}
          style={{ background: 'none', border: 'none', padding: 0, color: '#6B3FDB', cursor: 'pointer', textDecoration: 'underline', font: 'inherit' }}>Finance → Financial Reports</button>.
      </div>

      {/* ─── Tab 0: Journal Entries ─────────────────────────────────────────── */}
      {activeTab === 0 && (
        <div>
          {/* Header row */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
            <h2 style={{ margin: 0, fontSize: 20, fontWeight: 600, color: '#1e1b4b' }}>Journal Entries</h2>
            <div style={{ display: 'flex', gap: 8 }}>
              <button onClick={() => setShowImport(true)} style={btnSecondary}>Import vouchers</button>
              <button onClick={() => setShowJEForm(true)} style={{ background: '#6B3FDB', color: '#fff', border: 'none', borderRadius: 8, padding: '9px 20px', fontWeight: 600, cursor: 'pointer', fontSize: 14 }}>
                + New Entry
              </button>
            </div>
          </div>
          {showImport && (
            <VoucherImport accounts={accounts} onClose={() => setShowImport(false)}
              onImported={(m) => { setShowImport(false); toast.success(m); fetchJournalEntries(); }} />
          )}

          {/* Filter bar */}
          <div style={{ display: 'flex', gap: 10, marginBottom: 16, flexWrap: 'wrap', alignItems: 'center' }}>
            <input type="date" value={jeFilterFrom} onChange={e => setJeFilterFrom(e.target.value)} style={inputStyle} placeholder="From" />
            <input type="date" value={jeFilterTo} onChange={e => setJeFilterTo(e.target.value)} style={inputStyle} placeholder="To" />
            <select value={jeFilterStatus} onChange={e => setJeFilterStatus(e.target.value)} style={inputStyle}>
              <option value="">All Status</option>
              <option value="draft">Draft</option>
              <option value="posted">Posted</option>
              <option value="reversed">Reversed</option>
            </select>
            <input value={jeSearch} onChange={e => setJeSearch(e.target.value)} placeholder="Search entry # or description..." style={{ ...inputStyle, width: 240 }} />
            <button onClick={fetchJournalEntries} style={btnSecondary}>Filter</button>
          </div>

          {/* Table */}
          <div style={tableWrap}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ background: '#f5f3ff' }}>
                  {['Entry #', 'Date', 'Description', 'Reference', 'Status', 'Debit', 'Credit', 'Actions'].map(h => (
                    <th key={h} style={thStyle}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {jeLoading ? (
                  <tr><td colSpan={8} style={{ textAlign: 'center', padding: 40, color: '#6b7280' }}>Loading...</td></tr>
                ) : filteredEntries.length === 0 ? (
                  <tr><td colSpan={8} style={{ textAlign: 'center', padding: 60, color: '#9ca3af' }}>
                    <div style={{ fontSize: 40, marginBottom: 8 }}>📒</div>
                    <div style={{ fontWeight: 500 }}>No journal entries found</div>
                    <div style={{ fontSize: 13, marginTop: 4 }}>Create your first entry using the "New Entry" button</div>
                  </td></tr>
                ) : filteredEntries.map((entry, idx) => (
                  <tr key={entry.id} style={{ borderBottom: '1px solid #f0f0f4', background: idx % 2 === 0 ? '#fff' : '#fafafa' }}
                      onClick={() => { setSelectedEntry(entry); setShowDrawer(true); }}>
                    <td style={tdStyle}><span style={{ color: '#6B3FDB', fontWeight: 600, cursor: 'pointer' }}>{entry.entry_number}</span></td>
                    <td style={tdStyle}>{fmtDate(entry.entry_date)}</td>
                    <td style={{ ...tdStyle, maxWidth: 250, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{entry.description}</td>
                    <td style={tdStyle}><span style={{ textTransform: 'capitalize', fontSize: 12, color: '#6b7280' }}>{entry.reference_type || '—'}</span></td>
                    <td style={tdStyle}><StatusBadge status={entry.status} reversed={entry.is_reversed} /></td>
                    <td style={{ ...tdStyle, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{formatINR(entry.total_debit)}</td>
                    <td style={{ ...tdStyle, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{formatINR(entry.total_credit)}</td>
                    <td style={tdStyle} onClick={e => e.stopPropagation()}>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button onClick={() => { setSelectedEntry(entry); setShowDrawer(true); }} style={btnActionGhost}>View</button>
                        {entry.status === 'draft' && (
                          <button onClick={() => postEntry(entry.id)} style={{ ...btnActionGhost, color: '#16a34a', border: '1px solid #bbf7d0' }}>Post</button>
                        )}
                        {entry.status === 'draft' && !entry.reversal_of_id && (
                          <button onClick={() => { setEditingEntry(entry); setShowJEForm(true); }} style={btnActionGhost}>Edit</button>
                        )}
                        {entry.status === 'draft' && !entry.reversal_of_id && (
                          <button onClick={() => setPendingDeleteEntry(entry.id)} style={{ ...btnActionGhost, color: '#dc2626', border: '1px solid #fecaca' }}>Delete</button>
                        )}
                        {entry.status === 'posted' && !entry.is_reversed && !entry.reversal_pending && !entry.reversal_of_id && (
                          <button onClick={() => setPendingReverseEntry(entry.id)} style={{ ...btnActionGhost, color: '#dc2626', border: '1px solid #fecaca' }}>Reverse</button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {journalEntries.length >= JE_PAGE_LIMIT && (
            <div style={{ fontSize: 12.5, color: '#b45309', marginTop: 8 }}>
              Showing the latest {JE_PAGE_LIMIT} entries only — narrow the date range to see older ones.
            </div>
          )}
        </div>
      )}

      {/* ─── Tab 4: General Ledger ──────────────────────────────────────────── */}
      {activeTab === 4 && (
        <div>
          <h2 style={{ margin: '0 0 16px', fontSize: 20, fontWeight: 600, color: '#1e1b4b' }}>General Ledger</h2>
          <div style={{ display: 'flex', gap: 10, marginBottom: 20, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <div>
              <label style={labelStyle}>Account</label>
              <div style={{ position: 'relative' }}>
                <input
                  value={glSearch}
                  onChange={e => setGlSearch(e.target.value)}
                  placeholder="Search account..."
                  style={{ ...inputStyle, width: 260 }}
                />
                {glSearch && (
                  <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, background: '#fff', border: '1px solid #e9e4ff', borderRadius: 8, zIndex: 100, maxHeight: 200, overflowY: 'auto', boxShadow: '0 4px 12px rgba(0,0,0,0.08)' }}>
                    {accounts.filter(a => `${a.account_code} ${a.account_name}`.toLowerCase().includes(glSearch.toLowerCase())).map(a => (
                      <div key={a.id} onClick={() => { setGlAccountId(a.id); setGlSearch(`${a.account_code} - ${a.account_name}`); }}
                           style={{ padding: '8px 12px', cursor: 'pointer', fontSize: 13, borderBottom: '1px solid #f0f0f4' }}
                           onMouseEnter={e => e.currentTarget.style.background = '#f5f3ff'}
                           onMouseLeave={e => e.currentTarget.style.background = '#fff'}>
                        <span style={{ color: '#6B3FDB', fontWeight: 600 }}>{a.account_code}</span> — {a.account_name}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
            <div>
              <label style={labelStyle}>From</label>
              <input type="date" value={glDateFrom} onChange={e => setGlDateFrom(e.target.value)} style={inputStyle} />
            </div>
            <div>
              <label style={labelStyle}>To</label>
              <input type="date" value={glDateTo} onChange={e => setGlDateTo(e.target.value)} style={inputStyle} />
            </div>
            <button onClick={fetchGL} disabled={!glAccountId} style={{ ...btnPrimary, opacity: glAccountId ? 1 : 0.5, cursor: glAccountId ? 'pointer' : 'not-allowed' }}>
              {glLoading ? 'Loading...' : 'Fetch Ledger'}
            </button>
          </div>

          {glData && (
            <div>
              <div style={{ display: 'flex', gap: 16, marginBottom: 16, flexWrap: 'wrap' }}>
                <div style={infoCard}>
                  <div style={{ fontSize: 12, color: '#6b7280' }}>Account</div>
                  <div style={{ fontWeight: 700, color: '#6B3FDB' }}>{glData.account?.code ?? glData.account?.account_code} — {glData.account?.name ?? glData.account?.account_name}</div>
                </div>
                <div style={infoCard}>
                  <div style={{ fontSize: 12, color: '#6b7280' }}>Type</div>
                  <div style={{ fontWeight: 600 }}>{glData.account?.account_type}</div>
                </div>
                <div style={infoCard}>
                  <div style={{ fontSize: 12, color: '#6b7280' }}>Opening Balance</div>
                  <div style={{ fontWeight: 700, color: glData.opening_balance >= 0 ? '#16a34a' : '#dc2626' }}>
                    {formatINR(Math.abs(glData.opening_balance))} {glSide(glData.opening_balance)}
                  </div>
                </div>
                <div style={infoCard}>
                  <div style={{ fontSize: 12, color: '#6b7280' }}>Closing Balance</div>
                  <div style={{ fontWeight: 700, color: glData.closing_balance >= 0 ? '#16a34a' : '#dc2626' }}>
                    {formatINR(Math.abs(glData.closing_balance))} {glSide(glData.closing_balance)}
                  </div>
                </div>
              </div>

              <div style={tableWrap}>
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr style={{ background: '#6B3FDB' }}>
                      {['Date', 'Entry #', 'Description', 'Reference', 'Debit', 'Credit', 'Running Balance'].map(h => (
                        <th key={h} style={{ ...thStyle, color: '#fff', background: 'transparent' }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {/* Opening balance row */}
                    <tr style={{ background: '#f5f3ff' }}>
                      <td style={tdStyle}>{glData.date_range?.date_from}</td>
                      <td style={tdStyle}>—</td>
                      <td style={{ ...tdStyle, fontWeight: 600, color: '#6b7280' }}>Opening Balance</td>
                      <td style={tdStyle}>—</td>
                      <td style={{ ...tdStyle, textAlign: 'right' }}>—</td>
                      <td style={{ ...tdStyle, textAlign: 'right' }}>—</td>
                      <td style={{ ...tdStyle, textAlign: 'right', fontWeight: 700 }}>
                        {formatINR(Math.abs(glData.opening_balance))}
                        <span style={{ marginLeft: 4, fontSize: 11, color: '#6b7280' }}>{glSide(glData.opening_balance)}</span>
                      </td>
                    </tr>

                    {glData.transactions?.length === 0 ? (
                      <tr>
                        <td colSpan={7} style={{ textAlign: 'center', padding: 32, color: '#9ca3af', fontSize: 14 }}>No transactions in this period.</td>
                      </tr>
                    ) : (glData.transactions || []).map((tx, i) => (
                      <tr key={tx.id || i} style={{ borderBottom: '1px solid #f0f0f4', background: i % 2 === 0 ? '#fff' : '#fafafa' }}>
                        <td style={tdStyle}>{tx.entry_date?.toString().slice(0, 10)}</td>
                        <td style={{ ...tdStyle, color: '#6B3FDB', fontWeight: 500 }}>
                          {tx.entry_id ? (
                            <button type="button" onClick={() => openEntryById(tx.entry_id)} title="Open this journal entry"
                              style={{ background: 'none', border: 'none', padding: 0, color: '#6B3FDB', fontWeight: 600, cursor: 'pointer', textDecoration: 'underline' }}>
                              {tx.entry_number}
                            </button>
                          ) : tx.entry_number}
                        </td>
                        <td style={{ ...tdStyle, maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{tx.je_description || tx.narration}</td>
                        <td style={{ ...tdStyle, fontSize: 12, color: '#6b7280', textTransform: 'capitalize' }}>{tx.reference_type || '—'}</td>
                        <td style={{ ...tdStyle, textAlign: 'right', color: '#16a34a', fontVariantNumeric: 'tabular-nums' }}>
                          {parseFloat(tx.debit) > 0 ? formatINR(tx.debit) : '—'}
                        </td>
                        <td style={{ ...tdStyle, textAlign: 'right', color: '#dc2626', fontVariantNumeric: 'tabular-nums' }}>
                          {parseFloat(tx.credit) > 0 ? formatINR(tx.credit) : '—'}
                        </td>
                        <td style={{ ...tdStyle, textAlign: 'right', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
                          {formatINR(Math.abs(tx.running_balance))}
                          <span style={{ marginLeft: 4, fontSize: 11, color: '#6b7280' }}>{tx.balance_indicator}</span>
                        </td>
                      </tr>
                    ))}

                    {/* Closing balance row */}
                    <tr style={{ background: '#1e1b4b', color: '#fff', fontWeight: 700 }}>
                      <td style={{ ...tdStyle, color: '#fff' }}>{glData.date_range?.date_to}</td>
                      <td style={{ ...tdStyle, color: '#fff' }}>—</td>
                      <td style={{ ...tdStyle, color: '#fff', fontWeight: 700 }}>Closing Balance</td>
                      <td style={{ ...tdStyle, color: '#fff' }}>—</td>
                      <td style={{ ...tdStyle, color: '#fff', textAlign: 'right' }}>—</td>
                      <td style={{ ...tdStyle, color: '#fff', textAlign: 'right' }}>—</td>
                      <td style={{ ...tdStyle, textAlign: 'right', color: '#fff', fontWeight: 700 }}>
                        {formatINR(Math.abs(glData.closing_balance))}
                        <span style={{ marginLeft: 4, fontSize: 11, color: '#a5b4fc' }}>{glSide(glData.closing_balance)}</span>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          )}
          {!glData && !glLoading && (
            <div style={{ textAlign: 'center', padding: 60, color: '#9ca3af' }}>Search and select an account, then click Fetch Ledger.</div>
          )}
        </div>
      )}

      {/* ─── Tab 6: Contra Voucher ──────────────────────────────────────────── */}
      {activeTab === 6 && (
        <div>
          <h2 style={{ margin: '0 0 6px', fontSize: 20, fontWeight: 600, color: '#1e1b4b' }}>Contra Voucher</h2>
          <p style={{ margin: '0 0 20px', color: '#6b7280', fontSize: 13 }}>
            Transfer funds between cash and bank accounts (cash deposit, cash withdrawal, inter-bank transfer). Posts a balanced journal entry automatically.
          </p>

          {cashBankAccounts.length < 2 ? (
            <div style={{ ...tableWrap, padding: 24, color: '#9ca3af', textAlign: 'center' }}>
              At least two cash/bank accounts (chart-of-account sub-type “cash” or “bank”) are required to record a contra voucher.
            </div>
          ) : (
            <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #e9e4ff', padding: 24, maxWidth: 620 }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginBottom: 16 }}>
                <div>
                  <label style={labelStyle}>Date *</label>
                  <input type="date" value={contra.entry_date} onChange={e => setContra(c => ({ ...c, entry_date: e.target.value }))} style={{ ...inputStyle, width: '100%' }} />
                </div>
                <div>
                  <label style={labelStyle}>Amount (₹) *</label>
                  <input type="number" min="0" value={contra.amount} onChange={e => setContra(c => ({ ...c, amount: e.target.value }))} placeholder="0.00" style={{ ...inputStyle, width: '100%' }} />
                </div>
                <div>
                  <label style={labelStyle}>From Account (money out) *</label>
                  <select value={contra.from_account_id} onChange={e => setContra(c => ({ ...c, from_account_id: e.target.value }))} style={{ ...inputStyle, width: '100%' }}>
                    <option value="">— Select —</option>
                    {cashBankAccounts.map(a => (
                      <option key={a.id} value={a.id} disabled={String(a.id) === String(contra.to_account_id)}>
                        {a.code} — {a.name} ({a.sub_type})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label style={labelStyle}>To Account (money in) *</label>
                  <select value={contra.to_account_id} onChange={e => setContra(c => ({ ...c, to_account_id: e.target.value }))} style={{ ...inputStyle, width: '100%' }}>
                    <option value="">— Select —</option>
                    {cashBankAccounts.map(a => (
                      <option key={a.id} value={a.id} disabled={String(a.id) === String(contra.from_account_id)}>
                        {a.code} — {a.name} ({a.sub_type})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label style={labelStyle}>Reference #</label>
                  <input value={contra.reference_number} onChange={e => setContra(c => ({ ...c, reference_number: e.target.value }))} placeholder="Cheque / UTR no." style={{ ...inputStyle, width: '100%' }} />
                </div>
                <div>
                  <label style={labelStyle}>Narration</label>
                  <input value={contra.narration} onChange={e => setContra(c => ({ ...c, narration: e.target.value }))} placeholder="e.g. Cash deposited to bank" style={{ ...inputStyle, width: '100%' }} />
                </div>
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button onClick={saveContra} disabled={contraSaving} style={{ ...btnPrimary, opacity: contraSaving ? 0.6 : 1 }}>
                  {contraSaving ? 'Posting…' : 'Post Contra Voucher'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ─── Tab 7: Day Book ─────────────────────────────────────────────────── */}
      {activeTab === 7 && (
        <div>
          <h2 style={{ margin: '0 0 16px', fontSize: 20, fontWeight: 600, color: '#1e1b4b' }}>Day Book</h2>
          <div style={{ display: 'flex', gap: 10, marginBottom: 20, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <div><label style={labelStyle}>From</label><input type="date" value={dbFrom} onChange={e => setDbFrom(e.target.value)} style={inputStyle} /></div>
            <div><label style={labelStyle}>To</label><input type="date" value={dbTo} onChange={e => setDbTo(e.target.value)} style={inputStyle} /></div>
            <div>
              <label style={labelStyle}>Voucher Type</label>
              <select value={dbType} onChange={e => setDbType(e.target.value)} style={inputStyle}>
                {['', 'Contra', 'Payment', 'Receipt', 'Sales', 'Purchase', 'Journal', 'Credit Note', 'Debit Note'].map(t => (
                  <option key={t} value={t}>{t || 'All Types'}</option>
                ))}
              </select>
            </div>
            <button onClick={fetchDayBook} style={btnPrimary}>{dbLoading ? 'Loading…' : 'View Day Book'}</button>
          </div>

          {dayBook && (
            <>
              <div style={{ display: 'flex', gap: 16, marginBottom: 16, flexWrap: 'wrap' }}>
                <div style={infoCard}><div style={{ fontSize: 12, color: '#6b7280' }}>Vouchers</div><div style={{ fontWeight: 700, color: '#6B3FDB' }}>{dayBook.summary?.total_vouchers || 0}</div></div>
                <div style={infoCard}><div style={{ fontSize: 12, color: '#6b7280' }}>Total Value</div><div style={{ fontWeight: 700 }}>{formatINR(dayBook.summary?.total_amount)}</div></div>
                {Object.entries(dayBook.summary?.by_type || {}).map(([t, v]) => (
                  <div key={t} style={infoCard}><div style={{ fontSize: 12, color: '#6b7280' }}>{t}</div><div style={{ fontWeight: 600 }}>{formatINR(v)}</div></div>
                ))}
              </div>

              <div style={tableWrap}>
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr style={{ background: '#6B3FDB' }}>
                      {['Date', 'Voucher #', 'Type', 'Particulars', 'Status', 'Amount', ''].map(h => (
                        <th key={h} style={{ ...thStyle, color: '#fff', background: 'transparent' }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {(dayBook.vouchers || []).length === 0 ? (
                      <tr><td colSpan={7} style={{ textAlign: 'center', padding: 40, color: '#9ca3af' }}>No vouchers in this period.</td></tr>
                    ) : dayBook.vouchers.map((v, i) => (
                      <React.Fragment key={v.id}>
                        <tr style={{ borderBottom: '1px solid #f0f0f4', background: i % 2 === 0 ? '#fff' : '#fafafa', cursor: 'pointer' }}
                            onClick={() => setDbExpanded(p => ({ ...p, [v.id]: !p[v.id] }))}>
                          <td style={tdStyle}>{v.entry_date?.toString().slice(0, 10)}</td>
                          <td style={{ ...tdStyle, color: '#6B3FDB', fontWeight: 600 }}>{v.entry_number}</td>
                          <td style={tdStyle}><span style={{ fontSize: 12, background: '#f5f3ff', color: '#6B3FDB', padding: '2px 8px', borderRadius: 12, fontWeight: 600 }}>{v.voucher_type}</span></td>
                          <td style={{ ...tdStyle, maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{v.description || '—'}</td>
                          <td style={tdStyle}><StatusBadge status={v.status} /></td>
                          <td style={{ ...tdStyle, textAlign: 'right', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{formatINR(v.amount)}</td>
                          <td style={{ ...tdStyle, textAlign: 'center', color: '#9ca3af' }}>{dbExpanded[v.id] ? '▲' : '▼'}</td>
                        </tr>
                        {dbExpanded[v.id] && (v.lines || []).map((l, li) => (
                          <tr key={`${v.id}-${li}`} style={{ background: '#faf9ff', fontSize: 13 }}>
                            <td style={tdStyle}></td>
                            <td colSpan={3} style={{ ...tdStyle, paddingLeft: 28, color: '#374151' }}>
                              <span style={{ color: '#6B3FDB', fontWeight: 600 }}>{l.account_code}</span> {l.account_name}
                              {l.narration ? <span style={{ color: '#9ca3af' }}> — {l.narration}</span> : null}
                            </td>
                            <td style={{ ...tdStyle, textAlign: 'right', color: '#16a34a' }}>{parseFloat(l.debit) > 0 ? formatINR(l.debit) : ''}</td>
                            <td style={{ ...tdStyle, textAlign: 'right', color: '#dc2626' }}>{parseFloat(l.credit) > 0 ? `(${formatINR(l.credit)})` : ''}</td>
                            <td style={tdStyle}></td>
                          </tr>
                        ))}
                      </React.Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
          {!dayBook && !dbLoading && (
            <div style={{ textAlign: 'center', padding: 60, color: '#9ca3af' }}>Select a date range and click “View Day Book”.</div>
          )}
        </div>
      )}

      {/* ─── Tab 8: Cash/Bank Book ───────────────────────────────────────────── */}
      {activeTab === 8 && (
        <div>
          <h2 style={{ margin: '0 0 16px', fontSize: 20, fontWeight: 600, color: '#1e1b4b' }}>Cash / Bank Book</h2>
          <div style={{ display: 'flex', gap: 10, marginBottom: 20, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <div>
              <label style={labelStyle}>Book</label>
              <select value={cbBook} onChange={e => setCbBook(e.target.value)} style={inputStyle}>
                <option value="both">Cash & Bank</option>
                <option value="cash">Cash Only</option>
                <option value="bank">Bank Only</option>
              </select>
            </div>
            <div><label style={labelStyle}>From</label><input type="date" value={cbFrom} onChange={e => setCbFrom(e.target.value)} style={inputStyle} /></div>
            <div><label style={labelStyle}>To</label><input type="date" value={cbTo} onChange={e => setCbTo(e.target.value)} style={inputStyle} /></div>
            <button onClick={fetchCashBankBook} style={btnPrimary}>{cbLoading ? 'Loading…' : 'View Book'}</button>
          </div>

          {cashBankBook && (
            <>
              <div style={{ display: 'flex', gap: 16, marginBottom: 16, flexWrap: 'wrap' }}>
                <div style={infoCard}><div style={{ fontSize: 12, color: '#6b7280' }}>Opening</div><div style={{ fontWeight: 700 }}>{formatINR(cashBankBook.grand_totals?.opening)}</div></div>
                <div style={infoCard}><div style={{ fontSize: 12, color: '#6b7280' }}>Inflow</div><div style={{ fontWeight: 700, color: '#16a34a' }}>{formatINR(cashBankBook.grand_totals?.inflow)}</div></div>
                <div style={infoCard}><div style={{ fontSize: 12, color: '#6b7280' }}>Outflow</div><div style={{ fontWeight: 700, color: '#dc2626' }}>{formatINR(cashBankBook.grand_totals?.outflow)}</div></div>
                <div style={infoCard}><div style={{ fontSize: 12, color: '#6b7280' }}>Closing</div><div style={{ fontWeight: 700, color: '#6B3FDB' }}>{formatINR(cashBankBook.grand_totals?.closing)}</div></div>
              </div>

              {(cashBankBook.books || []).length === 0 ? (
                <div style={{ textAlign: 'center', padding: 40, color: '#9ca3af' }}>No cash/bank accounts found for this selection.</div>
              ) : cashBankBook.books.map(bk => (
                <div key={bk.account.id} style={{ ...tableWrap, marginBottom: 20 }}>
                  <div style={{ background: '#f5f3ff', padding: '12px 16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div style={{ fontWeight: 700, color: '#1e1b4b' }}>
                      <span style={{ color: '#6B3FDB' }}>{bk.account.code}</span> — {bk.account.name}
                      <span style={{ marginLeft: 8, fontSize: 11, textTransform: 'uppercase', background: '#ede9fe', color: '#6B3FDB', padding: '2px 8px', borderRadius: 10 }}>{bk.account.sub_type}</span>
                    </div>
                    <div style={{ fontSize: 13, color: '#6b7280' }}>
                      Opening {formatINR(bk.opening_balance)} · Closing <strong style={{ color: '#1e1b4b' }}>{formatINR(bk.closing_balance)}</strong>
                    </div>
                  </div>
                  <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                    <thead>
                      <tr style={{ background: '#fafafa' }}>
                        {['Date', 'Voucher #', 'Type', 'Particulars', 'Inflow', 'Outflow', 'Balance'].map(h => (
                          <th key={h} style={thStyle}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      <tr style={{ background: '#f5f3ff' }}>
                        <td colSpan={6} style={{ ...tdStyle, fontWeight: 600, color: '#6b7280' }}>Opening Balance</td>
                        <td style={{ ...tdStyle, textAlign: 'right', fontWeight: 700 }}>{formatINR(bk.opening_balance)}</td>
                      </tr>
                      {bk.transactions.length === 0 ? (
                        <tr><td colSpan={7} style={{ textAlign: 'center', padding: 24, color: '#9ca3af' }}>No transactions in this period.</td></tr>
                      ) : bk.transactions.map((t, i) => (
                        <tr key={i} style={{ borderBottom: '1px solid #f0f0f4' }}>
                          <td style={tdStyle}>{t.entry_date?.toString().slice(0, 10)}</td>
                          <td style={{ ...tdStyle, color: '#6B3FDB', fontWeight: 500 }}>{t.entry_number}</td>
                          <td style={{ ...tdStyle, fontSize: 12, color: '#6b7280' }}>{t.voucher_type}</td>
                          <td style={{ ...tdStyle, maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.particulars}</td>
                          <td style={{ ...tdStyle, textAlign: 'right', color: '#16a34a', fontVariantNumeric: 'tabular-nums' }}>{parseFloat(t.inflow) > 0 ? formatINR(t.inflow) : '—'}</td>
                          <td style={{ ...tdStyle, textAlign: 'right', color: '#dc2626', fontVariantNumeric: 'tabular-nums' }}>{parseFloat(t.outflow) > 0 ? formatINR(t.outflow) : '—'}</td>
                          <td style={{ ...tdStyle, textAlign: 'right', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
                            {formatINR(Math.abs(t.running_balance))}<span style={{ marginLeft: 4, fontSize: 11, color: '#6b7280' }}>{t.balance_indicator}</span>
                          </td>
                        </tr>
                      ))}
                      <tr style={{ background: '#1e1b4b', color: '#fff', fontWeight: 700 }}>
                        <td colSpan={4} style={{ ...tdStyle, color: '#fff' }}>Closing Balance</td>
                        <td style={{ ...tdStyle, textAlign: 'right', color: '#fff' }}>{formatINR(bk.totals?.inflow)}</td>
                        <td style={{ ...tdStyle, textAlign: 'right', color: '#fff' }}>{formatINR(bk.totals?.outflow)}</td>
                        <td style={{ ...tdStyle, textAlign: 'right', color: '#fff' }}>{formatINR(Math.abs(bk.closing_balance))} {bk.closing_balance >= 0 ? 'DR' : 'CR'}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              ))}
            </>
          )}
          {!cashBankBook && !cbLoading && (
            <div style={{ textAlign: 'center', padding: 60, color: '#9ca3af' }}>Select a book and date range, then click “View Book”.</div>
          )}
        </div>
      )}

      {/* ─── Tab 9: Interest Calculation ─────────────────────────────────────── */}
      {activeTab === 9 && (
        <div>
          <h2 style={{ margin: '0 0 6px', fontSize: 20, fontWeight: 600, color: '#1e1b4b' }}>Interest Calculation</h2>
          <p style={{ margin: '0 0 20px', color: '#6b7280', fontSize: 13 }}>
            Simple interest on overdue outstanding balances: balance × rate% × chargeable days ÷ 365.
          </p>

          <div style={{ display: 'flex', gap: 10, marginBottom: 20, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <div>
              <label style={labelStyle}>On</label>
              <select value={intKind} onChange={e => setIntKind(e.target.value)} style={inputStyle}>
                <option value="receivable">Receivables (Customers)</option>
                <option value="payable">Payables (Suppliers)</option>
              </select>
            </div>
            <div><label style={labelStyle}>Rate (% p.a.)</label><input type="number" min="0" value={intRate} onChange={e => setIntRate(e.target.value)} style={{ ...inputStyle, width: 100 }} /></div>
            <div><label style={labelStyle}>Grace Days</label><input type="number" min="0" value={intGrace} onChange={e => setIntGrace(e.target.value)} style={{ ...inputStyle, width: 90 }} /></div>
            <div><label style={labelStyle}>As of</label><input type="date" value={intAsOf} onChange={e => setIntAsOf(e.target.value)} style={inputStyle} /></div>
            <button onClick={fetchInterest} style={btnPrimary}>{intLoading ? 'Calculating…' : 'Calculate'}</button>
          </div>

          {intData && (
            <>
              <div style={{ display: 'flex', gap: 16, marginBottom: 16, flexWrap: 'wrap' }}>
                <div style={infoCard}><div style={{ fontSize: 12, color: '#6b7280' }}>Documents</div><div style={{ fontWeight: 700 }}>{intData.summary?.documents || 0}</div></div>
                <div style={infoCard}><div style={{ fontSize: 12, color: '#6b7280' }}>Overdue</div><div style={{ fontWeight: 700, color: '#dc2626' }}>{intData.summary?.overdue_documents || 0}</div></div>
                <div style={infoCard}><div style={{ fontSize: 12, color: '#6b7280' }}>Outstanding</div><div style={{ fontWeight: 700 }}>{formatINR(intData.summary?.total_outstanding)}</div></div>
                <div style={infoCard}><div style={{ fontSize: 12, color: '#6b7280' }}>Total Interest</div><div style={{ fontWeight: 700, color: '#6B3FDB' }}>{formatINR(intData.summary?.total_interest)}</div></div>
              </div>

              <div style={tableWrap}>
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr style={{ background: '#6B3FDB' }}>
                      {['Document', 'Party', 'Date', 'Due Date', 'Balance', 'Overdue Days', 'Chargeable Days', 'Interest'].map(h => (
                        <th key={h} style={{ ...thStyle, color: '#fff', background: 'transparent' }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {(intData.items || []).length === 0 ? (
                      <tr><td colSpan={8} style={{ textAlign: 'center', padding: 40, color: '#9ca3af' }}>No outstanding documents.</td></tr>
                    ) : intData.items.map((it, i) => (
                      <tr key={it.id} style={{ borderBottom: '1px solid #f0f0f4', background: i % 2 === 0 ? '#fff' : '#fafafa' }}>
                        <td style={{ ...tdStyle, color: '#6B3FDB', fontWeight: 600 }}>{it.doc_number}</td>
                        <td style={tdStyle}>{it.party_name}</td>
                        <td style={tdStyle}>{it.doc_date}</td>
                        <td style={tdStyle}>{it.due_date}</td>
                        <td style={{ ...tdStyle, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{formatINR(it.balance)}</td>
                        <td style={{ ...tdStyle, textAlign: 'right', color: it.overdue_days > 0 ? '#dc2626' : '#6b7280' }}>{it.overdue_days}</td>
                        <td style={{ ...tdStyle, textAlign: 'right' }}>{it.chargeable_days}</td>
                        <td style={{ ...tdStyle, textAlign: 'right', fontWeight: 600, color: '#6B3FDB', fontVariantNumeric: 'tabular-nums' }}>{formatINR(it.interest)}</td>
                      </tr>
                    ))}
                    {(intData.items || []).length > 0 && (
                      <tr style={{ background: '#1e1b4b', color: '#fff', fontWeight: 700 }}>
                        <td colSpan={4} style={{ ...tdStyle, color: '#fff' }}>TOTAL</td>
                        <td style={{ ...tdStyle, color: '#fff', textAlign: 'right' }}>{formatINR(intData.summary?.total_outstanding)}</td>
                        <td colSpan={2} style={tdStyle}></td>
                        <td style={{ ...tdStyle, color: '#fff', textAlign: 'right' }}>{formatINR(intData.summary?.total_interest)}</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </>
          )}
          {!intData && !intLoading && (
            <div style={{ textAlign: 'center', padding: 60, color: '#9ca3af' }}>Set a rate and click “Calculate” to compute interest on overdue balances.</div>
          )}
        </div>
      )}

      {/* ─── Tab 10: Advanced Vouchers ───────────────────────────────────────── */}
      {activeTab === 10 && (
        <div>
          <h2 style={{ margin: '0 0 6px', fontSize: 20, fontWeight: 600, color: '#1e1b4b' }}>Advanced Vouchers</h2>
          <p style={{ margin: '0 0 20px', color: '#6b7280', fontSize: 13 }}>
            Memorandum &amp; Optional vouchers stay out of the books until converted. Recurring templates generate draft entries on a schedule.
          </p>

          {/* Memorandum / Optional */}
          <div style={{ display: 'flex', gap: 10, marginBottom: 14, alignItems: 'center' }}>
            {['memorandum', 'optional'].map(t => (
              <button key={t} onClick={() => setSpecialType(t)} style={{
                padding: '6px 14px', borderRadius: 8, border: '1px solid #e9e4ff', cursor: 'pointer', fontSize: 13, textTransform: 'capitalize',
                background: specialType === t ? '#6B3FDB' : '#fff', color: specialType === t ? '#fff' : '#374151', fontWeight: specialType === t ? 600 : 400,
              }}>{t}</button>
            ))}
            <button onClick={() => setShowJEForm(true)} style={{ ...btnSecondary, marginLeft: 'auto' }}>+ New Voucher (pick book-effect in form)</button>
          </div>

          <div style={{ ...tableWrap, marginBottom: 24 }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ background: '#f5f3ff' }}>
                  {['Entry #', 'Date', 'Description', 'Amount', 'Status', ''].map(h => <th key={h} style={thStyle}>{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {specialVouchers.length === 0 ? (
                  <tr><td colSpan={6} style={{ textAlign: 'center', padding: 32, color: '#9ca3af' }}>No {specialType} vouchers.</td></tr>
                ) : specialVouchers.map(v => (
                  <tr key={v.id} style={{ borderBottom: '1px solid #f0f0f4' }}>
                    <td style={{ ...tdStyle, color: '#6B3FDB', fontWeight: 600 }}>{v.entry_number}</td>
                    <td style={tdStyle}>{v.entry_date?.toString().slice(0, 10)}</td>
                    <td style={tdStyle}>{v.description || '—'}</td>
                    <td style={{ ...tdStyle, textAlign: 'right' }}>{formatINR(v.total_debit)}</td>
                    <td style={tdStyle}><StatusBadge status={v.status} /></td>
                    <td style={{ ...tdStyle, textAlign: 'right' }}>
                      <button onClick={() => convertVoucher(v.id)} style={btnActionGhost}>Convert to Regular</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Recurring templates */}
          <h3 style={{ margin: '0 0 12px', fontSize: 16, fontWeight: 600, color: '#1e1b4b' }}>Recurring Templates</h3>
          <div style={{ background: '#fff', border: '1px solid #e9e4ff', borderRadius: 12, padding: 16, marginBottom: 16 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, alignItems: 'end' }}>
              <div><label style={labelStyle}>Template name</label><input value={recForm.name} onChange={e => setRecForm(f => ({ ...f, name: e.target.value }))} placeholder="e.g. Monthly Rent" style={{ ...inputStyle, width: '100%' }} /></div>
              <div>
                <label style={labelStyle}>Frequency</label>
                <select value={recForm.frequency} onChange={e => setRecForm(f => ({ ...f, frequency: e.target.value }))} style={{ ...inputStyle, width: '100%' }}>
                  {['weekly', 'monthly', 'quarterly', 'yearly'].map(x => <option key={x} value={x}>{x}</option>)}
                </select>
              </div>
              <div><label style={labelStyle}>Next run</label><input type="date" value={recForm.next_run_date} onChange={e => setRecForm(f => ({ ...f, next_run_date: e.target.value }))} style={{ ...inputStyle, width: '100%' }} /></div>
              <div>
                <label style={labelStyle}>Copy lines from entry</label>
                <select value={recForm.source_entry_id} onChange={e => setRecForm(f => ({ ...f, source_entry_id: e.target.value }))} style={{ ...inputStyle, width: '100%' }}>
                  <option value="">Select source entry…</option>
                  {journalEntries.map(e => <option key={e.id} value={e.id}>{e.entry_number} — {(e.description || '').slice(0, 30)}</option>)}
                </select>
              </div>
              <button onClick={createRecurring} style={btnPrimary}>Save Template</button>
            </div>
          </div>

          <div style={tableWrap}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ background: '#f5f3ff' }}>
                  {['Name', 'Frequency', 'Next Run', 'Last Generated', 'Amount', ''].map(h => <th key={h} style={thStyle}>{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {recurring.length === 0 ? (
                  <tr><td colSpan={6} style={{ textAlign: 'center', padding: 32, color: '#9ca3af' }}>No recurring templates.</td></tr>
                ) : recurring.map(r => (
                  <tr key={r.id} style={{ borderBottom: '1px solid #f0f0f4' }}>
                    <td style={{ ...tdStyle, fontWeight: 600 }}>{r.name}</td>
                    <td style={{ ...tdStyle, textTransform: 'capitalize' }}>{r.frequency}</td>
                    <td style={tdStyle}>{r.next_run_date?.toString().slice(0, 10) || '—'}</td>
                    <td style={tdStyle}>{r.last_generated_date?.toString().slice(0, 10) || '—'}</td>
                    <td style={{ ...tdStyle, textAlign: 'right' }}>{formatINR(r.total_amount)}</td>
                    <td style={{ ...tdStyle, textAlign: 'right' }}>
                      <button onClick={() => generateRecurring(r.id)} style={{ ...btnActionGhost, color: '#16a34a', border: '1px solid #bbf7d0', marginRight: 6 }}>Generate Now</button>
                      <button onClick={() => deleteRecurring(r.id)} style={{ ...btnActionGhost, color: '#dc2626', border: '1px solid #fecaca' }}>Delete</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ─── Tab 11: Cheque Printing ─────────────────────────────────────────── */}
      {activeTab === 11 && (
        <div>
          {/* Print isolation: only the cheque/advice prints, repositioned to the page top */}
          <style>{`
            @media print {
              body * { visibility: hidden !important; }
              .cheque-print-area, .cheque-print-area * { visibility: visible !important; }
              .cheque-print-area { position: absolute; left: 0; top: 0; width: 100%; padding: 0; }
              .cheque-no-print { display: none !important; }
            }
          `}</style>
          <h2 style={{ margin: '0 0 6px', fontSize: 20, fontWeight: 600, color: '#1e1b4b' }}>Cheque Printing</h2>
          <p style={{ margin: '0 0 20px', color: '#6b7280', fontSize: 13 }}>
            Build a print-ready cheque and payment advice with the amount auto-converted to words.
          </p>

          <div style={{ background: '#fff', border: '1px solid #e9e4ff', borderRadius: 12, padding: 20, maxWidth: 620, marginBottom: 20 }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
              <div><label style={labelStyle}>Payee (Pay to) *</label><input value={cheque.payee} onChange={e => setCheque(c => ({ ...c, payee: e.target.value }))} style={{ ...inputStyle, width: '100%' }} /></div>
              <div><label style={labelStyle}>Amount (₹) *</label><input type="number" min="0" value={cheque.amount} onChange={e => setCheque(c => ({ ...c, amount: e.target.value }))} style={{ ...inputStyle, width: '100%' }} /></div>
              <div><label style={labelStyle}>Date</label><input type="date" value={cheque.date} onChange={e => setCheque(c => ({ ...c, date: e.target.value }))} style={{ ...inputStyle, width: '100%' }} /></div>
              <div><label style={labelStyle}>Bank</label><input value={cheque.bank_name} onChange={e => setCheque(c => ({ ...c, bank_name: e.target.value }))} placeholder="Optional" style={{ ...inputStyle, width: '100%' }} /></div>
              <div style={{ gridColumn: '1 / -1' }}><label style={labelStyle}>Reference</label><input value={cheque.reference} onChange={e => setCheque(c => ({ ...c, reference: e.target.value }))} placeholder="Cheque/UTR no. (optional)" style={{ ...inputStyle, width: '100%' }} /></div>
            </div>
            <div style={{ marginTop: 14 }}><button onClick={fetchChequeData} style={btnPrimary}>Build Cheque</button></div>
          </div>

          {chequeData && (
            <div className="cheque-print-area">
              {/* Cheque leaf */}
              <div style={{ border: '2px solid #1e1b4b', borderRadius: 10, padding: 20, maxWidth: 720, background: '#fff', marginBottom: 16, position: 'relative' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 18 }}>
                  <div style={{ fontWeight: 700, color: '#1e1b4b' }}>{chequeData.bank_name || 'Bank'}</div>
                  <div style={{ display: 'flex', gap: 4 }}>
                    {['D', 'D', 'M', 'M', 'Y', 'Y', 'Y', 'Y'].map((ch, i) => {
                      const v = (chequeData.date_boxes.dd + chequeData.date_boxes.mm + chequeData.date_boxes.yyyy)[i];
                      return <span key={i} style={{ border: '1px solid #9ca3af', width: 20, textAlign: 'center', fontSize: 13, fontFamily: 'monospace' }}>{v}</span>;
                    })}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', marginBottom: 14 }}>
                  <span style={{ fontSize: 12, color: '#6b7280' }}>Pay</span>
                  <span style={{ flex: 1, borderBottom: '1px solid #374151', fontWeight: 600, fontSize: 15, paddingBottom: 2 }}>{chequeData.payee}</span>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', marginBottom: 14 }}>
                  <span style={{ fontSize: 12, color: '#6b7280' }}>Rupees</span>
                  <span style={{ flex: 1, borderBottom: '1px solid #374151', fontStyle: 'italic', fontSize: 14, paddingBottom: 2 }}>{chequeData.amount_in_words}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  {chequeData.account_payee && <span style={{ fontSize: 11, color: '#6b7280', border: '1px solid #9ca3af', padding: '2px 8px', transform: 'rotate(-8deg)' }}>A/C PAYEE ONLY</span>}
                  <span style={{ border: '1px solid #374151', padding: '6px 16px', fontWeight: 700, fontSize: 16 }}>₹ {parseFloat(chequeData.amount).toLocaleString('en-IN', { minimumFractionDigits: 2 })}</span>
                </div>
              </div>

              {/* Payment advice */}
              <div style={{ border: '1px solid #e9e4ff', borderRadius: 10, padding: 20, maxWidth: 720, background: '#fff', marginBottom: 16 }}>
                <div style={{ fontWeight: 700, color: '#1e1b4b', marginBottom: 10 }}>Payment Advice</div>
                <div style={{ fontSize: 13, color: '#374151', lineHeight: 1.9 }}>
                  <div><b>Pay to:</b> {chequeData.payee}</div>
                  <div><b>Amount:</b> ₹ {parseFloat(chequeData.amount).toLocaleString('en-IN', { minimumFractionDigits: 2 })} ({chequeData.amount_in_words})</div>
                  <div><b>Date:</b> {chequeData.date}</div>
                  {chequeData.reference && <div><b>Reference:</b> {chequeData.reference}</div>}
                  {chequeData.bank_name && <div><b>Bank:</b> {chequeData.bank_name}</div>}
                </div>
              </div>

              <button className="cheque-no-print" onClick={() => window.print()} style={btnPrimary}>Print</button>
            </div>
          )}
        </div>
      )}

      {/* ─── New Journal Entry Modal ──────────────────────────────────────── */}
      {showJEForm && (
        <JournalEntryModal
          accounts={accounts}
          toast={toast}
          editEntry={editingEntry}
          onClose={() => { setShowJEForm(false); setEditingEntry(null); }}
          onSaved={() => { setShowJEForm(false); setEditingEntry(null); setShowDrawer(false); fetchJournalEntries(); if (activeTab === 10) fetchSpecial(specialType); }}
        />
      )}

      {/* ─── Entry Detail Drawer ──────────────────────────────────────────── */}
      {showDrawer && selectedEntry && (
        <EntryDrawer
          entry={selectedEntry}
          onClose={() => setShowDrawer(false)}
          onPost={() => postEntry(selectedEntry.id)}
          onReverse={() => setPendingReverseEntry(selectedEntry.id)}
          onDelete={() => setPendingDeleteEntry(selectedEntry.id)}
          onEdit={() => { setEditingEntry(selectedEntry); setShowDrawer(false); setShowJEForm(true); }}
        />
      )}
    </PageShell>
  );
}

// ─── Journal Entry Modal ───────────────────────────────────────────────────────
function JournalEntryModal({ accounts, onClose, onSaved, toast, editEntry = null }) {
  const today = localToday();
  const isEdit = !!editEntry;
  const [entryDate, setEntryDate] = useState(isEdit ? String(editEntry.entry_date || today).slice(0, 10) : today);
  const [description, setDescription] = useState(isEdit ? (editEntry.description || '') : '');
  const [refType, setRefType] = useState(isEdit ? (editEntry.reference_type || 'manual') : 'manual');
  const [refNum, setRefNum] = useState(isEdit ? String(editEntry.reference_id ?? '') : '');
  const [bookEffect, setBookEffect] = useState('regular'); // regular | memorandum | optional
  // Daily Payment Request (2 Dec 26): a voucher that pays money out of a bank /
  // cash ledger names the super-admin-approved GST / other line it pays.
  const [payLineId, setPayLineId] = useState(isEdit && editEntry.payment_request_line_id ? String(editEntry.payment_request_line_id) : '');
  const [payLines, setPayLines] = useState([]);
  useEffect(() => {
    let live = true;
    api.get('/finance/daily-payments/approved-lines', { params: { types: 'other' } })
      .then(r => { if (live) setPayLines(Array.isArray(r.data) ? r.data : []); }).catch(() => {});
    return () => { live = false; };
  }, []);
  const blankLine = { account_id: '', debit: '', credit: '', narration: '', cost_center_id: '', project_id: '' };
  const [lines, setLines] = useState(() => {
    const src = isEdit ? (editEntry.lines || []) : [];
    const mapped = src.map(l => ({
      account_id: l.account_id || '',
      debit: parseFloat(l.debit) > 0 ? String(parseFloat(l.debit)) : '',
      credit: parseFloat(l.credit) > 0 ? String(parseFloat(l.credit)) : '',
      narration: l.narration || '',
      cost_center_id: l.cost_center_id != null ? String(l.cost_center_id) : '',
      project_id: l.project_id != null ? String(l.project_id) : '',
    }));
    while (mapped.length < 2) mapped.push({ ...blankLine });
    return mapped;
  });
  const [saving, setSaving] = useState(false);
  // Cost centres and projects for the line pickers (1 Dec 26) — journal lines
  // never carried a real cost centre, so cost-centre reporting was always empty.
  const [dimOpts, setDimOpts] = useState({ cost_centers: [], projects: [] });
  useEffect(() => {
    let live = true;
    api.get('/finance/dashboard/filters').then(r => { if (live) setDimOpts(r.data || { cost_centers: [], projects: [] }); }).catch(() => {});
    return () => { live = false; };
  }, []);
  // The chart-of-accounts API returns code / name (older lists used account_code / account_name).
  const accCode = (a) => a?.code ?? a?.account_code ?? '';
  const accName = (a) => a?.name ?? a?.account_name ?? '';
  const [accSearch, setAccSearch] = useState({});
  const [showAccDrop, setShowAccDrop] = useState({});

  const totalDebit = lines.reduce((s, l) => s + (parseFloat(l.debit) || 0), 0);
  const totalCredit = lines.reduce((s, l) => s + (parseFloat(l.credit) || 0), 0);
  const diff = Math.abs(totalDebit - totalCredit);
  const balanced = diff <= 0.01;

  function updateLine(idx, field, value) {
    setLines(prev => prev.map((l, i) => i === idx ? { ...l, [field]: value } : l));
  }

  function addLine() {
    setLines(prev => [...prev, { account_id: '', debit: '', credit: '', narration: '', cost_center_id: '', project_id: '' }]);
  }

  function removeLine(idx) {
    if (lines.length <= 2) return;
    setLines(prev => prev.filter((_, i) => i !== idx));
  }

  async function save(postAfter) {
    if (postAfter && !balanced) return;
    const mappedLines = lines.filter(l => l.account_id).map(l => ({
      // chart_of_accounts.id is a UUID — parseInt() turned it into NaN or a wrong number.
      account_id: l.account_id,
      debit: parseFloat(l.debit) || 0,
      credit: parseFloat(l.credit) || 0,
      narration: l.narration,
      cost_center_id: l.cost_center_id || null,
      project_id: l.project_id ? Number(l.project_id) : null,
    }));
    setSaving(true);
    try {
      // Memorandum / Optional vouchers are saved out of the books via a separate endpoint
      if (bookEffect !== 'regular') {
        if (!balanced) { toast?.error?.('Voucher must be balanced.'); return; }
        const [res] = await Promise.allSettled([api.post('/accounting/vouchers/special', {
          entry_date: entryDate, description, status: bookEffect, lines: mappedLines,
        })]);
        if (res.status === 'fulfilled') onSaved();
        else toast?.error?.(res.reason?.response?.data?.error || 'Failed to save voucher');
        return;
      }

      if (isEdit) {
        const [res] = await Promise.allSettled([api.put(`/accounting/journal-entries/${editEntry.id}`, {
          entry_date: entryDate, description, reference_type: refType,
          reference_id: refNum.trim() || null, lines: mappedLines,
          payment_request_line_id: payLineId || null,
        })]);
        if (res.status === 'rejected') { toast?.error?.(res.reason?.response?.data?.error || 'Failed to save the changes'); return; }
        if (postAfter) {
          const [posted] = await Promise.allSettled([api.post(`/accounting/journal-entries/${editEntry.id}/post`)]);
          if (posted.status === 'rejected') toast?.info?.(posted.reason?.response?.data?.error || 'Saved. It could not be posted yet.');
        }
        onSaved();
        return;
      }

      const payload = {
        entry_date: entryDate,
        description,
        reference_type: refType,
        // reference_id is text: parseInt('INV-001') dropped every typed reference.
        reference_id: refNum.trim() || undefined,
        lines: mappedLines,
        payment_request_line_id: payLineId || undefined,
      };
      const [res] = await Promise.allSettled([api.post('/accounting/journal-entries', payload)]);
      if (res.status === 'fulfilled') {
        const entry = res.value.data;
        if (postAfter) {
          const [posted] = await Promise.allSettled([api.post(`/accounting/journal-entries/${entry.id}/post`)]);
          if (posted.status === 'rejected') {
            // Maker-checker: the person who keyed a voucher cannot post it.
            toast?.info?.(posted.reason?.response?.data?.error
              || 'Saved as draft. It could not be posted yet.');
          }
        }
        onSaved();
      } else {
        toast?.error?.(res.reason?.response?.data?.error || 'Failed to save entry');
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ background: '#fff', borderRadius: 16, width: 'min(1060px, 96vw)', maxHeight: '90vh', display: 'flex', flexDirection: 'column', boxShadow: '0 20px 60px rgba(0,0,0,0.2)' }}>
        {/* Modal header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '18px 24px', borderBottom: '1px solid #e9e4ff' }}>
          <h3 style={{ margin: 0, fontWeight: 700, color: '#1e1b4b', fontSize: 18 }}>{isEdit ? `Edit Draft ${editEntry.entry_number}` : 'New Journal Entry'}</h3>
          <button onClick={onClose} style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 22, color: '#6b7280' }}>×</button>
        </div>

        {/* Modal body */}
        <div style={{ padding: 24, overflowY: 'auto', flex: 1 }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginBottom: 20 }}>
            <div>
              <label style={labelStyle}>Entry Date *</label>
              <input type="date" value={entryDate} onChange={e => setEntryDate(e.target.value)} style={{ ...inputStyle, width: '100%' }} />
            </div>
            {!isEdit && <div>
              <label style={labelStyle}>Book Effect</label>
              <select value={bookEffect} onChange={e => setBookEffect(e.target.value)} style={{ ...inputStyle, width: '100%' }}>
                <option value="regular">Regular (affects books)</option>
                <option value="memorandum">Memorandum (out of books)</option>
                <option value="optional">Optional (out of books)</option>
              </select>
            </div>}
            {bookEffect === 'regular' && (
              <div>
                <label style={labelStyle}>Reference Type</label>
                <select value={refType} onChange={e => setRefType(e.target.value)} style={{ ...inputStyle, width: '100%' }}>
                  <option value="manual">Manual</option>
                  <option value="invoice">Invoice</option>
                  <option value="payment">Payment</option>
                  <option value="bill">Bill</option>
                </select>
              </div>
            )}
            <div style={{ gridColumn: '1 / -1' }}>
              <label style={labelStyle}>Description</label>
              <textarea value={description} onChange={e => setDescription(e.target.value)} rows={2}
                style={{ ...inputStyle, width: '100%', resize: 'vertical', fontFamily: 'inherit' }} placeholder="Entry description..." />
            </div>
            <div>
              <label style={labelStyle}>Reference #</label>
              <input value={refNum} onChange={e => setRefNum(e.target.value)} style={{ ...inputStyle, width: '100%' }} placeholder="e.g. INV-001" />
            </div>
            {bookEffect === 'regular' && (
              <div style={{ gridColumn: '1 / -1' }}>
                <label style={labelStyle}>Approved payment (Daily Payment Request) — needed when money leaves a bank or cash account</label>
                <select value={payLineId} onChange={e => setPayLineId(e.target.value)} style={{ ...inputStyle, width: '100%' }}>
                  <option value="">— Not a payment —</option>
                  {payLines.map(l => (
                    <option key={l.id} value={String(l.id)}>
                      {l.type_label}: {l.payee_name}{l.reference ? ` · ${l.reference}` : ''} — ₹{Number(l.remaining).toLocaleString('en-IN')} left
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          {/* Lines table */}
          <div style={{ border: '1px solid #e9e4ff', borderRadius: 10, overflow: 'hidden', marginBottom: 12 }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ background: '#f5f3ff' }}>
                  <th style={thStyle}>Account</th>
                  <th style={thStyle}>Narration</th>
                  <th style={thStyle}>Cost centre</th>
                  <th style={thStyle}>Project</th>
                  <th style={{ ...thStyle, textAlign: 'right' }}>Debit (₹)</th>
                  <th style={{ ...thStyle, textAlign: 'right' }}>Credit (₹)</th>
                  <th style={{ ...thStyle, width: 40 }}></th>
                </tr>
              </thead>
              <tbody>
                {lines.map((line, idx) => (
                  <tr key={idx} style={{ borderBottom: '1px solid #f0f0f4' }}>
                    <td style={{ padding: '8px 12px', width: 220, position: 'relative' }}>
                      <input
                        value={accSearch[idx] !== undefined ? accSearch[idx] : (() => { const a = accounts.find(x => String(x.id) === String(line.account_id)); return a ? `${accCode(a)} - ${accName(a)}` : ''; })()}
                        onChange={e => { setAccSearch(p => ({ ...p, [idx]: e.target.value })); setShowAccDrop(p => ({ ...p, [idx]: true })); updateLine(idx, 'account_id', ''); }}
                        onFocus={() => setShowAccDrop(p => ({ ...p, [idx]: true }))}
                        placeholder="Search account..."
                        style={{ ...inputStyle, width: '100%', fontSize: 13 }}
                      />
                      {showAccDrop[idx] && (
                        <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 200, background: '#fff', border: '1px solid #e9e4ff', borderRadius: 8, maxHeight: 180, overflowY: 'auto', boxShadow: '0 4px 12px rgba(0,0,0,0.1)' }}>
                          {accounts.filter(a => {
                            const q = (accSearch[idx] || '').toLowerCase();
                            return `${accCode(a)} ${accName(a)}`.toLowerCase().includes(q);
                          }).slice(0, 10).map(a => (
                            <div key={a.id}
                              onClick={() => {
                                updateLine(idx, 'account_id', a.id);
                                setAccSearch(p => ({ ...p, [idx]: `${accCode(a)} - ${accName(a)}` }));
                                setShowAccDrop(p => ({ ...p, [idx]: false }));
                              }}
                              style={{ padding: '7px 12px', cursor: 'pointer', fontSize: 13, borderBottom: '1px solid #f0f0f4' }}
                              onMouseEnter={e => e.currentTarget.style.background = '#f5f3ff'}
                              onMouseLeave={e => e.currentTarget.style.background = '#fff'}>
                              <span style={{ color: '#6B3FDB', fontWeight: 600 }}>{accCode(a)}</span> — {accName(a)}
                            </div>
                          ))}
                        </div>
                      )}
                    </td>
                    <td style={{ padding: '8px 12px' }}>
                      <input value={line.narration} onChange={e => updateLine(idx, 'narration', e.target.value)} placeholder="Narration" style={{ ...inputStyle, width: '100%', fontSize: 13 }} />
                    </td>
                    <td style={{ padding: '8px 12px' }}>
                      <select value={line.cost_center_id} onChange={e => updateLine(idx, 'cost_center_id', e.target.value)}
                        aria-label="Cost centre" style={{ ...inputStyle, width: 150, fontSize: 13 }}>
                        <option value="">—</option>
                        {dimOpts.cost_centers.map(c => <option key={c.id} value={c.id}>{c.name}{c.department ? ` · ${c.department}` : ''}</option>)}
                      </select>
                    </td>
                    <td style={{ padding: '8px 12px' }}>
                      <select value={line.project_id} onChange={e => updateLine(idx, 'project_id', e.target.value)}
                        aria-label="Project" style={{ ...inputStyle, width: 150, fontSize: 13 }}>
                        <option value="">—</option>
                        {dimOpts.projects.map(pr => <option key={pr.id} value={pr.id}>{pr.project_code || pr.project_name}</option>)}
                      </select>
                    </td>
                    <td style={{ padding: '8px 12px', textAlign: 'right' }}>
                      <input type="number" value={line.debit} onChange={e => updateLine(idx, 'debit', e.target.value)} placeholder="0.00" style={{ ...inputStyle, width: 110, textAlign: 'right', fontSize: 13 }} min="0" />
                    </td>
                    <td style={{ padding: '8px 12px', textAlign: 'right' }}>
                      <input type="number" value={line.credit} onChange={e => updateLine(idx, 'credit', e.target.value)} placeholder="0.00" style={{ ...inputStyle, width: 110, textAlign: 'right', fontSize: 13 }} min="0" />
                    </td>
                    <td style={{ padding: '8px 12px', textAlign: 'center' }}>
                      <button onClick={() => removeLine(idx)} style={{ background: 'none', border: 'none', color: '#dc2626', cursor: 'pointer', fontSize: 18, lineHeight: 1 }}>×</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <button onClick={addLine} style={{ ...btnSecondary, fontSize: 13, marginBottom: 16 }}>+ Add Line</button>

          {/* Summary footer */}
          <div style={{ background: '#f5f3ff', borderRadius: 10, padding: '12px 16px', display: 'flex', gap: 32, alignItems: 'center' }}>
            <div>
              <span style={{ fontSize: 12, color: '#6b7280' }}>Total Debit</span>
              <div style={{ fontWeight: 700, color: '#1e1b4b', fontSize: 15 }}>{formatINR(totalDebit)}</div>
            </div>
            <div>
              <span style={{ fontSize: 12, color: '#6b7280' }}>Total Credit</span>
              <div style={{ fontWeight: 700, color: '#1e1b4b', fontSize: 15 }}>{formatINR(totalCredit)}</div>
            </div>
            <div>
              <span style={{ fontSize: 12, color: '#6b7280' }}>Difference</span>
              <div style={{ fontWeight: 700, fontSize: 15, color: balanced ? '#16a34a' : '#dc2626' }}>
                {balanced ? '✓ Balanced' : `${formatINR(diff)} unbalanced`}
              </div>
            </div>
          </div>
        </div>

        {/* Modal footer */}
        <div style={{ padding: '16px 24px', borderTop: '1px solid #e9e4ff', display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
          <button onClick={onClose} style={btnSecondary}>Cancel</button>
          {bookEffect !== 'regular' ? (
            <button onClick={() => save(false)} disabled={saving || !balanced}
              title={!balanced ? 'Voucher must be balanced' : ''}
              style={{ ...btnPrimary, opacity: (!balanced || saving) ? 0.5 : 1, cursor: (!balanced || saving) ? 'not-allowed' : 'pointer' }}>
              {saving ? 'Saving...' : `Save ${bookEffect === 'memorandum' ? 'Memorandum' : 'Optional'} Voucher`}
            </button>
          ) : (
            <>
              <button onClick={() => save(false)} disabled={saving} style={btnSecondary}>{saving ? 'Saving...' : isEdit ? 'Save Changes' : 'Save Draft'}</button>
              <button onClick={() => save(true)} disabled={saving || !balanced}
                title={!balanced ? 'Entry must be balanced before posting' : ''}
                style={{ ...btnPrimary, opacity: (!balanced || saving) ? 0.5 : 1, cursor: (!balanced || saving) ? 'not-allowed' : 'pointer' }}>
                {saving ? 'Saving...' : 'Save & Post'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Entry Drawer ──────────────────────────────────────────────────────────────
const HISTORY_VERB = { create: 'Created', update: 'Edited', post: 'Posted', reverse: 'Reversed', delete: 'Deleted' };

/** What an edit changed: header fields and the lines, before → after. */
function historyChanges(h) {
  const b = h.before || {}, a = h.after || {};
  const out = [];
  for (const [k, label] of [['entry_date', 'Date'], ['description', 'Description'], ['total_debit', 'Total']]) {
    const bv = b[k] != null ? String(b[k]).slice(0, k === 'entry_date' ? 10 : 200) : null;
    const av = a[k] != null ? String(a[k]).slice(0, k === 'entry_date' ? 10 : 200) : null;
    if (h.action === 'update' && bv !== av) out.push(`${label}: ${bv ?? '—'} → ${av ?? '—'}`);
  }
  if (h.action === 'update') {
    const sig = (ls) => (ls || []).map(l => `${l.account_code} Dr ${Number(l.debit) || 0} Cr ${Number(l.credit) || 0}`).join('; ');
    if (sig(b.lines) !== sig(a.lines)) out.push(`Lines: ${sig(b.lines) || '—'} → ${sig(a.lines) || '—'}`);
  }
  if (h.action === 'reverse' && a.reversed_by) out.push(`Reversed by ${a.reversed_by}`);
  return out;
}

function VoucherHistory({ entryId }) {
  const [rows, setRows] = useState(null);
  useEffect(() => {
    let live = true;
    api.get(`/accounting/journal-entries/${entryId}/history`)
      .then(r => { if (live) setRows(Array.isArray(r.data) ? r.data : []); })
      .catch(() => { if (live) setRows([]); });
    return () => { live = false; };
  }, [entryId]);
  return (
    <div style={{ marginTop: 20 }}>
      <h4 style={{ margin: '0 0 8px', color: '#374151', fontSize: 14, fontWeight: 600 }}>History</h4>
      {rows == null ? <div style={{ fontSize: 13, color: '#9ca3af' }}>Loading…</div>
        : rows.length === 0 ? <div style={{ fontSize: 13, color: '#9ca3af' }}>No changes recorded for this voucher (entries made before 27 Nov 2026 were not logged per voucher).</div>
        : (
          <ol style={{ margin: 0, paddingLeft: 18, fontSize: 13, color: '#374151' }}>
            {rows.map(h => (
              <li key={h.id} style={{ marginBottom: 8 }}>
                <strong>{HISTORY_VERB[h.action] || h.action}</strong> by {h.by_name || `user #${h.user_id ?? '?'}`} · {String(h.created_at).slice(0, 16).replace('T', ' ')}
                {historyChanges(h).map((c, i) => <div key={i} style={{ color: '#6b7280', fontSize: 12.5 }}>{c}</div>)}
              </li>
            ))}
          </ol>
        )}
    </div>
  );
}

function EntryDrawer({ entry, onClose, onPost, onReverse, onDelete, onEdit }) {
  return (
    <>
      <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.3)', zIndex: 900 }} />
      <div style={{ position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%, -50%)', maxHeight: 'calc(100vh - 48px)', borderRadius: 12, overflowY: 'auto', maxWidth: 'calc(100vw - 32px)', width: 520, background: '#fff', boxShadow: '0 20px 60px rgba(0,0,0,.18)', zIndex: 950, display: 'flex', flexDirection: 'column' }}>
        {/* Drawer header */}
        <div style={{ padding: '18px 24px', borderBottom: '1px solid #e9e4ff', display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: '#f5f3ff' }}>
          <div>
            <div style={{ fontWeight: 700, color: '#6B3FDB', fontSize: 16 }}>{entry.entry_number}</div>
            <div style={{ fontSize: 13, color: '#6b7280', marginTop: 2 }}>{fmtDate(entry.entry_date)}</div>
            {entry.reversed_by_number && <div style={{ fontSize: 12, color: '#dc2626', marginTop: 2 }}>Reversed by {entry.reversed_by_number}</div>}
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <StatusBadge status={entry.status} reversed={entry.is_reversed} />
            <button onClick={onClose} style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 22, color: '#6b7280', marginLeft: 8 }}>×</button>
          </div>
        </div>

        {/* Drawer body */}
        <div style={{ flex: 1, overflowY: 'auto', padding: 24 }}>
          <div style={{ marginBottom: 16 }}>
            <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 2 }}>Description</div>
            <div style={{ fontWeight: 500, color: '#1e1b4b' }}>{entry.description || '—'}</div>
          </div>
          {entry.reference_type && (
            <div style={{ marginBottom: 16 }}>
              <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 2 }}>Reference</div>
              <div style={{ fontWeight: 500, color: '#374151', textTransform: 'capitalize' }}>{entry.reference_type} {entry.reference_id ? `#${entry.reference_id}` : ''}</div>
            </div>
          )}

          <h4 style={{ margin: '0 0 10px', color: '#374151', fontSize: 14, fontWeight: 600 }}>Journal Lines</h4>
          <div style={{ border: '1px solid #e9e4ff', borderRadius: 10, overflow: 'hidden' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ background: '#f5f3ff' }}>
                  {['Code', 'Account Name', 'Debit', 'Credit'].map(h => (
                    <th key={h} style={{ ...thStyle, fontSize: 12 }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {(entry.lines || []).map((line, i) => (
                  <tr key={i} style={{ borderBottom: '1px solid #f0f0f4' }}>
                    <td style={{ ...tdStyle, color: '#6B3FDB', fontWeight: 600, fontSize: 13 }}>{line.account_code}</td>
                    <td style={{ ...tdStyle, fontSize: 13 }}>{line.account_name}</td>
                    <td style={{ ...tdStyle, textAlign: 'right', fontSize: 13, color: '#16a34a', fontVariantNumeric: 'tabular-nums' }}>
                      {parseFloat(line.debit) > 0 ? formatINR(line.debit) : '—'}
                    </td>
                    <td style={{ ...tdStyle, textAlign: 'right', fontSize: 13, color: '#dc2626', fontVariantNumeric: 'tabular-nums' }}>
                      {parseFloat(line.credit) > 0 ? formatINR(line.credit) : '—'}
                    </td>
                  </tr>
                ))}
                <tr style={{ background: '#f5f3ff', fontWeight: 700 }}>
                  <td colSpan={2} style={{ ...tdStyle, fontSize: 13 }}>Total</td>
                  <td style={{ ...tdStyle, textAlign: 'right', fontSize: 13 }}>{formatINR(entry.total_debit)}</td>
                  <td style={{ ...tdStyle, textAlign: 'right', fontSize: 13 }}>{formatINR(entry.total_credit)}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <VoucherHistory entryId={entry.id} />
        </div>

        {/* Drawer footer */}
        <div style={{ padding: '16px 24px', borderTop: '1px solid #e9e4ff', display: 'flex', gap: 10 }}>
          {entry.status === 'draft' && (
            <button onClick={() => { onPost(); onClose(); }} style={btnPrimary}>Post Entry</button>
          )}
          {entry.status === 'draft' && !entry.reversal_of_id && (
            <button onClick={onEdit} style={btnSecondary}>Edit Draft</button>
          )}
          {entry.status === 'draft' && !entry.reversal_of_id && (
            <button onClick={onDelete} style={{ ...btnSecondary, color: '#dc2626', border: '1px solid #fecaca' }}>Delete Draft</button>
          )}
          {entry.status === 'posted' && !entry.is_reversed && !entry.reversal_pending && !entry.reversal_of_id && (
            <button onClick={() => { onReverse(); }} style={{ ...btnSecondary, color: '#dc2626', border: '1px solid #fecaca' }}>Reverse Entry</button>
          )}
          <button onClick={onClose} style={btnSecondary}>Close</button>
        </div>
      </div>
    </>
  );
}

// ─── Shared Styles ────────────────────────────────────────────────────────────
const inputStyle = {
  border: '1px solid #e9e4ff', borderRadius: 8, padding: '7px 11px', fontSize: 14,
  outline: 'none', background: '#fff', color: '#374151',
};
const thStyle = {
  padding: '10px 14px', textAlign: 'left', fontSize: 13, fontWeight: 600,
  color: '#374151', whiteSpace: 'nowrap',
};
const tdStyle = {
  padding: '10px 14px', fontSize: 14, color: '#374151',
};
const tableWrap = {
  background: '#fff', border: '1px solid #f0f0f4', borderRadius: 12, overflow: 'hidden',
};
const btnPrimary = {
  background: '#6B3FDB', color: '#fff', border: 'none', borderRadius: 8,
  padding: '9px 20px', fontWeight: 600, cursor: 'pointer', fontSize: 14,
};
const btnSecondary = {
  background: '#fff', color: '#374151', border: '1px solid #e9e4ff', borderRadius: 8,
  padding: '8px 18px', fontWeight: 500, cursor: 'pointer', fontSize: 14,
};
const btnActionGhost = {
  background: 'none', border: '1px solid #e9e4ff', color: '#6B3FDB', borderRadius: 6,
  padding: '4px 10px', fontSize: 12, cursor: 'pointer', fontWeight: 500,
};
const labelStyle = {
  display: 'block', fontSize: 12, color: '#6b7280', marginBottom: 4, fontWeight: 500,
};
const infoCard = {
  background: '#fff', border: '1px solid #e9e4ff', borderRadius: 10, padding: '10px 16px', minWidth: 140,
};
