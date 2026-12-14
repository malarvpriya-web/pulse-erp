import { useState, useEffect, useCallback, useRef, useMemo, Fragment } from 'react';
import {
  RefreshCw, Plus, X, Download, Star,
  Pencil, ChevronRight, ChevronDown, ChevronUp, Inbox, Search, Contact,
} from 'lucide-react';
import api from '@/services/api/client';
import { fmtL } from '@/utils/format';
import { usePageAccess } from '@/hooks/usePageAccess';
import ReadOnlyBanner from '@/components/ReadOnlyBanner';
import './Pursuits.css';
import '@/features/marketing/marketing.css';
import { PageHero, PageShell, rowOpen } from "@/components/pulse-ui";
import OpportunityFormDialog from '../components/OpportunityFormDialog';
import useOpenRecord from '@/hooks/useOpenRecord';

// Value in whole rupees -> "12.50" lakh (bare number; the column header carries the unit).
const toLac = v => (Number(v || 0) / 100000).toFixed(2);


// Pipeline order drives the per-row stage-progress bar. Won completes it; Lost
// and Shelved are terminal off-ramps rendered as their own colour.
const STAGES = ['Prospecting', 'Qualification', 'Proposal', 'Negotiation', 'Won'];
const STAGE_META = {
  Prospecting:   { color: '#6366f1', bg: '#eef2ff' },
  Qualification: { color: '#3b82f6', bg: '#dbeafe' },
  Proposal:      { color: '#6d28d9', bg: '#ede9fe' },
  Negotiation:   { color: '#ef4444', bg: '#fee2e2' },
  Won:           { color: '#16a34a', bg: '#d1fae5' },
  Lost:          { color: '#dc2626', bg: '#fee2e2' },
  Shelved:       { color: '#6b7280', bg: '#f3f4f6' },
};
const ALL_STAGES = [...STAGES, 'Lost', 'Shelved'];

// The keys above are DISPLAY labels; `opportunities.stage` stores the canonical
// lowercase key ('proposal'). Looked up with STAGE_META[s] every row whose
// stage was stored lowercase missed the map entirely and fell through to the
// Shelved grey, while stageProgress() returned -1 → 100%: a live deal in
// Proposal drew as a grey bar at "100% through pipeline".
const stageLabel = (s) => {
  const k = String(s ?? '').trim().toLowerCase();
  return ALL_STAGES.find(m => m.toLowerCase() === k) ?? s;
};
const sm = s => STAGE_META[stageLabel(s)] || STAGE_META.Shelved;

const stageProgress = (stage) => {
  const k = String(stage ?? '').trim().toLowerCase();
  const i = STAGES.findIndex(s => s.toLowerCase() === k);
  if (i >= 0) return Math.round((i / (STAGES.length - 1)) * 100);
  return 100; // Lost / Shelved are closed
};


const fyLabel = y => `FY ${y}-${String(y + 1).slice(2)}`;
const fmtDMY = v => (v ? new Date(v).toLocaleDateString('en-GB') : '—'); // DD/MM/YYYY

// Value bands for the filter modal (min inclusive, max exclusive; rupees).
const VALUE_BANDS = [
  { key: 'all',   label: 'All',       min: null,     max: null },
  { key: '0-10',  label: '0–10 L',    min: 0,        max: 1000000 },
  { key: '10-25', label: '10–25 L',   min: 1000000,  max: 2500000 },
  { key: '25-50', label: '25–50 L',   min: 2500000,  max: 5000000 },
  { key: '50+',   label: '50 L +',    min: 5000000,  max: null },
];

const PAGE_SIZES = [10, 20, 50, 100];

