import { useState, useEffect, useCallback, useRef } from 'react';
import {
  AlertTriangle, Plus, X, CheckCircle, Clock, Filter, Search,
  RefreshCw, Flag, FolderKanban,
} from 'lucide-react';
import api from '@/services/api/client';
import { getProjectIssues, createProjectIssue, updateProjectIssue, deleteProjectIssue, getProjects, getProjectEmployees } from '../services/projectsService';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import VocabSelect from '@/components/core/VocabSelect';
import { PageHero, PageShell } from '@/components/pulse-ui';

const SEVERITY_META = {
  critical: { bg: '#ffd4d4', color: '#b91c1c', label: 'Critical' },
  high:     { bg: '#fee2e2', color: '#dc2626', label: 'High' },
  medium:   { bg: '#ede9fe', color: '#5b21b6', label: 'Medium' },
  low:      { bg: '#f3f4f6', color: '#6b7280', label: 'Low' },
};

const STATUS_META = {
  open:        { bg: '#fee2e2', color: '#dc2626', label: 'Open' },
  in_progress: { bg: '#ede9fe', color: '#5b21b6', label: 'In Progress' },
  resolved:    { bg: '#dcfce7', color: '#15803d', label: 'Resolved' },
  closed:      { bg: '#f3f4f6', color: '#6b7280', label: 'Closed' },
  wont_fix:    { bg: '#e0e7ff', color: '#4338ca', label: "Won't Fix" },
};

// Issue types were seven lowercase keys held here. `project_issues.issue_type`
// is free text and every row in it is Title Case, so NONE of the stored values
// matched an option: the Type field rendered blank on every existing issue and
// the next save rewrote it. They now come from the issue-type master, and
// MasterSelect renders a stored value absent from the master as its own option
// rather than dropping it. See backend/src/modules/master/vocabularies.js.

// The client retries a short 429 on its own; anything that reaches here has
// already outlasted that budget, so tell the user what to do rather than
// failing silently to an empty page.
function describeLoadError(err) {
  if (err?.status === 429 || err?.response?.status === 429) {
    const secs = err?.retryAfter ?? err?.response?.data?.retry_after;
    return secs
      ? `Too many requests — the server asked us to wait ${secs}s. Retry after that.`
      : 'Too many requests — please wait a moment and retry.';
  }
  return err?.response?.data?.error || 'Could not load issue data. Please retry.';
}

const empty = () => ({
  // 'General', not 'general': the master is Title Case and the route falls back
  // to lowercase 'general' only when the field is absent, which is what put two
  // spellings of the same type in the column to begin with.
  title: '', description: '', issue_type: 'General', severity: 'medium',
  priority: 'medium', assigned_to: '', due_date: '', is_blocker: false,
  root_cause: '', status: 'open', resolution: '',
});

