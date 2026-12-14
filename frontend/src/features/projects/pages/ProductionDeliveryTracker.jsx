import { useState, useEffect, useCallback, useRef, Fragment } from 'react';
import {
  RefreshCw, Download, ChevronDown, ChevronRight, ArrowUp, ArrowDown, Truck,
  Plus, Pencil, FileText, HelpCircle, Activity, Clock, X, Lock,
} from 'lucide-react';
import api from '@/services/api/client';
import { fmtDate } from '@/utils/dateFormatter';
import { useAuth } from '@/context/AuthContext';
import { PageHero, PageShell } from '@/components/pulse-ui';
import VocabSelect from '@/components/core/VocabSelect';
import ProjectFormDialog from '../components/ProjectFormDialog';
import {
  PROJECT_STAGES, UNAVAILABLE, STAGE_META, projectStageOf,
} from '../shared/projectStage';

// The stage column is DERIVED by the backend from each project's lifecycle
// (shared/projectStage.js); it is displayed and filtered here, never edited.
// "Unavailable stage" selects projects with no lifecycle, so they stay findable.
const STAGE_FILTERS = [...PROJECT_STAGES, UNAVAILABLE];
// PROJECT_TYPES was the same ten-item array in three pages. `projects.project_type`
// is free text and already held a value none of the three offered, which renders as
// a blank Type and is wiped by the next save. It now comes from the project-type
// master — backend/src/modules/master/vocabularies.js.
// ⚠ deliveryTracker.routes.js keeps its own PROJECT_TYPES for validation; a type
// added here is accepted by the master but may still be rejected there.
// Product Type is now the product_lines master ("ASTRA - 415V"), loaded from
// /projects/product-lines — not the bare LV/MV/HV class it used to be. The class
// still exists as product_lines.voltage_class and legacy projects fall back to it
// (the grid's product_type column COALESCEs the two). `projects` owns product
// line and the Service Master (IPS) grid inherits it via project_id. The New /
// Edit form is the shared components/ProjectFormDialog.jsx (also used by Projects).
const PAGE_SIZES = [10, 20, 50, 100];

const STATUS_COLORS = {
  'Won':         { bg: '#dbeafe', color: '#2563eb' },
  'In Progress': { bg: '#ede9fe', color: '#6d28d9' },
  'Delivered':   { bg: '#d1fae5', color: '#16a34a' },
};

const cap = (s) => (s ? s.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) : '');

// DD/MM/YYYY — used only for the date-formatted ("Date Excel") export and PDF.
const fmtDMY = (d) => {
  if (!d) return '';
  const s = String(d).slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) { const [y, m, dd] = s.split('-'); return `${dd}/${m}/${y}`; }
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return '';
  return `${String(dt.getDate()).padStart(2, '0')}/${String(dt.getMonth() + 1).padStart(2, '0')}/${dt.getFullYear()}`;
};

// Grid columns. `key` maps to the backend SORTABLE whitelist; `sortable:false`
// columns (the expand toggle) never reach the sort query.
const COLS = [
  { key: '_expand',            label: '',                 sortable: false },
  { key: 'ipp',                label: 'IPP' },
  { key: 'ipm',                label: 'IPM' },
  { key: 'description',        label: 'Description' },
  { key: 'customer_name',      label: 'Customer' },
  { key: 'project_type',       label: 'Project Type' },
  { key: 'product_type',       label: 'Product Type' },
  { key: 'zone',               label: 'Zone' },
  { key: 'production_stage',   label: 'Stage' },
  { key: 'target_date',        label: 'Target Date' },
  { key: 'forecast_date',      label: 'Forecast Date' },
  { key: 'warranty_start_date', label: 'Warranty Start' },
  { key: 'order_won_date',     label: 'Order Won' },
  { key: 'status',             label: 'Delivery' },
];
const DATE_KEYS = new Set(['target_date', 'forecast_date', 'warranty_start_date', 'order_won_date']);
const EXPORT_COLS = COLS.filter(c => c.key !== '_expand');