export default function Pursuits() {
  const { readOnly } = usePageAccess();

  const [rows,      setRows]      = useState([]);
  const [an,        setAn]        = useState(null);
  const [employees, setEmployees] = useState([]);
  const [loading,   setLoading]   = useState(false);
  const [anError,   setAnError]   = useState(false);

  // filters
  const [fy,       setFy]       = useState(null);   // null => server picks
  const [owner,    setOwner]    = useState('');
  const [valBand,  setValBand]  = useState('all');
  // 8 Dec 26: stage / customer / campaign / close-date filters, in a visible
  // filter row (the Owner / Value / Year pop-up was the only filter).
  const [stage,    setStage]    = useState('');
  const [customer, setCustomer] = useState('');
  const [campaign, setCampaign] = useState('');
  const [closeFrom, setCloseFrom] = useState('');
  const [closeTo,   setCloseTo]   = useState('');

  // grid controls
  const [search,   setSearch]   = useState('');
  const [sort,     setSort]     = useState('id');
  const [dir,      setDir]      = useState('desc');
  const [pageSize, setPageSize] = useState(20);
  const [page,     setPage]     = useState(1);
  const [ratingMode, setRatingMode] = useState(false);
  const [expanded, setExpanded] = useState(null);

  // create/edit dialog: null | 'create' | row. The forecast panel that sat here
  // was removed 3 Dec 26 — Sales → Intelligence → Forecasts is the one forecast.
  const [dialog, setDialog] = useState(null);
  const [toast,  setToast]  = useState(null);

  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const showToast = (msg, type = 'success') => {
    setToast({ msg, type });
    setTimeout(() => setToast(null), 3000);
  };

  const band = VALUE_BANDS.find(b => b.key === valBand) || VALUE_BANDS[0];

  const gridParams = useCallback(() => {
    const p = { sort, dir };
    if (owner)          p.assigned_to = owner;
    if (band.min != null) p.value_min = band.min;
    if (band.max != null) p.value_max = band.max;
    return p;
  }, [sort, dir, owner, band]);

  const anParams = useCallback(() => {
    const p = {};
    if (fy != null)     p.fy = fy;
    if (owner)          p.assigned_to = owner;
    if (band.min != null) p.value_min = band.min;
    if (band.max != null) p.value_max = band.max;
    return p;
  }, [fy, owner, band]);

  const load = useCallback(async () => {
    setLoading(true);
    setAnError(false);
    const [gridRes, anRes, empRes] = await Promise.allSettled([
      api.get('/crm/opportunities', { params: gridParams() }),
      api.get('/crm/pursuits/analytics', { params: anParams() }),
      employees.length ? Promise.resolve({ data: employees }) : api.get('/employees'),
    ]);
    if (!mounted.current) return;

    setRows(gridRes.status === 'fulfilled' && Array.isArray(gridRes.value.data) ? gridRes.value.data : []);

    if (anRes.status === 'fulfilled') setAn(anRes.value.data || null);
    else { setAn(null); setAnError(true); }

    if (!employees.length) {
      const ed = empRes.status === 'fulfilled' ? empRes.value.data : null;
      setEmployees(Array.isArray(ed) ? ed : Array.isArray(ed?.employees) ? ed.employees : []);
    }
    setLoading(false);
  }, [gridParams, anParams]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { load(); }, [load]);
  useEffect(() => { setPage(1); }, [search, pageSize, owner, valBand, fy, sort, dir, stage, customer, campaign, closeFrom, closeTo]);


  // ── grid derived state ──────────────────────────────────────────────────────
  const selectedFy = fy ?? an?.fy ?? '';
  const fyChoices = useMemo(() => {
    const set = new Set(an?.fy_options || []);
    if (an?.current_fy) set.add(an.current_fy);
    if (fy != null) set.add(fy);
    return [...set].sort((a, b) => b - a);
  }, [an, fy]);
  const owners = an?.owners || [];

  // FY scoping of the grid is client-side (the grid endpoint isn't FY-aware).
  const inFy = (r) => {
    if (selectedFy === '' || selectedFy == null) return true;
    const startM = (an?.fiscal_year_start_month || 4) - 1;
    const d = r.created_at ? new Date(r.created_at) : null;
    if (!d) return true;
    const rowFy = d.getMonth() >= startM ? d.getFullYear() : d.getFullYear() - 1;
    return rowFy === Number(selectedFy);
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter(r => inFy(r)
      && (!stage || String(r.stage || '').toLowerCase() === stage.toLowerCase())
      && (!customer || String(r.account_id) === customer)
      && (!campaign || String(r.campaign_id) === campaign)
      && (!closeFrom || String(r.expected_closing_date || '').slice(0, 10) >= closeFrom)
      && (!closeTo || (r.expected_closing_date && String(r.expected_closing_date).slice(0, 10) <= closeTo))
      && (!q ||
      (r.opportunity_number || '').toLowerCase().includes(q) ||
      (r.opportunity_name || '').toLowerCase().includes(q) ||
      (r.company_name || '').toLowerCase().includes(q) ||
      (r.assigned_to_name || '').toLowerCase().includes(q)));
  }, [rows, search, selectedFy, stage, customer, campaign, closeFrom, closeTo]); // eslint-disable-line react-hooks/exhaustive-deps
  const customers = useMemo(() => [...new Map(rows.filter(r => r.account_id).map(r => [r.account_id, r.company_name || `#${r.account_id}`])).entries()].sort((a, b) => String(a[1]).localeCompare(String(b[1]))), [rows]);
  const campaigns = useMemo(() => [...new Map(rows.filter(r => r.campaign_id).map(r => [r.campaign_id, r.campaign_name || `#${r.campaign_id}`])).entries()], [rows]);
  const anyFilter = owner || valBand !== 'all' || fy != null || stage || customer || campaign || closeFrom || closeTo;
  const resetFilters = () => { setOwner(''); setValBand('all'); setFy(null); setStage(''); setCustomer(''); setCampaign(''); setCloseFrom(''); setCloseTo(''); };

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const paged = filtered.slice((page - 1) * pageSize, page * pageSize);

  const setSortCol = (col) => {
    if (sort === col) setDir(d => (d === 'asc' ? 'desc' : 'asc'));
    else { setSort(col); setDir('asc'); }
  };
  const toggleRating = () => {
    const next = !ratingMode;
    setRatingMode(next);
    if (next) { setSort('probability_percentage'); setDir('desc'); }
  };

  const exportExcel = async () => {
    try {
      const res = await api.get('/crm/pursuits/export', { params: gridParams(), responseType: 'blob' });
      const url = URL.createObjectURL(res.data);
      const a = document.createElement('a');
      a.href = url; a.download = `pursuits_${Date.now()}.xlsx`;
      document.body.appendChild(a); a.click(); a.remove();
      URL.revokeObjectURL(url);
    } catch { showToast('Export failed', 'error'); }
  };

  // ── form: the shared OpportunityFormDialog (was a side drawer that sent no
  // customer, so New could never save — see the dialog's header) ──────────
  const openCreate = () => setDialog('create');
  const openEdit = (r) => setDialog(r);
  // ?open=<id> opens that record (links from Marketing and other pages, 7 Dec 26).
  useOpenRecord(rows, openEdit);

  const empName = id => {
    const e = employees.find(e => String(e.id) === String(id));
    return e ? (e.name || `${e.first_name || ''} ${e.last_name || ''}`.trim()) : '';
  };

  const Th = ({ col, children, align = 'left' }) => (
    <th
      className="pu-th pu-th-sort"
      style={{ textAlign: align }}
      onClick={() => setSortCol(col)}
    >
      <span className="pu-th-inner" style={{ justifyContent: align === 'right' ? 'flex-end' : 'flex-start' }}>
        {children}
        {sort === col && (dir === 'asc' ? <ChevronUp size={12} /> : <ChevronDown size={12} />)}
      </span>
    </th>
  );

  return (
    <PageShell dock={
      <PageHero
        icon={Contact}
        eyebrow="CRM"
        title="Pipeline table"
        subtitle="Every opportunity by financial year, with value, estimate and owner"
        actions={<>
          <button className="plh-cta" onClick={load} title="Refresh"><RefreshCw size={14} /></button>
        </>}
      />
    }>
      {toast && <div className={`pu-toast pu-toast-${toast.type}`}>{toast.msg}</div>}
      {readOnly && <ReadOnlyBanner />}

      {/* ── Toolbar ── */}


      {/* Filters (8 Dec 26). The charts that sat here repeated the CRM Dashboard
          (opportunities by month / zone / status) — charts live on the Dashboard only. */}
      <div className="mk-filters">
        <label>Year<select value={selectedFy} onChange={e => setFy(e.target.value === '' ? null : Number(e.target.value))}>
          {fyChoices.map(y => <option key={y} value={y}>{fyLabel(y)}{y === an?.current_fy ? ' (current)' : ''}</option>)}
        </select></label>
        <label>Stage<select value={stage} onChange={e => setStage(e.target.value)}><option value="">All</option>{ALL_STAGES.map(st => <option key={st} value={st}>{st}</option>)}</select></label>
        <label>Owner<select value={owner} onChange={e => setOwner(e.target.value)}><option value="">All owners</option>{owners.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label>
        <label>Customer<select value={customer} onChange={e => setCustomer(e.target.value)}><option value="">All</option>{customers.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label>
        <label>Campaign<select value={campaign} onChange={e => setCampaign(e.target.value)}><option value="">All</option>{campaigns.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label>
        <label>Value<select value={valBand} onChange={e => setValBand(e.target.value)}>{VALUE_BANDS.map(b => <option key={b.key} value={b.key}>{b.label}</option>)}</select></label>
        <label>Closing from<input type="date" value={closeFrom} onChange={e => setCloseFrom(e.target.value)} /></label>
        <label>to<input type="date" value={closeTo} onChange={e => setCloseTo(e.target.value)} /></label>
        <span className="mk-spacer" />
        {anyFilter && <button type="button" className="mk-btn mk-btn--ghost mk-btn--sm" onClick={resetFilters}>Reset</button>}
      </div>

      {/* ── Data grid toolbar ── */}
      <div className="pu-grid-toolbar">
        <div className="pu-search">
          <Search size={14} />
          <input placeholder="Search ID, pursuit, customer, owner…" value={search} onChange={e => setSearch(e.target.value)} />
          {search && <button onClick={() => setSearch('')}><X size={12} /></button>}
        </div>
        <div className="pu-grid-toolbar-r">
          {!readOnly && <button className="pu-btn-primary" onClick={openCreate}><Plus size={14} /> New</button>}
          <button className={`pu-btn-outline${ratingMode ? ' pu-btn-on' : ''}`} onClick={toggleRating}><Star size={14} /> Rating</button>
          <button className="pu-btn-outline" onClick={exportExcel}><Download size={14} /> Excel</button>
          <select className="pu-select-sm" value={pageSize} onChange={e => setPageSize(Number(e.target.value))}>
            {PAGE_SIZES.map(n => <option key={n} value={n}>{n} / page</option>)}
          </select>
        </div>
      </div>

      {/* ── Data grid ── */}
      <div className="pu-table-wrap">
        <table className="pu-table">
          <thead>
            <tr>
              <th className="pu-th" style={{ width: 30 }} />
              <Th col="opportunity_number">ID</Th>
              <Th col="opportunity_name">Opportunity</Th>
              <Th col="company_name">Customer</Th>
              <Th col="expected_value" align="right">Value (Lac)</Th>
              <Th col="probability_percentage" align="right">Prob %</Th>
              <Th col="estimate_value" align="right">Estimate (Lac)</Th>
              <Th col="stage">Status</Th>
              <th className="pu-th">Held by</th>
              <Th col="follow_up_date">Follow-up</Th>
              {!readOnly && <th className="pu-th" style={{ width: 40 }} />}
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={11} className="pu-loading">Loading…</td></tr>
            ) : paged.length === 0 ? (
              <tr><td colSpan={11}><Empty title="No pursuits found" hint="Adjust filters, or add a new pursuit." /></td></tr>
            ) : paged.map(r => {
              const st = sm(r.stage);
              const prob = parseInt(r.probability_percentage) || 0;
              const stars = Math.min(5, Math.max(0, Math.round(prob / 20)));  // repeat() throws on a negative count
              const isOpen = expanded === r.id;
              return (
                <Fragment key={r.id}>
                  <tr {...rowOpen(() => openEdit(r), undefined, "pu-row")}>
                    <td className="pu-td">
                      <button className="pu-expand" onClick={() => setExpanded(isOpen ? null : r.id)} title="Quick actions">
                        {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                      </button>
                    </td>
                    <td className="pu-td">
                      <div className="pu-id">{r.opportunity_number || `IPM-${String(r.id).padStart(6, '0')}`}</div>
                      <div className="pu-progress-track" title={`${stageProgress(r.stage)}% through pipeline`}>
                        <div className="pu-progress-bar" style={{ width: `${stageProgress(r.stage)}%`, background: st.color }} />
                      </div>
                    </td>
                    <td className="pu-td pu-strong">{r.opportunity_name}</td>
                    <td className="pu-td">{r.company_name || '—'}</td>
                    <td className="pu-td pu-num pu-strong">{toLac(r.expected_value)}</td>
                    <td className="pu-td pu-num">
                      {ratingMode
                        ? <span className="pu-stars" title={`${prob}%`}>{'★'.repeat(stars)}{'☆'.repeat(5 - stars)}</span>
                        : `${prob}%`}
                    </td>
                    <td className="pu-td pu-num">{toLac(r.estimate_value)}</td>
                    <td className="pu-td"><span className="pu-badge" style={{ background: st.bg, color: st.color }}>{stageLabel(r.stage)}</span></td>
                    <td className="pu-td">{r.held_by_name || '—'}</td>
                    <td className="pu-td">{fmtDMY(r.follow_up_date)}</td>
                    {!readOnly && (
                      <td className="pu-td">
                        <button className="pu-action" title="Edit" onClick={() => openEdit(r)}><Pencil size={13} /></button>
                      </td>
                    )}
                  </tr>
                  {isOpen && (
                    <tr className="pu-row-detail">
                      <td colSpan={11}>
                        <div className="pu-detail">
                          <div><span className="pu-detail-lbl">Owner</span>{r.assigned_to_name || 'Unassigned'}</div>
                          <div><span className="pu-detail-lbl">Close date</span>{fmtDMY(r.expected_closing_date)}</div>
                          <div><span className="pu-detail-lbl">Value</span>{fmtL(r.expected_value)}</div>
                          <div><span className="pu-detail-lbl">Estimate</span>{fmtL(r.estimate_value)}</div>
                          {r.notes && <div className="pu-detail-notes"><span className="pu-detail-lbl">Notes</span>{r.notes}</div>}
                          {!readOnly && <button className="pu-btn-outline pu-detail-edit" onClick={() => openEdit(r)}><Pencil size={13} /> Edit</button>}
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      {!loading && totalPages > 1 && (
        <div className="pu-pager">
          <span>{filtered.length} records · Page {page} of {totalPages}</span>
          <div className="pu-pager-btns">
            <button disabled={page === 1} onClick={() => setPage(p => Math.max(1, p - 1))}>Prev</button>
            <button disabled={page === totalPages} onClick={() => setPage(p => Math.min(totalPages, p + 1))}>Next</button>
          </div>
        </div>
      )}

      {/* ── Create / Edit — the shared opportunity dialog (centred; one form for Board, Table, Tenders) ── */}
      {dialog && (
        <OpportunityFormDialog
          record={dialog === 'create' ? null : dialog}
          onClose={() => setDialog(null)}
          onSaved={() => { showToast(dialog === 'create' ? 'Opportunity created' : 'Opportunity updated'); load(); }}
          readOnly={readOnly}
        />
      )}
    </PageShell>
  );
}

function Empty({ title, hint }) {
  return (
    <div className="pu-empty">
      <Inbox size={28} strokeWidth={1.2} color="#d1d5db" />
      <p className="pu-empty-t">{title}</p>
      {hint && <p className="pu-empty-h">{hint}</p>}
    </div>
  );
}