export default function IssueManagement({ setPage, urlParams }) {
  const [projects,    setProjects]    = useState([]);
  const [selectedPid, setSelectedPid] = useState('');
  const [issues,      setIssues]      = useState([]);
  const [employees,   setEmployees]   = useState([]);
  const [loading,     setLoading]     = useState(false);
  const [drawer,      setDrawer]      = useState(false);
  const [editItem,    setEditItem]    = useState(null);
  const [form,        setForm]        = useState(empty());
  const [search,      setSearch]      = useState('');
  const [statusFilter,setStatusFilter]= useState('all');
  const [sevFilter,   setSevFilter]   = useState('all');
  const [assignee,    setAssignee]    = useState('');
  const [blockersOnly,setBlockersOnly]= useState(false);
  const [formPid,     setFormPid]     = useState('');   // project for a new issue raised from "All projects"
  const [toast,       setToast]       = useState(null);
  const [pendingHandleDelete, setPendingHandleDelete] = useState(null);
  const [loadError,   setLoadError]   = useState(null);
  const isMounted = useRef(true);

  useEffect(() => {
    isMounted.current = true;
    return () => { isMounted.current = false; };
  }, []);

  const showToast = (msg, type = 'success') => {
    setToast({ msg, type });
    setTimeout(() => setToast(null), 3000);
  };

  // Reference data (project list + assignee list). allSettled, not all: an
  // unguarded Promise.all rejected the whole pair on a single 429 and left an
  // unhandled rejection in the console with nothing shown to the user.
  const loadRefs = useCallback(async () => {
    const [prjs, emps] = await Promise.allSettled([getProjects(), getProjectEmployees()]);
    if (!isMounted.current) return;
    if (prjs.status === 'fulfilled') setProjects(Array.isArray(prjs.value) ? prjs.value : []);
    if (emps.status === 'fulfilled') setEmployees(Array.isArray(emps.value) ? emps.value : []);

    const failed = [prjs, emps].find(r => r.status === 'rejected');
    if (failed) setLoadError(describeLoadError(failed.reason));
    else if (isMounted.current) setLoadError(null);
  }, []);

  useEffect(() => {
    const pid = urlParams?.id || sessionStorage.getItem('selectedProjectId');
    if (pid) setSelectedPid(String(pid));
    loadRefs();
  }, [loadRefs]); // eslint-disable-line react-hooks/exhaustive-deps

  // No project picked = every live project's issues (GET /projects/issues).
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = selectedPid
        ? await getProjectIssues(selectedPid)
        : (await api.get('/projects/issues')).data;
      if (isMounted.current) { setIssues(Array.isArray(data) ? data : []); setLoadError(null); }
    } catch (e) {
      if (isMounted.current) { setIssues([]); setLoadError(describeLoadError(e)); }
    }
    if (isMounted.current) setLoading(false);
  }, [selectedPid]);

  useEffect(() => { load(); }, [load]);

  const openCreate = () => { setEditItem(null); setForm(empty()); setFormPid(selectedPid); setDrawer(true); };
  const openEdit   = (i) => { setEditItem(i); setForm({ ...i }); setDrawer(true); };

  const handleSave = async () => {
    if (!form.title) return showToast('Issue title required', 'error');
    const targetPid = editItem ? (editItem.project_id || selectedPid) : formPid;
    if (!targetPid) return showToast('Select a project first', 'error');
    try {
      if (editItem) {
        await updateProjectIssue(editItem.id, form);
        showToast('Issue updated');
      } else {
        await createProjectIssue(targetPid, form);
        showToast('Issue created');
      }
      setDrawer(false);
      load();
    } catch (e) {
      showToast(e.response?.data?.error || 'Failed to save issue', 'error');
    }
  };

  const handleDelete = async () => {
    if (!pendingHandleDelete) return;
    const id = pendingHandleDelete;
    setPendingHandleDelete(null);
    try {
      await deleteProjectIssue(id);
      showToast('Issue deleted');
      load();
    } catch { showToast('Delete failed', 'error'); }
  };

  const handleStatusChange = async (issue, newStatus) => {
    try {
      await updateProjectIssue(issue.id, { ...issue, status: newStatus });
      setIssues(is => is.map(i => i.id === issue.id ? { ...i, status: newStatus } : i));
    } catch { showToast('Failed to update status', 'error'); }
  };

  const f = (v) => form[v];
  const sf = (k) => (e) => setForm(prev => ({ ...prev, [k]: e.target?.value ?? e }));

  const filtered = issues.filter(i => {
    const q = search.toLowerCase();
    const matchQ = !q || i.title?.toLowerCase().includes(q) || i.issue_code?.toLowerCase().includes(q)
      || i.project_name?.toLowerCase().includes(q) || i.project_code?.toLowerCase().includes(q);
    const matchS = statusFilter === 'all' || i.status === statusFilter;
    const matchV = sevFilter === 'all' || (i.severity || '').toLowerCase() === sevFilter;
    const matchA = !assignee || String(i.assigned_to || '') === assignee;
    const matchB = !blockersOnly || i.is_blocker;
    return matchQ && matchS && matchV && matchA && matchB;
  });

  const openCount    = issues.filter(i => i.status === 'open').length;
  const blockerCount = issues.filter(i => i.is_blocker).length;
  const resolvedCount= issues.filter(i => ['resolved','closed'].includes(i.status)).length;

  return (
    <PageShell dock={
      <PageHero
        icon={FolderKanban}
        eyebrow="Projects"
        title="Issue Management"
        subtitle="Track blockers, technical issues, scope deviations, and NCRs"
        actions={<>
          <button className="plh-cta plh-cta--ghost" onClick={load}>
            <RefreshCw size={14} />
          </button>
          <button className="plh-cta" onClick={openCreate}>
            <Plus size={14} /> Raise Issue
          </button>
        </>}
      />
    }>

      <ConfirmDialog
        open={!!pendingHandleDelete}
        title="Delete Issue"
        message="Delete this issue?"
        confirmLabel="Delete"
        variant="danger"
        onConfirm={handleDelete}
        onCancel={() => setPendingHandleDelete(null)}
      />
      {toast && (
        <div style={{
          position: 'fixed', top: 16, right: 16, padding: '10px 16px', borderRadius: 8, zIndex: 9999,
          background: toast.type === 'error' ? '#fef2f2' : '#f0fdf4',
          color: toast.type === 'error' ? '#dc2626' : '#15803d',
          border: `1px solid ${toast.type === 'error' ? '#fecaca' : '#bbf7d0'}`,
        }}>{toast.msg}</div>
      )}


      {loadError && (
        <div style={{
          display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16,
          padding: '10px 14px', borderRadius: 8,
          background: '#fffbeb', border: '1px solid #fde68a', color: '#92400e', fontSize: 13,
        }}>
          <AlertTriangle size={16} />
          <span style={{ flex: 1 }}>{loadError}</span>
          <button
            onClick={() => { setLoadError(null); loadRefs(); load(); }}
            style={{
              padding: '5px 12px', border: '1px solid #fcd34d', borderRadius: 6,
              background: '#fff', color: '#92400e', cursor: 'pointer', fontSize: 12, fontWeight: 600,
            }}
          >Retry</button>
        </div>
      )}

      {/* Project selector */}
      <div style={{ marginBottom: 16 }}>
        <select
          value={selectedPid}
          onChange={e => setSelectedPid(e.target.value)}
          style={{ padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: 6, minWidth: 280, background: 'var(--color-background)', color: 'var(--color-text-primary)' }}
        >
          <option value="">All projects</option>
          {projects.map(p => <option key={p.id} value={p.id}>{p.project_code} — {p.project_name}</option>)}
        </select>
      </div>

      {/* KPIs */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 12, marginBottom: 20 }}>
        {[
          { label: 'Total Issues', value: issues.length, color: '#6366f1', bg: '#eef2ff' },
          { label: 'Open', value: openCount, color: '#dc2626', bg: '#fef2f2' },
          { label: 'Blockers', value: blockerCount, color: '#6d28d9', bg: '#fff7ed' },
          { label: 'Resolved', value: resolvedCount, color: '#15803d', bg: '#f0fdf4' },
        ].map(k => (
          <div key={k.label} style={{ background: k.bg, borderRadius: 8, padding: '14px 16px', border: `1px solid ${k.color}22` }}>
            <div style={{ fontSize: 22, fontWeight: 700, color: k.color }}>{k.value}</div>
            <div style={{ fontSize: 12, color: '#6b7280' }}>{k.label}</div>
          </div>
        ))}
      </div>

      {/* Filters */}
      <div style={{ display: 'flex', gap: 8, marginBottom: 16, flexWrap: 'wrap' }}>
        <div style={{ position: 'relative', flex: 1, minWidth: 200 }}>
          <Search size={14} style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: '#9ca3af' }} />
          <input
            value={search} onChange={e => setSearch(e.target.value)}
            placeholder="Search issues…"
            style={{ width: '100%', padding: '8px 8px 8px 32px', border: '1px solid var(--color-border)', borderRadius: 6, background: 'var(--color-background)', color: 'var(--color-text-primary)' }}
          />
        </div>
        {['all', 'open', 'in_progress', 'resolved', 'closed'].map(s => (
          <button key={s} onClick={() => setStatusFilter(s)} style={{
            padding: '6px 12px', borderRadius: 20, cursor: 'pointer', fontWeight: 500, fontSize: 12,
            background: statusFilter === s ? '#dc2626' : 'var(--color-background)',
            color: statusFilter === s ? '#fff' : 'var(--color-text-secondary)',
            border: `1px solid ${statusFilter === s ? '#dc2626' : 'var(--color-border)'}`,
          }}>
            {STATUS_META[s]?.label || 'All'}
          </button>
        ))}
        <select aria-label="Severity" value={sevFilter} onChange={e => setSevFilter(e.target.value)} style={{ padding: '6px 10px', border: '1px solid var(--color-border)', borderRadius: 6, background: 'var(--color-background)', color: 'var(--color-text-primary)', fontSize: 12 }}>
          <option value="all">All severities</option>
          {Object.entries(SEVERITY_META).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
        </select>
        <select aria-label="Assignee" value={assignee} onChange={e => setAssignee(e.target.value)} style={{ padding: '6px 10px', border: '1px solid var(--color-border)', borderRadius: 6, background: 'var(--color-background)', color: 'var(--color-text-primary)', fontSize: 12 }}>
          <option value="">All assignees</option>
          {employees.map(e => <option key={e.id} value={String(e.id)}>{`${e.first_name || ''} ${e.last_name || ''}`.trim() || e.name || `#${e.id}`}</option>)}
        </select>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--color-text-secondary)' }}>
          <input type="checkbox" checked={blockersOnly} onChange={e => setBlockersOnly(e.target.checked)} /> Blockers only
        </label>
      </div>

      {/* Issue table */}
      {loading ? (
        <div style={{ textAlign: 'center', padding: 48, color: 'var(--color-text-secondary)' }}>Loading issues…</div>
      ) : filtered.length === 0 ? (
        <div style={{ textAlign: 'center', padding: 48 }}>
          <AlertTriangle size={36} style={{ color: '#9ca3af', marginBottom: 8 }} />
          <p style={{ color: '#6b7280', margin: 0 }}>No issues found</p>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {filtered.map(issue => {
            const sev = SEVERITY_META[issue.severity] || SEVERITY_META.medium;
            const sts = STATUS_META[issue.status] || STATUS_META.open;
            return (
              <div key={issue.id} style={{
                background: 'var(--color-background-secondary)',
                border: `1px solid ${issue.is_blocker ? '#fca5a5' : 'var(--color-border-tertiary)'}`,
                borderRadius: 8, padding: '14px 16px',
                borderLeft: `4px solid ${sev.color}`,
              }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
                  <div style={{ flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                      <span style={{ fontSize: 11, color: '#9ca3af', fontFamily: 'monospace' }}>{issue.issue_code}</span>
                      {!selectedPid && issue.project_code && (
                        <span style={{ fontSize: 11, color: 'var(--color-primary)', fontWeight: 600 }}>{issue.project_code} · {issue.project_name}</span>
                      )}
                      <span style={{ padding: '2px 8px', borderRadius: 12, fontSize: 11, fontWeight: 600, background: sev.bg, color: sev.color }}>
                        {sev.label}
                      </span>
                      <span style={{ padding: '2px 8px', borderRadius: 12, fontSize: 11, fontWeight: 600, background: sts.bg, color: sts.color }}>
                        {sts.label}
                      </span>
                      {issue.is_blocker && (
                        <span style={{ padding: '2px 8px', borderRadius: 12, fontSize: 11, fontWeight: 600, background: '#ffd4d4', color: '#b91c1c' }}>
                          🔴 BLOCKER
                        </span>
                      )}
                    </div>
                    <div style={{ fontWeight: 600, fontSize: 14, color: 'var(--color-text-primary)', marginBottom: 4 }}>
                      {issue.title}
                    </div>
                    {issue.description && (
                      <p style={{ fontSize: 13, color: 'var(--color-text-secondary)', margin: '0 0 6px', lineHeight: 1.4 }}>
                        {issue.description}
                      </p>
                    )}
                    <div style={{ display: 'flex', gap: 16, fontSize: 12, color: '#9ca3af', flexWrap: 'wrap' }}>
                      <span>Type: <b style={{ color: 'var(--color-text-secondary)' }}>{issue.issue_type}</b></span>
                      {issue.assigned_to_name && <span>Assigned: <b style={{ color: 'var(--color-text-secondary)' }}>{issue.assigned_to_name}</b></span>}
                      {issue.raised_by_name && <span>Raised by: <b style={{ color: 'var(--color-text-secondary)' }}>{issue.raised_by_name}</b></span>}
                      {issue.due_date && <span style={{ color: new Date(issue.due_date) < new Date() && issue.status !== 'closed' ? '#dc2626' : undefined }}>Due: <b>{new Date(issue.due_date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' })}</b></span>}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexShrink: 0 }}>
                    <select
                      value={issue.status}
                      onChange={e => handleStatusChange(issue, e.target.value)}
                      style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid var(--color-border)', fontSize: 12, background: 'var(--color-background)', color: 'var(--color-text-primary)', cursor: 'pointer' }}
                    >
                      {Object.entries(STATUS_META).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
                    </select>
                    <button onClick={() => openEdit(issue)} style={{ padding: '4px 10px', borderRadius: 6, border: '1px solid var(--color-border)', background: 'var(--color-background)', cursor: 'pointer', fontSize: 12 }}>Edit</button>
                    <button onClick={() => setPendingHandleDelete(issue.id)} style={{ padding: '4px 10px', borderRadius: 6, border: '1px solid #fecaca', background: '#fef2f2', color: '#dc2626', cursor: 'pointer', fontSize: 12 }}>Delete</button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Drawer */}
      {drawer && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}
          onClick={() => setDrawer(false)}>
          <div style={{ width: 520, background: 'var(--color-background)', maxWidth: '100%', maxHeight: 'calc(100vh - 48px)', borderRadius: 12, boxShadow: '0 20px 60px rgba(0,0,0,.18)', overflowY: 'auto', padding: 24 }}
            onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20 }}>
              <h3 style={{ margin: 0 }}>{editItem ? 'Edit Issue' : 'Raise Issue'}</h3>
              <button onClick={() => setDrawer(false)} style={{ background: 'none', border: 'none', cursor: 'pointer' }}><X size={20} /></button>
            </div>

            {!editItem && (
              <div style={{ marginBottom: 14 }}>
                <label style={{ display: 'block', fontSize: 12, fontWeight: 600, marginBottom: 4, color: 'var(--color-text-secondary)' }}>Project *</label>
                <select aria-label="Issue project" value={formPid} onChange={e => setFormPid(e.target.value)} style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: 6, background: 'var(--color-background)', color: 'var(--color-text-primary)' }}>
                  <option value="">— Select project —</option>
                  {projects.map(p => <option key={p.id} value={String(p.id)}>{p.project_code} — {p.project_name}</option>)}
                </select>
              </div>
            )}
            {[
              { label: 'Title *', key: 'title', type: 'text', placeholder: 'Describe the issue…' },
              { label: 'Description', key: 'description', type: 'textarea' },
            ].map(field => (
              <div key={field.key} style={{ marginBottom: 14 }}>
                <label style={{ display: 'block', fontSize: 12, fontWeight: 600, marginBottom: 4, color: 'var(--color-text-secondary)' }}>{field.label}</label>
                {field.type === 'textarea'
                  ? <textarea rows={3} value={f(field.key)} onChange={sf(field.key)} style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: 6, resize: 'vertical', background: 'var(--color-background)', color: 'var(--color-text-primary)' }} />
                  : <input type={field.type} value={f(field.key)} onChange={sf(field.key)} placeholder={field.placeholder} style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: 6, background: 'var(--color-background)', color: 'var(--color-text-primary)' }} />
                }
              </div>
            ))}

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginBottom: 14 }}>
              <div>
                <label style={{ display: 'block', fontSize: 12, fontWeight: 600, marginBottom: 4, color: 'var(--color-text-secondary)' }}>Issue Type</label>
                {/* sf() already accepts a bare value as well as an event, so
                    MasterSelect's onChange(value, row) needs no adapter. */}
                <VocabSelect
                  vocab="issue-types"
                  value={f('issue_type')}
                  onChange={sf('issue_type')}
                  selectStyle={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: 6, background: 'var(--color-background)', color: 'var(--color-text-primary)' }}
                />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: 12, fontWeight: 600, marginBottom: 4, color: 'var(--color-text-secondary)' }}>Severity</label>
                <select value={f('severity')} onChange={sf('severity')} style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: 6, background: 'var(--color-background)', color: 'var(--color-text-primary)' }}>
                  {['critical','high','medium','low'].map(s => <option key={s} value={s}>{SEVERITY_META[s].label}</option>)}
                </select>
              </div>
              <div>
                <label style={{ display: 'block', fontSize: 12, fontWeight: 600, marginBottom: 4, color: 'var(--color-text-secondary)' }}>Assign To</label>
                <select value={f('assigned_to')} onChange={sf('assigned_to')} style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: 6, background: 'var(--color-background)', color: 'var(--color-text-primary)' }}>
                  <option value="">— Unassigned —</option>
                  {employees.map(e => <option key={e.id} value={e.id}>{e.first_name} {e.last_name}</option>)}
                </select>
              </div>
              <div>
                <label style={{ display: 'block', fontSize: 12, fontWeight: 600, marginBottom: 4, color: 'var(--color-text-secondary)' }}>Due Date</label>
                <input type="date" value={f('due_date')} onChange={sf('due_date')} style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: 6, background: 'var(--color-background)', color: 'var(--color-text-primary)' }} />
              </div>
            </div>

            {editItem && (
              <div style={{ marginBottom: 14 }}>
                <label style={{ display: 'block', fontSize: 12, fontWeight: 600, marginBottom: 4, color: 'var(--color-text-secondary)' }}>Status</label>
                <select value={f('status')} onChange={sf('status')} style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: 6, background: 'var(--color-background)', color: 'var(--color-text-primary)' }}>
                  {Object.entries(STATUS_META).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
                </select>
              </div>
            )}

            <div style={{ marginBottom: 14 }}>
              <label style={{ display: 'block', fontSize: 12, fontWeight: 600, marginBottom: 4, color: 'var(--color-text-secondary)' }}>Root Cause</label>
              <textarea rows={2} value={f('root_cause')} onChange={sf('root_cause')} placeholder="What caused this issue?" style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: 6, resize: 'vertical', background: 'var(--color-background)', color: 'var(--color-text-primary)' }} />
            </div>

            {editItem && (
              <div style={{ marginBottom: 14 }}>
                <label style={{ display: 'block', fontSize: 12, fontWeight: 600, marginBottom: 4, color: 'var(--color-text-secondary)' }}>Resolution</label>
                <textarea rows={2} value={f('resolution')} onChange={sf('resolution')} placeholder="How was this resolved?" style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: 6, resize: 'vertical', background: 'var(--color-background)', color: 'var(--color-text-primary)' }} />
              </div>
            )}

            <div style={{ marginBottom: 16 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                <input type="checkbox" checked={f('is_blocker')} onChange={e => setForm(prev => ({ ...prev, is_blocker: e.target.checked }))} />
                <span style={{ fontSize: 13, fontWeight: 600, color: '#dc2626' }}>Mark as Blocker</span>
              </label>
            </div>

            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
              <button onClick={() => setDrawer(false)} style={{ padding: '10px 20px', border: '1px solid var(--color-border)', borderRadius: 6, background: 'var(--color-background)', cursor: 'pointer' }}>Cancel</button>
              <button onClick={handleSave} style={{ padding: '10px 20px', background: '#dc2626', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 600, cursor: 'pointer' }}>
                {editItem ? 'Update Issue' : 'Raise Issue'}
              </button>
            </div>
          </div>
        </div>
      )}
    </PageShell>
  );
}
