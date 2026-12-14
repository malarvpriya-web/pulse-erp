import { useState, useCallback, useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Search, Plus, RefreshCw, X, FolderKanban,
  Users, Calendar, ChevronRight, Lock, Pencil,
} from 'lucide-react';
import api from '@/services/api/client';
import { useAuth } from '@/context/AuthContext';
import { usePageAccess } from '@/hooks/usePageAccess';
import ReadOnlyBanner from '@/components/ReadOnlyBanner';
import { getProjects } from '../services/projectsService';
import WorkflowBadge from '@/features/_shared/WorkflowBadge';
import './Projects.css';
import { PageHero, PageShell } from '@/components/pulse-ui';
import ProjectFormDialog from '../components/ProjectFormDialog';

const STATUS_META = {
  active:    { bg: '#dcfce7', color: '#15803d', label: 'Active'    },
  planning:  { bg: '#dbeafe', color: '#1d4ed8', label: 'Planning'  },
  on_hold:   { bg: '#ede9fe', color: '#5b21b6', label: 'On Hold'   },
  completed: { bg: '#f3f4f6', color: '#6b7280', label: 'Completed' },
  cancelled: { bg: '#fee2e2', color: '#dc2626', label: 'Cancelled' },
};
const sm = s => STATUS_META[(s || '').toLowerCase()] || STATUS_META.planning;

const HEALTH = p => {
  const pct    = p.total_tasks    ? (p.completed_tasks / p.total_tasks) * 100 : 0;
  const budPct = p.budget_amount  ? (p.actual_cost / p.budget_amount) * 100   : 0;
  if (p.status === 'completed') return { label: 'Completed', color: '#10b981' };
  if (budPct > 90 || (p.end_date && new Date(p.end_date) < new Date() && pct < 100)) return { label: 'Delayed',  color: '#ef4444' };
  if (budPct > 75 || pct < 30) return { label: 'At Risk',  color: '#7c5cf0' };
  return { label: 'On Track', color: '#10b981' };
};

const fmt = n => {
  const v = parseFloat(n || 0);
  if (v >= 10000000) return `₹${(v / 10000000).toFixed(1)}Cr`;
  if (v >= 100000)   return `₹${(v / 100000).toFixed(1)}L`;
  if (v >= 1000)     return `₹${(v / 1000).toFixed(0)}K`;
  return `₹${v.toFixed(0)}`;
};

const STATUSES  = ['active', 'planning', 'on_hold', 'completed', 'cancelled'];
// PROJECT_TYPES was the same ten-item array in three pages. `projects.project_type`
// is free text and already held a value none of the three offered, which renders as
// a blank Type and is wiped by the next save. It now comes from the project-type
// master — backend/src/modules/master/vocabularies.js.
// New / Edit is the shared components/ProjectFormDialog.jsx (also Project Master),
// so both pages capture the same fields: customer from the customer list, site,
// zone, billing type, opportunity, product line and dates.

const fSel = { padding: '7px 10px', fontSize: 13, border: '1px solid #d1d5db', borderRadius: 8, background: '#fff', color: 'var(--color-text-primary)', minWidth: 140 };