const stageText = (row) => projectStageOf(row).label;

export default function ProductionDeliveryTracker({ setPage }) {
  const { hasPermission } = useAuth();
  const canAdd  = hasPermission('projects', 'add');
  const canEdit = hasPermission('projects', 'edit');
  const canViewLifecycle = hasPermission('servicedesk', 'view');

  const [rows, setRows]       = useState([]);
  const [total, setTotal]     = useState(0);
  const [loading, setLoading] = useState(true);
  const [toast, setToast]     = useState(null);

  // Pending filter (edited in the panel) vs. applied filter (used by the query).
  // The reference spec wants an explicit Load, not auto-refresh on change.
  const [pendingStages, setPendingStages] = useState([]);
  const [appliedStages, setAppliedStages] = useState([]);
  const [pendingType, setPendingType]     = useState('');
  const [appliedType, setAppliedType]     = useState('');
  const [stageOpen, setStageOpen] = useState(false);

  const [search, setSearch]   = useState('');
  const [sort, setSort]       = useState('order_won_date');
  const [dir, setDir]         = useState('desc');
  const [page, setPage_]      = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [activeRow, setActiveRow] = useState(null);   // project_id of the selected row (Edit/Activity target)
  const [expandedId, setExpandedId] = useState(null); // project_id of the row-expanded row

  // New / Edit — the one shared project form (ProjectFormDialog).
  const [drawer, setDrawer]     = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [editingStage, setEditingStage] = useState(null);   // the edited row (its derived stage is shown read-only)

  // Help + Activity modals.
  const [helpOpen, setHelpOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [activityLogs, setActivityLogs] = useState([]);
  const [activityLoading, setActivityLoading] = useState(false);
  const [activityError, setActivityError] = useState('');

  const stageBoxRef = useRef(null);

  const showToast = (msg, type = 'success') => { setToast({ msg, type }); setTimeout(() => setToast(null), 3200); };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = { page, page_size: pageSize, sort, dir };
      if (appliedStages.length) params.status = appliedStages.join(',');
      if (appliedType) params.project_type = appliedType;
      const res = await api.get('/delivery-tracker', { params });
      setRows(Array.isArray(res.data?.data) ? res.data.data : []);
      setTotal(res.data?.total ?? 0);
    } catch { setRows([]); setTotal(0); }
    finally { setLoading(false); }
  }, [appliedStages, appliedType, page, pageSize, sort, dir]);

  useEffect(() => { load(); }, [load]);


  const toggleStage = (s) =>
    setPendingStages(p => p.includes(s) ? p.filter(x => x !== s) : [...p, s]);

  const applyFilter = () => {
    setAppliedStages(pendingStages);
    setAppliedType(pendingType);
    setPage_(1);
    setStageOpen(false);
  };

  const recentUpdate = () => { setSort('recent_update'); setDir('desc'); setPage_(1); };

  const toggleSort = (col) => {
    if (!col.sortable && col.sortable !== undefined) return;
    if (col.key === '_expand') return;
    if (sort === col.key) setDir(d => d === 'asc' ? 'desc' : 'asc');
    else { setSort(col.key); setDir('asc'); }
    setPage_(1);
  };

  // Client-side search over the loaded page (server already scoped + paginated).
  const shown = rows.filter(r =>
    !search || JSON.stringify(r).toLowerCase().includes(search.toLowerCase())
  );
  const activeRowData = shown.find(r => (r.project_id ?? null) === activeRow) || null;

  // ── Exports ────────────────────────────────────────────────────────────────
  const buildCsv = (dateFmt) => {
    const header = EXPORT_COLS.map(c => c.label);
    const lines = [header.join(',')];
    shown.forEach(r => {
      const cells = EXPORT_COLS.map(c => {
        let v = r[c.key] ?? '';
        if (DATE_KEYS.has(c.key)) v = dateFmt(r[c.key]);
        else if (c.key === 'production_stage') v = stageText(r);
        const s = String(v).replace(/"/g, '""');
        return /[",\n]/.test(s) ? `"${s}"` : s;
      });
      lines.push(cells.join(','));
    });
    return lines.join('\n');
  };

  const download = (content, ext, mime) => {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ProjectMaster_${new Date().toISOString().slice(0, 10)}.${ext}`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // "Excel" — ISO dates (yyyy-mm-dd). "Date Excel" — DD/MM/YYYY formatted dates.
  const exportExcel     = () => download(buildCsv(d => (d ? String(d).slice(0, 10) : '')), 'csv', 'text/csv;charset=utf-8;');
  const exportDateExcel = () => download(buildCsv(fmtDMY), 'csv', 'text/csv;charset=utf-8;');

  const exportPdf = () => {
    const th = EXPORT_COLS.map(c => `<th>${c.label}</th>`).join('');
    const trs = shown.map(r => {
      const tds = EXPORT_COLS.map(c => {
        let v = r[c.key] ?? '';
        if (DATE_KEYS.has(c.key)) v = fmtDMY(r[c.key]);
        else if (c.key === 'production_stage') v = stageText(r);
        return `<td>${String(v).replace(/</g, '&lt;')}</td>`;
      }).join('');
      return `<tr>${tds}</tr>`;
    }).join('');
    const w = window.open('', '_blank');
    if (!w) { showToast('Allow pop-ups to export PDF', 'error'); return; }
    w.document.write(`<!doctype html><html><head><title>Project Master</title>
      <style>
        body{font-family:Arial,Helvetica,sans-serif;padding:24px;color:#1f2937}
        h1{font-size:18px;margin:0 0 4px}p{font-size:12px;color:#6b7280;margin:0 0 16px}
        table{width:100%;border-collapse:collapse;font-size:10px}
        th,td{border:1px solid #e5e7eb;padding:5px 7px;text-align:left;white-space:nowrap}
        th{background:#f3f4f6}
      </style></head><body>
      <h1>Project Master</h1>
      <p>Pursuit (IPM) &rarr; Production (IPP) &middot; ${shown.length} records &middot; ${fmtDMY(new Date())}</p>
      <table><thead><tr>${th}</tr></thead><tbody>${trs}</tbody></table>
      <script>window.onload=function(){window.print();}</script>
      </body></html>`);
    w.document.close();
  };

  // ── New / Edit (shared ProjectFormDialog) ────────────────────────────────────
  const openNew = () => { setEditingId(null); setEditingStage(null); setDrawer(true); };
  const openEdit = (row) => {
    if (!row) return;
    setEditingId(row.project_id); setEditingStage(row); setDrawer(true);
  };
  const onSaved = (_data, how) => { showToast(how === 'updated' ? 'Project updated' : 'Project created'); load(); };

  // ── Activity log ────────────────────────────────────────────────────────────
  const openActivity = async () => {
    if (!activeRowData) return;
    setActivityOpen(true);
    setActivityLoading(true);
    setActivityError('');
    setActivityLogs([]);
    try {
      const r = await api.get(`/audit/reference/${activeRow}/project`);
      const logs = Array.isArray(r.data) ? r.data : Array.isArray(r.data?.logs) ? r.data.logs : [];
      setActivityLogs(logs);
    } catch (err) {
      setActivityError(err?.response?.status === 403
        ? 'Activity log is limited to admin, HR and manager roles.'
        : (err?.response?.data?.error || 'Could not load activity.'));
    } finally { setActivityLoading(false); }
  };

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const linkStyle = { color: '#6B3FDB', fontWeight: 600, cursor: 'pointer', textDecoration: 'none' };
  const inputStyle = { padding: '7px 12px', border: '0.5px solid var(--color-border-tertiary)', borderRadius: 7, fontSize: 13, background: 'var(--color-background-secondary)', color: 'var(--color-text-primary)' };
  const toolBtn = { ...inputStyle, display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', color: 'var(--color-text-secondary)' };
  const primaryBtn = { padding: '7px 16px', border: 'none', borderRadius: 7, background: '#6B3FDB', color: '#fff', cursor: 'pointer', fontWeight: 600, fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 };
  const disBtn = (base) => ({ ...base, opacity: 0.45, cursor: 'not-allowed' });


  return (
    <PageShell dock={
      <PageHero
        icon={Truck}
        eyebrow="Projects"
        title="Project Master"
        subtitle="Pursuit (IPM) to production (IPP) — single source of truth for the delivery record"
        actions={<>
          {canAdd
          ? <button className="plh-cta plh-cta--ghost" onClick={openNew}><Plus size={14} /> New</button>
          : <button className="plh-cta plh-cta--ghost" disabled title="You don't have permission to create projects"><Lock size={13} /> New</button>}
          {canEdit
          ? <button className="plh-cta plh-cta--ghost" onClick={() => openEdit(activeRowData)} disabled={!activeRowData} title={activeRowData ? 'Edit selected project' : 'Select a row to edit'}><Pencil size={14} /> Edit</button>
          : <button className="plh-cta plh-cta--ghost" disabled title="You don't have permission to edit projects"><Lock size={13} /> Edit</button>}
          <button className="plh-cta plh-cta--ghost" onClick={openActivity} disabled={!activeRowData} title={activeRowData ? 'View activity log' : 'Select a row to view activity'}><Activity size={14} /> Activity</button>
          <button className="plh-cta" onClick={() => setHelpOpen(true)} title="Help"><HelpCircle size={14} /> Help</button>
        </>}
      />
    }>
      <style>{`@keyframes pulse { 0%,100%{opacity:1} 50%{opacity:0.4} } @keyframes spin { to { transform: rotate(360deg); } }`}</style>

      {toast && (
        <div style={{ position: 'fixed', top: 18, right: 18, zIndex: 60, padding: '10px 16px', borderRadius: 8, fontSize: 13, fontWeight: 600, color: '#fff', boxShadow: '0 6px 20px rgba(0,0,0,0.16)', background: toast.type === 'error' ? '#dc2626' : '#16a34a' }}>
          {toast.msg}
        </div>
      )}


      {/* Filter panel */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12, flexWrap: 'wrap' }}>
        {/* Status multi-select */}
        <div ref={stageBoxRef} style={{ position: 'relative' }}>
          <button onClick={() => setStageOpen(o => !o)} style={{ ...inputStyle, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', minWidth: 150 }}>
            <span style={{ flex: 1, textAlign: 'left' }}>{pendingStages.length ? `${pendingStages.length} selected` : 'All Stages'}</span>
            <ChevronDown size={14} />
          </button>
          {stageOpen && (
            <div style={{ position: 'absolute', top: '100%', left: 0, marginTop: 4, background: 'var(--color-background-primary)', border: '0.5px solid var(--color-border-tertiary)', borderRadius: 8, boxShadow: '0 8px 24px rgba(0,0,0,0.12)', zIndex: 30, minWidth: 190, padding: 6 }}>
              {STAGE_FILTERS.map(s => (
                <label key={s} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', fontSize: 13, cursor: 'pointer', borderRadius: 6, color: 'var(--color-text-primary)' }}>
                  <input type="checkbox" checked={pendingStages.includes(s)} onChange={() => toggleStage(s)} />
                  {STAGE_META[s].label}
                </label>
              ))}
              {pendingStages.length > 0 && (
                <button onClick={() => setPendingStages([])} style={{ width: '100%', marginTop: 4, padding: '5px 0', border: 'none', background: 'none', color: 'var(--color-text-secondary)', fontSize: 12, cursor: 'pointer' }}>Clear</button>
              )}
            </div>
          )}
        </div>

        {/* Project type */}
        <VocabSelect vocab="project-types" allowAdd={false} value={pendingType}
          onChange={v => setPendingType(v)} placeholder="All Project Types"
          selectStyle={{ ...inputStyle, cursor: 'pointer' }} />

        <button onClick={applyFilter} style={{ ...primaryBtn, padding: '7px 18px' }}>Load</button>
        <button onClick={recentUpdate} title="Sort by most recently updated" style={toolBtn}><Clock size={14} /> Recent Update</button>

        <div style={{ flex: 1 }} />

        {/* Grid toolbar */}
        <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search…" style={{ ...inputStyle, width: 150 }} />
        <select value={pageSize} onChange={e => { setPageSize(Number(e.target.value)); setPage_(1); }} style={inputStyle}>
          {PAGE_SIZES.map(n => <option key={n} value={n}>{n} / page</option>)}
        </select>
        <button onClick={exportDateExcel} title="Export with DD/MM/YYYY dates" style={toolBtn}><Download size={14} /> Date Excel</button>
        <button onClick={exportExcel} title="Export to Excel (CSV)" style={toolBtn}><Download size={14} /> Excel</button>
        <button onClick={exportPdf} title="Export to PDF" style={toolBtn}><FileText size={14} /> PDF</button>
        <button onClick={load} title="Refresh" style={toolBtn}><RefreshCw size={14} /></button>
      </div>

      <div style={{ background: 'var(--color-background-primary)', border: '0.5px solid var(--color-border-tertiary)', borderRadius: 10, overflow: 'hidden' }}>
        {loading ? (
          [1, 2, 3, 4].map(i => (
            <div key={i} style={{ display: 'flex', gap: 12, padding: '12px 16px', borderBottom: '0.5px solid var(--color-border-tertiary)' }}>
              {[30, 80, 80, 140, 110, 80, 70, 70, 90, 80, 80, 80].map((w, j) => (
                <div key={j} style={{ height: 14, width: w, background: 'var(--color-background-secondary)', borderRadius: 4, animation: 'pulse 1.5s ease-in-out infinite' }} />
              ))}
            </div>
          ))
        ) : shown.length === 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '56px 24px', textAlign: 'center' }}>
            <Truck size={36} style={{ color: 'var(--color-text-secondary)', marginBottom: 12 }} />
            <p style={{ fontWeight: 500, fontSize: 15, color: 'var(--color-text-primary)', margin: '0 0 4px' }}>No projects to show</p>
            <p style={{ fontSize: 13, color: 'var(--color-text-secondary)', margin: '0 0 16px' }}>Create a project, or link one to a pursuit to see it here.</p>
            {canAdd && <button onClick={openNew} style={primaryBtn}><Plus size={14} /> New</button>}
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr style={{ background: 'var(--color-background-secondary)' }}>
                  {COLS.map(c => (
                    <th key={c.key} onClick={() => toggleSort(c)}
                      style={{ padding: '10px 12px', textAlign: 'left', fontWeight: 600, color: 'var(--color-text-secondary)', borderBottom: '0.5px solid var(--color-border-tertiary)', whiteSpace: 'nowrap', cursor: c.key === '_expand' ? 'default' : 'pointer', userSelect: 'none' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        {c.label}
                        {sort === c.key && (dir === 'asc' ? <ArrowUp size={12} /> : <ArrowDown size={12} />)}
                      </span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shown.map((r, i) => {
                  const id = r.project_id ?? i;
                  const isActive = activeRow === id;
                  const isOpen = expandedId === id;
                  const stg = projectStageOf(r);
                  const stc = STATUS_COLORS[r.status] || {};
                  return (
                    <Fragment key={id}>
                      <tr onClick={() => setActiveRow(id)}
                        style={{ borderBottom: isOpen ? 'none' : '0.5px solid var(--color-border-tertiary)', background: isActive ? 'rgba(107,63,219,0.06)' : 'transparent', cursor: 'pointer' }}>
                        <td style={{ padding: '10px 8px 10px 12px' }}>
                          <button onClick={(e) => { e.stopPropagation(); setExpandedId(isOpen ? null : id); }}
                            style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--color-text-secondary)', display: 'flex', alignItems: 'center', padding: 0 }} title={isOpen ? 'Collapse' : 'Expand'}>
                            {isOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                          </button>
                        </td>
                        <td style={{ padding: '10px 12px', whiteSpace: 'nowrap' }}>
                          {r.ipp
                            ? <a style={linkStyle} onClick={(e) => { e.stopPropagation(); setPage && setPage('ProjectDetail', { id: r.project_id }); }}>{r.ipp}</a>
                            : <span style={{ color: 'var(--color-text-secondary)' }}>—</span>}
                        </td>
                        <td style={{ padding: '10px 12px', whiteSpace: 'nowrap' }}>
                          {r.ipm
                            ? <a style={linkStyle} onClick={(e) => { e.stopPropagation(); setPage && setPage('OpportunitiesKanban', { id: r.opportunity_id }); }}>{r.ipm}</a>
                            : <span style={{ color: 'var(--color-text-secondary)' }}>—</span>}
                        </td>
                        <td style={{ padding: '10px 12px', color: 'var(--color-text-primary)', fontWeight: 500, maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={r.description || ''}>{r.description || '—'}</td>
                        <td style={{ padding: '10px 12px', color: 'var(--color-text-primary)' }}>{r.customer_name || '—'}</td>
                        <td style={{ padding: '10px 12px', color: 'var(--color-text-secondary)', whiteSpace: 'nowrap' }}>{r.project_type || '—'}</td>
                        <td style={{ padding: '10px 12px', color: 'var(--color-text-secondary)' }}>{r.product_type || '—'}</td>
                        <td style={{ padding: '10px 12px', color: 'var(--color-text-secondary)' }}>{r.zone || '—'}</td>
                        <td style={{ padding: '10px 12px' }}>
                          <span data-testid="stage-badge" title={stg.why} style={{ padding: '2px 8px', borderRadius: 10, fontSize: 11, fontWeight: 600, background: stg.bg, color: stg.color, whiteSpace: 'nowrap' }}>{stg.label}</span>
                        </td>
                        <td style={{ padding: '10px 12px', color: 'var(--color-text-secondary)', whiteSpace: 'nowrap' }}>{fmtDate(r.target_date)}</td>
                        <td style={{ padding: '10px 12px', color: 'var(--color-text-secondary)', whiteSpace: 'nowrap' }}>{fmtDate(r.forecast_date)}</td>
                        <td style={{ padding: '10px 12px', color: 'var(--color-text-secondary)', whiteSpace: 'nowrap' }}>{fmtDate(r.warranty_start_date)}</td>
                        <td style={{ padding: '10px 12px', color: 'var(--color-text-secondary)', whiteSpace: 'nowrap' }}>{fmtDate(r.order_won_date)}</td>
                        <td style={{ padding: '10px 12px' }}>
                          <span style={{ padding: '2px 8px', borderRadius: 10, fontSize: 11, fontWeight: 600, background: stc.bg, color: stc.color, whiteSpace: 'nowrap' }}>{r.status || '—'}</span>
                        </td>
                      </tr>
                      {isOpen && (
                        <tr style={{ borderBottom: '0.5px solid var(--color-border-tertiary)', background: 'var(--color-background-secondary)' }}>
                          <td colSpan={COLS.length} style={{ padding: '12px 20px' }}>
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: '10px 24px', fontSize: 12.5 }}>
                              <Detail label="Project Code" value={r.project_code} />
                              <Detail label="IPP" value={r.ipp} />
                              <Detail label="IPM (Pursuit)" value={r.ipm} />
                              <Detail label="Description" value={r.description} />
                              <Detail label="Customer" value={r.customer_name} />
                              <Detail label="Project Type" value={r.project_type} />
                              <Detail label="Product Type" value={r.product_type} />
                              <Detail label="Zone" value={r.zone} />
                              <Detail label="Stage (from lifecycle)" value={stg.label} />
                              <Detail label="Lifecycle" value={r.lifecycle_id ? `${cap(r.lifecycle_stage)} · ${cap(r.lifecycle_status)}` : 'None'} />
                              <Detail label="Target Date" value={fmtDate(r.target_date)} />
                              <Detail label="Forecast Date" value={fmtDate(r.forecast_date)} />
                              <Detail label="Warranty Start" value={fmtDate(r.warranty_start_date)} />
                              <Detail label="Order Won Date" value={fmtDate(r.order_won_date)} />
                              <Detail label="Last Updated" value={fmtDate(r.updated_at)} />
                            </div>
                            <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap', alignItems: 'center' }}>
                              {canEdit && (
                                <button onClick={(e) => { e.stopPropagation(); setActiveRow(id); openEdit(r); }} style={{ ...primaryBtn, padding: '6px 14px', fontSize: 12 }}><Pencil size={12} /> Edit this project</button>
                              )}
                              {r.lifecycle_id ? (
                                <button onClick={(e) => { e.stopPropagation(); setPage && setPage('LifecycleTracker', { lifecycleId: r.lifecycle_id }); }}
                                  disabled={!canViewLifecycle}
                                  title={canViewLifecycle ? 'Change the stage through the lifecycle' : 'Viewing lifecycles needs Service Desk view access'}
                                  style={canViewLifecycle ? { ...toolBtn, padding: '6px 14px', fontSize: 12 } : { ...toolBtn, padding: '6px 14px', fontSize: 12, opacity: 0.5, cursor: 'not-allowed' }}>Open lifecycle to change stage</button>
                              ) : (
                                <span style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>No lifecycle — the stage is unavailable until one is started.</span>
                              )}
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
        )}
      </div>

      {!loading && total > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 14, fontSize: 13, color: 'var(--color-text-secondary)' }}>
          <span>{total} records · Page {page} of {totalPages}</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button onClick={() => setPage_(p => Math.max(1, p - 1))} disabled={page === 1}
              style={{ padding: '5px 14px', border: '0.5px solid var(--color-border-tertiary)', borderRadius: 6, background: 'var(--color-background-secondary)', cursor: page === 1 ? 'default' : 'pointer', color: 'var(--color-text-secondary)', opacity: page === 1 ? 0.5 : 1, fontSize: 13 }}>Prev</button>
            <button onClick={() => setPage_(p => Math.min(totalPages, p + 1))} disabled={page === totalPages}
              style={{ padding: '5px 14px', border: '0.5px solid var(--color-border-tertiary)', borderRadius: 6, background: 'var(--color-background-secondary)', cursor: page === totalPages ? 'default' : 'pointer', color: 'var(--color-text-secondary)', opacity: page === totalPages ? 0.5 : 1, fontSize: 13 }}>Next</button>
          </div>
        </div>
      )}

      {/* New / Edit — the shared project form */}
      <ProjectFormDialog open={drawer} projectId={editingId} stageSource={editingStage}
        onClose={() => setDrawer(false)} onSaved={onSaved} />

      {/* Help modal */}
      {helpOpen && (
        <>
          <div onClick={() => setHelpOpen(false)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.3)', zIndex: 40 }} />
          <div style={{ position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%,-50%)', background: 'var(--color-background-primary)', border: '0.5px solid var(--color-border-tertiary)', borderRadius: 12, padding: 24, zIndex: 50, width: 480, maxWidth: '92vw', maxHeight: '82vh', overflowY: 'auto', boxShadow: '0 8px 32px rgba(0,0,0,0.18)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
              <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700, color: 'var(--color-text-primary)' }}>Project Master — Help</h3>
              <button onClick={() => setHelpOpen(false)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--color-text-secondary)' }}><X size={18} /></button>
            </div>
            <div style={{ fontSize: 13, color: 'var(--color-text-secondary)', lineHeight: 1.7 }}>
              <p style={{ margin: '0 0 10px' }}>This grid is the single source of truth for the production/delivery record. Each row is an <b>IPP</b> project, optionally linked back to the originating <b>IPM</b> pursuit.</p>
              <ul style={{ margin: '0 0 10px', paddingLeft: 18 }}>
                <li><b>Stage</b> multi-select (including <b>Unavailable stage</b>) + <b>Project Type</b> filter the grid; press <b>Load</b> to apply.</li>
                <li><b>Recent Update</b> orders by the most recently changed project.</li>
                <li><b>New</b> / <b>Edit</b> create and maintain the project record. Select a row first to Edit.</li>
                <li><b>Activity</b> shows the audit trail for the selected project (admin/HR/manager).</li>
                <li><b>Date Excel</b> exports with DD/MM/YYYY dates; <b>Excel</b> uses ISO dates; <b>PDF</b> prints the grid.</li>
                <li>Click the <b>chevron</b> to expand a row for the full record.</li>
              </ul>
              <p style={{ margin: 0 }}>Stages ({PROJECT_STAGES.map(s => STAGE_META[s].label).join(' → ')}) come from each project's lifecycle and cannot be edited here — open the lifecycle and advance it through its gates. A project with no lifecycle shows <b>Unavailable stage</b>.</p>
            </div>
          </div>
        </>
      )}

      {/* Activity modal */}
      {activityOpen && (
        <>
          <div onClick={() => setActivityOpen(false)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.3)', zIndex: 40 }} />
          <div style={{ position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%,-50%)', background: 'var(--color-background-primary)', border: '0.5px solid var(--color-border-tertiary)', borderRadius: 12, padding: 24, zIndex: 50, width: 520, maxWidth: '92vw', maxHeight: '82vh', overflowY: 'auto', boxShadow: '0 8px 32px rgba(0,0,0,0.18)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
              <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700, color: 'var(--color-text-primary)' }}>Activity — {activeRowData?.ipp || 'Project'}</h3>
              <button onClick={() => setActivityOpen(false)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--color-text-secondary)' }}><X size={18} /></button>
            </div>
            {activityLoading ? (
              <div style={{ textAlign: 'center', padding: '30px 0', color: 'var(--color-text-secondary)' }}><RefreshCw size={20} style={{ animation: 'spin 1s linear infinite' }} /></div>
            ) : activityError ? (
              <p style={{ fontSize: 13, color: 'var(--color-text-secondary)', margin: 0 }}>{activityError}</p>
            ) : activityLogs.length === 0 ? (
              <p style={{ fontSize: 13, color: 'var(--color-text-secondary)', margin: 0 }}>No activity recorded for this project yet.</p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {activityLogs.map((l, i) => (
                  <div key={l.id ?? i} style={{ display: 'flex', gap: 10, paddingBottom: 10, borderBottom: '0.5px solid var(--color-border-tertiary)' }}>
                    <div style={{ width: 8, height: 8, borderRadius: 4, background: '#6B3FDB', marginTop: 5, flexShrink: 0 }} />
                    <div style={{ fontSize: 12.5 }}>
                      <div style={{ fontWeight: 600, color: 'var(--color-text-primary)' }}>{cap(l.action_type || l.action || 'update')} {l.user_name ? `· ${l.user_name}` : ''}</div>
                      <div style={{ color: 'var(--color-text-secondary)' }}>{formatWhen(l.created_at || l.timestamp)}</div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </PageShell>
  );
}

function Detail({ label, value }) {
  return (
    <div>
      <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--color-text-secondary)', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: 2 }}>{label}</div>
      <div style={{ color: 'var(--color-text-primary)' }}>{value || '—'}</div>
    </div>
  );
}

function formatWhen(d) {
  if (!d) return '—';
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return String(d);
  return `${fmtDate(d)} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
}