export default function Projects({ setPage }) {
  // ?product_line_id=<id> narrows the list to one business line, so the CEO
  // Intelligence Business Lines table can drill into the projects behind a row.
  // Filtered SERVER-side (project.repository binds p.product_line_id) rather than
  // client-side, so the count the user sees is the real count, not "whatever the
  // unfiltered page happened to return".
  const [urlParams, setUrlParams] = useSearchParams();
  const productLineId = (urlParams.get('product_line_id') || '').trim();
  const productLineName = (urlParams.get('product_line') || '').trim();
  const { hasPermission } = useAuth();
  const { readOnly } = usePageAccess();

  const canAdd    = !readOnly && hasPermission('projects', 'add');
  const canEdit   = !readOnly && hasPermission('projects', 'edit');
  const canDelete = !readOnly && hasPermission('projects', 'delete');

  const [projects,    setProjects]    = useState([]);
  const [employees,   setEmployees]   = useState([]);
  const [loading,     setLoading]     = useState(false);
  const [wfStatuses,  setWfStatuses]  = useState({});  // { projectId: workflowObj }
  const [wfLoading,   setWfLoading]   = useState(false);
  const [search,      setSearch]      = useState('');
  const [fStatus,     setFStatus]     = useState('');
  const [fManager,    setFManager]    = useState('');
  const [fType,       setFType]       = useState('');
  const [fZone,       setFZone]       = useState('');
  const [fCustomer,   setFCustomer]   = useState('');
  const [fFrom,       setFFrom]       = useState('');
  const [fTo,         setFTo]         = useState('');
  const [options,     setOptions]     = useState({ zones: [], project_types: [] });
  const [dialog,      setDialog]      = useState(null);   // null | { id: null|number }
  const [toast,       setToast]       = useState(null);

  const isMounted = useRef(true);
  useEffect(() => {
    isMounted.current = true;
    return () => { isMounted.current = false; };
  }, []);

  const showToast = (msg, type = 'success') => {
    setToast({ msg, type });
    setTimeout(() => setToast(null), 3500);
  };

  // ---- fetch workflow statuses (batch) after projects load -----------------
  const fetchWorkflowStatuses = useCallback(async (projectList) => {
    if (!projectList.length) return;

    try {
      const ids = projectList.map(p => p.id);
      const res = await api.post('/workflows/batch-status', { module: 'Project', entity_ids: ids });
      if (!isMounted.current) return;
      setWfStatuses(res.data || {});
    } catch {
      // non-critical
    } finally {
      if (isMounted.current) setWfLoading(false);
    }
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const raw = await getProjects({
        ...(productLineId ? { product_line_id: productLineId } : {}),
        ...(fManager ? { project_manager_id: fManager } : {}),
        ...(fType ? { project_type: fType } : {}),
        ...(fZone ? { zone: fZone } : {}),
        ...((fFrom || fTo) ? { period: 'custom', from: fFrom || undefined, to: fTo || undefined } : {}),
      });
      if (!isMounted.current) return;
      const list = Array.isArray(raw) ? raw : [];
      setProjects(list);
      fetchWorkflowStatuses(list);
    } catch {
      if (!isMounted.current) return;
      setProjects([]);
    } finally {
      if (isMounted.current) setLoading(false);
    }
  }, [productLineId, fManager, fType, fZone, fFrom, fTo, fetchWorkflowStatuses]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    const handler = () => load();
    window.addEventListener('pulse:tasks-updated', handler);
    return () => window.removeEventListener('pulse:tasks-updated', handler);
  }, [load]);

  useEffect(() => {
    api.get('/projects/employees')
      .then(res => { if (isMounted.current) setEmployees(Array.isArray(res.data) ? res.data : []); })
      .catch(() => { if (isMounted.current) setEmployees([]); });
    api.get('/projects/projects/filter-options')
      .then(res => { if (isMounted.current) setOptions({ zones: res.data?.zones || [], project_types: res.data?.project_types || [] }); })
      .catch(() => {});
  }, []);

  const openDrawer = () => { if (canAdd) setDialog({ id: null }); };

  const openProject = p => {
    sessionStorage.setItem('selectedProjectId', p.id);
    sessionStorage.setItem('selectedProject', JSON.stringify(p));
    if (setPage) setPage('ProjectDetail', { id: p.id });
  };

  const displayed = projects.filter(p => {
    const q = search.toLowerCase();
    return (!q || p.project_name?.toLowerCase().includes(q) || p.project_code?.toLowerCase().includes(q)
              || p.customer_name?.toLowerCase().includes(q) || p.manager_name?.toLowerCase().includes(q))
        && (!fStatus || p.status === fStatus)
        && (!fCustomer || (p.customer_name || '') === fCustomer);
  });

  const customers = [...new Set(projects.map(p => p.customer_name).filter(Boolean))].sort();
  const anyFilter = fManager || fType || fZone || fCustomer || fFrom || fTo;
  const clearFilters = () => { setFManager(''); setFType(''); setFZone(''); setFCustomer(''); setFFrom(''); setFTo(''); };

  const counts = STATUSES.reduce((acc, s) => {
    acc[s] = projects.filter(p => p.status === s).length;
    return acc;
  }, {});

  return (
    <PageShell dock={
      <PageHero
        icon={FolderKanban}
        eyebrow="Projects"
        title="Projects"
        actions={<>
          <button className="plh-cta plh-cta--ghost" onClick={load}><RefreshCw size={14} /></button>
          {canAdd ? (
            <button className="plh-cta" onClick={openDrawer}>
              <Plus size={14} /> New Project
            </button>
          ) : (
            <button className="plh-cta" disabled
              title="You don't have permission to create projects">
              <Lock size={13} /> New Project
            </button>
          )}
        </>}
      />
    }>
      {toast && <div className={`pj-toast pj-toast-${toast.type}`}>{toast.msg}</div>}

      {readOnly && <ReadOnlyBanner />}


      {/* A filter that arrived by link, not from these controls, must say so and be
          clearable — otherwise a short list reads as missing data. */}
      {productLineId && (
        <div style={{
          display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
          padding: '8px 12px', marginBottom: 10, borderRadius: 10,
          background: '#ede9fe', border: '1px solid #ddd6fe', fontSize: 12, color: '#374151',
        }}>
          <span>
            Showing the <strong>{productLineName || `business line #${productLineId}`}</strong> business line only.
          </span>
          <button
            onClick={() => {
              const n = new URLSearchParams(urlParams);
              n.delete('product_line_id');
              n.delete('product_line');
              setUrlParams(n, { replace: true });
            }}
            style={{
              border: '1px solid #c4b5fd', background: '#fff', color: '#5b21b6',
              borderRadius: 7, padding: '3px 10px', fontSize: 11, fontWeight: 700, cursor: 'pointer',
            }}
          >Show all projects</button>
        </div>
      )}

      <div className="pj-filters">
        <div className="pj-search">
          <Search size={14} />
          <input placeholder="Search project, customer, manager…" value={search} onChange={e => setSearch(e.target.value)} />
          {search && <button onClick={() => setSearch('')}><X size={12} /></button>}
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <select aria-label="Project manager" value={fManager} onChange={e => setFManager(e.target.value)} style={fSel}>
            <option value="">All managers</option>
            {employees.map(emp => <option key={emp.id} value={emp.id}>{`${emp.first_name || ''} ${emp.last_name || ''}`.trim() || `#${emp.id}`}</option>)}
          </select>
          <select aria-label="Customer" value={fCustomer} onChange={e => setFCustomer(e.target.value)} style={fSel}>
            <option value="">All customers</option>
            {customers.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
          <select aria-label="Project type" value={fType} onChange={e => setFType(e.target.value)} style={fSel}>
            <option value="">All types</option>
            {options.project_types.map(t => <option key={t} value={t}>{t}</option>)}
          </select>
          <select aria-label="Zone" value={fZone} onChange={e => setFZone(e.target.value)} style={fSel}>
            <option value="">All zones</option>
            {options.zones.map(z => <option key={z} value={z}>{z}</option>)}
          </select>
          <label style={{ fontSize: 12, color: '#6b7280', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            Running from <input type="date" value={fFrom} onChange={e => setFFrom(e.target.value)} style={fSel} />
          </label>
          <label style={{ fontSize: 12, color: '#6b7280', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            to <input type="date" value={fTo} onChange={e => setFTo(e.target.value)} style={fSel} />
          </label>
          {anyFilter && <button className="pj-btn-outline" onClick={clearFilters}>Clear filters</button>}
        </div>
        <div className="pj-tabs">
          <button className={`pj-tab${!fStatus ? ' pj-tab-active' : ''}`} onClick={() => setFStatus('')}>
            All <span className="pj-tab-count">{projects.length}</span>
          </button>
          {STATUSES.map(s => (
            <button key={s} className={`pj-tab${fStatus === s ? ' pj-tab-active' : ''}`} onClick={() => setFStatus(s)}>
              {sm(s).label} <span className="pj-tab-count">{counts[s] || 0}</span>
            </button>
          ))}
        </div>
      </div>

      {loading ? (
        <div className="pj-loading"><div className="pj-spinner" /></div>
      ) : displayed.length === 0 ? (
        <div className="pj-empty">
          <FolderKanban size={40} color="#d1d5db" />
          <p>No projects found</p>
          {canAdd && <button className="pj-btn-primary" onClick={openDrawer}><Plus size={14} /> New Project</button>}
        </div>
      ) : (
        <div className="pj-grid">
          {displayed.map(p => {
            const s       = sm(p.status);
            const h       = HEALTH(p);
            const taskPct = p.total_tasks    ? Math.round((p.completed_tasks / p.total_tasks) * 100) : 0;
            const budPct  = p.budget_amount  ? Math.round((p.actual_cost    / p.budget_amount) * 100) : 0;
            const wf      = wfStatuses[p.id] ?? null;

            return (
              <div key={p.id} className="pj-card" onClick={() => openProject(p)}>
                <div className="pj-card-hd">
                  <div>
                    <span className="pj-code">{p.project_code}</span>
                    <h3 className="pj-name">{p.project_name}</h3>
                  </div>
                  <div className="pj-card-badges">
                    <span className="pj-badge" style={{ background: s.bg, color: s.color }}>{s.label}</span>
                    <span className="pj-health" style={{ color: h.color }}>● {h.label}</span>
                  </div>
                </div>

                <div className="pj-card-meta">
                  <span><Users size={12} /> {p.manager_name || '—'}</span>
                  {p.end_date && (
                    <span>
                      <Calendar size={12} /> {new Date(p.end_date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' })}
                    </span>
                  )}
                  {p.team_size && <span><Users size={12} /> {p.team_size} members</span>}
                </div>

                {/* ── Workflow status (shows when a workflow instance exists) ── */}
                {(wf || wfLoading) && (
                  <div style={{ margin: '8px 0 4px', borderTop: '1px solid #f3f4f6', paddingTop: 8 }}
                    onClick={e => e.stopPropagation()}>
                    <WorkflowBadge workflow={wf} loading={wfLoading} compact />
                  </div>
                )}

                <div className="pj-prog-row">
                  <div className="pj-prog-item">
                    <div className="pj-prog-lbl">
                      <span>Tasks</span>
                      <span>{p.completed_tasks || 0}/{p.total_tasks || 0}</span>
                    </div>
                    <div className="pj-track"><div className="pj-fill" style={{ width: `${taskPct}%`, background: '#6366f1' }} /></div>
                  </div>
                  <div className="pj-prog-item">
                    <div className="pj-prog-lbl">
                      <span>Budget</span>
                      <span style={{ color: budPct > 85 ? '#ef4444' : undefined }}>{fmt(p.actual_cost)} / {fmt(p.budget_amount)}</span>
                    </div>
                    <div className="pj-track"><div className="pj-fill" style={{ width: `${Math.min(budPct, 100)}%`, background: budPct > 85 ? '#ef4444' : '#10b981' }} /></div>
                  </div>
                </div>

                <div className="pj-card-ft">
                  <span className="pj-customer">{p.customer_name || '—'}</span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    {canEdit && (
                      <button className="pj-icon-btn" title="Edit project" aria-label={`Edit ${p.project_name}`}
                        onClick={e => { e.stopPropagation(); setDialog({ id: p.id }); }}><Pencil size={13} /></button>
                    )}
                    <ChevronRight size={14} color="#9ca3af" />
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <ProjectFormDialog open={!!dialog} projectId={dialog?.id ?? null}
        onClose={() => setDialog(null)}
        onSaved={(_d, how) => { showToast(how === 'updated' ? 'Project updated' : 'Project created'); load(); }} />
    </PageShell>
  );
}
