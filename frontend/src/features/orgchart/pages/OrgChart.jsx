// PATH: frontend/src/features/orgchart/pages/OrgChart.jsx
/**
 * Org Chart (reviewed 2026-11-26).
 *
 *   Chart  — the reporting tree (employees.reporting_manager_id, the same line
 *            approvals use). Search finds a person and opens the path to them;
 *            the department filter keeps matching people plus the managers
 *            above them, so the chain still reads.
 *   List   — the same people as a table, with manager and team size; CSV.
 *   Manage — HR only: set reporting manager, display order, show in chart
 *            (OrganizationSetup, also embedded in Company Setup).
 *
 * "Head" badges are the real department heads from HR › Department Heads.
 * The old "Assign Reporting Manager" panel and the always-open "All
 * Employees" table were removed — Manage and List replace them.
 */
import { useState, useEffect, useRef, useCallback, useMemo, lazy, Suspense } from 'react';
import {
  Users, ChevronDown, ChevronRight, RefreshCw, AlertCircle, Network, List as ListIcon,
  Settings2, Search, Crown, UserX, Building2, Download, ExternalLink, X,
} from 'lucide-react';
import api from '@/services/api/client';
import { useAuth } from '@/context/AuthContext';
import { MERGED_ROUTES } from '@/config/autoRouter';
import { canRenderPage } from '@/config/menuCatalog';
import { PageHero, PageShell, StatBand, Stat, RecordDialog, rowOpen } from '@/components/pulse-ui';
import './OrgChart.css';

const OrganizationSetup = lazy(() => import('./OrganizationSetup'));

// Mirrors backend orgchart.routes.js HR_ROLES (the write routes).
const HR_ROLES = ['admin', 'super_admin', 'hr', 'hr_manager', 'hr_exec'];

const DEPT_COLORS = [
  '#6B3FDB', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444',
  '#8b5cf6', '#ec4899', '#14b8a6', '#64748b', '#84cc16',
];

function initials(name = '') {
  return String(name).split(' ').filter(Boolean).map(w => w[0]).join('').slice(0, 2).toUpperCase() || '?';
}

const colorFor = (dept, depts) => {
  const i = depts.indexOf(dept);
  return i < 0 ? '#9ca3af' : DEPT_COLORS[i % DEPT_COLORS.length];
};

const matchesQuery = (p, q) => !q || [p.name, p.designation, p.department, p.employee_code, p.email]
  .some(v => String(v || '').toLowerCase().includes(q));

/** Keep nodes that match `keep`, plus every ancestor of a match. */
function pruneTree(nodes, keep) {
  const out = [];
  for (const n of nodes) {
    const kids = pruneTree(n.children || [], keep);
    if (keep(n) || kids.length) out.push({ ...n, children: kids });
  }
  return out;
}

function collectIds(nodes, ids = new Set()) {
  nodes.forEach(n => { ids.add(n.id); collectIds(n.children || [], ids); });
  return ids;
}

function idsUpToDepth(nodes, maxDepth, depth = 0, ids = new Set()) {
  if (depth >= maxDepth) return ids;
  nodes.forEach(n => { ids.add(n.id); idsUpToDepth(n.children || [], maxDepth, depth + 1, ids); });
  return ids;
}

/** Ids of every ancestor of each node that satisfies `hit`. */
function ancestorsOf(nodes, hit, trail = [], out = new Set()) {
  for (const n of nodes) {
    if (hit(n)) trail.forEach(id => out.add(id));
    ancestorsOf(n.children || [], hit, [...trail, n.id], out);
  }
  return out;
}

function Avatar({ person, color, size = 34 }) {
  return person.photo
    ? <img src={person.photo} alt="" className="org-avatar" style={{ width: size, height: size, background: color }} />
    : <span className="org-avatar" style={{ width: size, height: size, background: color, fontSize: size < 30 ? 10 : 12 }}>{initials(person.name)}</span>;
}

function OrgNode({ node, depth, ctx }) {
  const { depts, expanded, toggle, open, highlight, meId, teamSize } = ctx;
  const kids = node.children || [];
  const isOpen = expanded.has(node.id);
  const color = colorFor(node.department, depts);
  const isHead = node.heads_departments?.length > 0;
  const total = teamSize.get(node.id) || 0;

  return (
    <li className="org-node-wrap">
      <div
        id={`org-node-${node.id}`}
        {...rowOpen(
          () => open(node),
          { '--nd': color },
          `org-node-card${highlight.has(node.id) ? ' is-hit' : ''}${String(node.id) === String(meId) ? ' is-me' : ''}${depth === 0 ? ' is-root' : ''}`,
        )}
        title="Open details"
      >
        <Avatar person={node} color={color} />
        <div className="org-node-info">
          <div className="org-node-name">
            {node.name}
            {String(node.id) === String(meId) && <span className="org-chip org-chip--me">You</span>}
          </div>
          <div className="org-node-title">{node.designation || '—'}</div>
          <div className="org-node-dept">
            {node.department || 'No department'}
            {isHead && (
              <span className="org-chip org-chip--head" title={`Head of ${node.heads_departments.join(', ')}`}>
                <Crown size={10} /> Head{node.heads_departments.length > 1 ? ` ×${node.heads_departments.length}` : ''}
              </span>
            )}
          </div>
        </div>
        {kids.length > 0 && (
          <button
            type="button"
            className="org-node-toggle"
            onClick={() => toggle(node.id)}
            aria-expanded={isOpen}
            aria-label={`${isOpen ? 'Collapse' : 'Expand'} ${node.name}'s team`}
            title={`${kids.length} direct · ${total} in team`}
          >
            {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            <span>{kids.length}{total > kids.length ? ` / ${total}` : ''}</span>
          </button>
        )}
      </div>
      {kids.length > 0 && isOpen && (
        <ul className="org-children">
          {kids.map(c => <OrgNode key={c.id} node={c} depth={depth + 1} ctx={ctx} />)}
        </ul>
      )}
    </li>
  );
}

function toCsv(rows) {
  const head = ['Employee ID', 'Name', 'Designation', 'Department', 'Reporting Manager', 'Direct Reports', 'Heads Departments', 'Email', 'Status'];
  const esc = v => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [head, ...rows.map(r => [r.employee_code, r.name, r.designation, r.department, r.manager_name, r.direct, (r.heads_departments || []).join('; '), r.email, r.status])]
    .map(r => r.map(esc).join(',')).join('\n');
}

export default function OrgChart({ setPage, setSelectedEmployee }) {
  const { user, role, hasAnyRole, hasPermission, menuAccess } = useAuth();
  const canEdit = hasAnyRole(...HR_ROLES);
  const meId = user?.employee_id ?? user?.employeeId ?? null;

  const [tab, setTab]           = useState('chart');
  const [tree, setTree]         = useState([]);
  const [people, setPeople]     = useState([]);
  const [loading, setLoading]   = useState(false);
  const [error, setError]       = useState(null);
  const [expanded, setExpanded] = useState(new Set());
  const [dept, setDept]         = useState('');
  const [query, setQuery]       = useState('');
  const [openId, setOpenId]     = useState(null);
  const [onlyNoMgr, setOnlyNoMgr] = useState(false);

  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [treeRes, flatRes] = await Promise.all([
        api.get('/orgchart/auto-tree'),
        api.get('/orgchart/hierarchy'),
      ]);
      if (!mounted.current) return;
      const t = treeRes.data?.data || [];
      setTree(t);
      setPeople(Array.isArray(flatRes.data) ? flatRes.data : []);
      setExpanded(idsUpToDepth(t, 2));
    } catch (err) {
      if (mounted.current) setError(err?.response?.data?.error || err.message || 'Failed to load org chart');
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const depts = useMemo(
    () => [...new Set(people.map(p => p.department).filter(Boolean))].sort(),
    [people],
  );
  const byId = useMemo(() => new Map(people.map(p => [String(p.id), p])), [people]);
  const directOf = useMemo(() => {
    const m = new Map();
    people.forEach(p => {
      if (p.manager_id == null) return;
      const k = String(p.manager_id);
      m.set(k, [...(m.get(k) || []), p]);
    });
    return m;
  }, [people]);
  // Whole team size (all levels) per node of the drawn tree.
  const teamSize = useMemo(() => {
    const m = new Map();
    const walk = n => { const s = (n.children || []).reduce((a, c) => a + 1 + walk(c), 0); m.set(n.id, s); return s; };
    tree.forEach(walk);
    return m;
  }, [tree]);

  // Same gate Layout applies to the EmployeeProfile route, so the button never
  // leads to Access Denied (most roles may see the chart but not profiles).
  const canOpenProfile = useMemo(
    () => !!setPage && canRenderPage(role, 'EmployeeProfile', {
      route: MERGED_ROUTES.EmployeeProfile, menuAccess, hasPermission,
      hasDirectReports: meId != null && directOf.has(String(meId)), employeeLinked: meId != null,
    }),
    [role, menuAccess, hasPermission, setPage, meId, directOf],
  );

  const q = query.trim().toLowerCase();
  const visibleTree = useMemo(() => {
    let t = tree;
    if (dept) t = pruneTree(t, n => (n.department || '') === dept);
    if (q)    t = pruneTree(t, n => matchesQuery(n, q));
    return t;
  }, [tree, dept, q]);

  const highlight = useMemo(() => {
    if (!q && !dept) return new Set();
    const s = new Set();
    const walk = ns => ns.forEach(n => {
      if ((!dept || (n.department || '') === dept) && matchesQuery(n, q)) s.add(n.id);
      walk(n.children || []);
    });
    walk(visibleTree);
    return s;
  }, [visibleTree, q, dept]);

  // Searching / filtering opens the path down to every match.
  useEffect(() => {
    if (!q && !dept) return;
    setExpanded(prev => new Set([...prev, ...ancestorsOf(visibleTree, n => highlight.has(n.id))]));
  }, [visibleTree, highlight, q, dept]);

  // Scroll the first match into view.
  useEffect(() => {
    if (!q || tab !== 'chart') return;
    const first = [...highlight][0];
    if (first == null) return;
    const t = setTimeout(() => document.getElementById(`org-node-${first}`)?.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' }), 60);
    return () => clearTimeout(t);
  }, [highlight, q, tab]);

  const toggle = useCallback(id => setExpanded(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  }), []);

  const noManager = useMemo(() => people.filter(p => p.manager_id == null), [people]);
  const headCount = useMemo(() => people.filter(p => p.heads_departments?.length).length, [people]);
  const hiddenCount = useMemo(() => people.filter(p => !p.show_in_chart).length, [people]);

  const listRows = useMemo(() => people
    .filter(p => (!dept || (p.department || '') === dept) && matchesQuery(p, q) && (!onlyNoMgr || p.manager_id == null))
    .map(p => ({ ...p, direct: (directOf.get(String(p.id)) || []).length })),
  [people, dept, q, onlyNoMgr, directOf]);

  const openPerson = useCallback(p => setOpenId(p?.id ?? null), []);
  const opened = openId != null ? byId.get(String(openId)) : null;

  const goProfile = (p) => {
    const emp = { id: p.id, name: p.name, designation: p.designation, department: p.department, photo_url: p.photo };
    try {
      sessionStorage.setItem('selectedEmployeeId', String(p.id));
      sessionStorage.setItem('selectedEmployee', JSON.stringify(emp));
    } catch { /* storage blocked — the prop below still carries it */ }
    setSelectedEmployee?.(emp);
    setPage('EmployeeProfile');
  };

  const showInChart = (p) => {
    setOpenId(null);
    setTab('chart');
    setDept('');
    setQuery(p.name);
  };

  const exportCsv = () => {
    const blob = new Blob([toCsv(listRows)], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `org-chart-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  const tabs = [
    { id: 'chart', label: 'Chart', icon: Network },
    { id: 'list', label: 'List', icon: ListIcon },
    ...(canEdit ? [{ id: 'manage', label: 'Manage', icon: Settings2 }] : []),
  ];

  return (
    <PageShell dock={
      <PageHero
        icon={Network}
        eyebrow="Organisation"
        title="Organization Chart"
        subtitle="Who reports to whom — the same reporting line leave, attendance and timesheet approvals follow"
        actions={<>
          {tab === 'chart' && <>
            <button type="button" className="plh-cta plh-cta--ghost" onClick={() => setExpanded(collectIds(tree))}>Expand all</button>
            <button type="button" className="plh-cta plh-cta--ghost" onClick={() => setExpanded(new Set())}>Collapse all</button>
          </>}
          {tab === 'list' && (
            <button type="button" className="plh-cta plh-cta--ghost" onClick={exportCsv} disabled={!listRows.length}>
              <Download size={14} /> Export CSV
            </button>
          )}
          <button type="button" className="plh-cta" onClick={load} disabled={loading} aria-label="Refresh" title="Refresh">
            <RefreshCw size={14} className={loading ? 'org-spin' : ''} />
          </button>
        </>}
      />
    }>
      <StatBand cols={4}>
        <Stat icon={Users} label="People" value={people.length} sub={hiddenCount ? `${hiddenCount} hidden from chart` : 'current employees'} loading={loading && !people.length} />
        <Stat icon={Building2} label="Departments" value={depts.length} index={1} loading={loading && !people.length} />
        <Stat icon={Crown} label="Department heads" value={headCount} sub="from HR › Department Heads" index={2} loading={loading && !people.length} />
        <Stat
          icon={UserX}
          label="No reporting manager"
          value={noManager.length}
          sub={noManager.length > 1 ? 'only the top person should have none' : 'top of the chart'}
          warn={noManager.length > 1}
          index={3}
          loading={loading && !people.length}
          onClick={noManager.length ? () => { setTab('list'); setOnlyNoMgr(true); } : undefined}
        />
      </StatBand>

      <div className="org-tabs" role="tablist" aria-label="Org chart views">
        {tabs.map(t => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id}
            className={`org-tab${tab === t.id ? ' is-active' : ''}`} onClick={() => setTab(t.id)}>
            <t.icon size={14} /> {t.label}
          </button>
        ))}
      </div>

      {tab !== 'manage' && (
        <div className="org-toolbar">
          <label className="org-search">
            <Search size={14} aria-hidden />
            <input
              type="search"
              placeholder="Find a person — name, designation, department, ID"
              value={query}
              onChange={e => setQuery(e.target.value)}
              aria-label="Find a person"
            />
            {query && <button type="button" onClick={() => setQuery('')} aria-label="Clear search"><X size={13} /></button>}
          </label>
          <select className="org-select" value={dept} onChange={e => setDept(e.target.value)} aria-label="Department">
            <option value="">All departments</option>
            {depts.map(d => <option key={d} value={d}>{d}</option>)}
          </select>
          {tab === 'list' && (
            <label className="org-check">
              <input type="checkbox" checked={onlyNoMgr} onChange={e => setOnlyNoMgr(e.target.checked)} />
              No reporting manager only
            </label>
          )}
          {tab === 'chart' && (
            <div className="org-legend">
              {depts.map(d => (
                <button type="button" key={d} className={`org-legend-item${dept === d ? ' is-on' : ''}`} onClick={() => setDept(dept === d ? '' : d)}>
                  <span className="org-legend-dot" style={{ background: colorFor(d, depts) }} />{d}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {error && tab !== 'manage' ? (
        <div className="org-card org-state-center">
          <AlertCircle size={28} color="var(--color-danger, #dc2626)" />
          <p className="org-error">{error}</p>
          <button type="button" className="pulse-btn-primary" onClick={load}>Retry</button>
        </div>
      ) : tab === 'chart' ? (
        <div className="org-card org-tree-wrap">
          {loading && !tree.length ? (
            <div className="org-state-center"><RefreshCw size={28} className="org-spin" color="var(--color-primary, #6B3FDB)" /><p>Building hierarchy…</p></div>
          ) : visibleTree.length === 0 ? (
            <div className="org-state-center">
              <Users size={40} color="#d1d5db" />
              <p>{tree.length ? 'Nobody matches this search or department.' : 'No employees yet. Reporting lines are set on each employee record or in Manage.'}</p>
            </div>
          ) : (
            <ul className="org-root">
              {visibleTree.map(n => (
                <OrgNode key={n.id} node={n} depth={0}
                  ctx={{ depts, expanded, toggle, open: openPerson, highlight, meId, teamSize }} />
              ))}
            </ul>
          )}
        </div>
      ) : tab === 'list' ? (
        <div className="org-card org-list">
          <div className="org-table-scroll">
            <table className="org-table">
              <thead>
                <tr>
                  <th>Name</th><th>Designation</th><th>Department</th><th>Reporting manager</th><th className="num">Direct reports</th><th>Email</th>
                </tr>
              </thead>
              <tbody>
                {listRows.map(p => (
                  <tr key={p.id} {...rowOpen(() => openPerson(p))}>
                    <td>
                      <span className="org-cell-person">
                        <Avatar person={p} color={colorFor(p.department, depts)} size={26} />
                        <span>
                          <span className="org-link">{p.name}</span>
                          {p.heads_departments?.length > 0 && <span className="org-chip org-chip--head"><Crown size={10} /> Head</span>}
                          {!p.show_in_chart && <span className="org-chip">Hidden</span>}
                          <span className="org-sub">{p.employee_code}</span>
                        </span>
                      </span>
                    </td>
                    <td>{p.designation || '—'}</td>
                    <td>{p.department || '—'}</td>
                    <td>{p.manager_name || <span className="org-muted">None</span>}</td>
                    <td className="num">{p.direct || '—'}</td>
                    <td className="org-muted">{p.email || '—'}</td>
                  </tr>
                ))}
                {!listRows.length && (
                  <tr><td colSpan={6} className="org-empty">{loading ? 'Loading…' : 'Nobody matches these filters.'}</td></tr>
                )}
              </tbody>
            </table>
          </div>
          <div className="org-foot">{listRows.length === people.length ? `${people.length} people` : `${listRows.length} of ${people.length} people`}</div>
        </div>
      ) : (
        <Suspense fallback={<div className="org-card org-state-center">Loading…</div>}>
          <OrganizationSetup embedded onSaved={load} />
        </Suspense>
      )}

      {opened && (
        <RecordDialog
          title={opened.name}
          subtitle={[opened.designation, opened.department].filter(Boolean).join(' · ')}
          badge={opened.heads_departments?.length ? <span className="org-chip org-chip--head"><Crown size={10} /> Head</span> : null}
          onClose={() => setOpenId(null)}
          fields={[
            ['Employee ID', opened.employee_code],
            ['Status', opened.status],
            ['Email', opened.email],
            ['Sub department', opened.sub_department],
            ['Heads', opened.heads_departments?.length ? opened.heads_departments.join(', ') : null],
            ['Team (all levels)', teamSize.get(opened.id) || null],
          ]}
          actions={<>
            <button type="button" className="pulse-btn-secondary" onClick={() => showInChart(opened)}>Show in chart</button>
            {canOpenProfile && (
              <button type="button" className="pulse-btn-primary" onClick={() => goProfile(opened)}>
                <ExternalLink size={13} /> Open full profile
              </button>
            )}
          </>}
        >
          <div className="org-dlg-section">
            <div className="org-dlg-label">Reports to</div>
            {opened.manager_id != null && byId.get(String(opened.manager_id)) ? (
              <PersonLine p={byId.get(String(opened.manager_id))} depts={depts} onOpen={openPerson} />
            ) : <div className="org-muted">Nobody — top of the chart</div>}
          </div>
          <div className="org-dlg-section">
            <div className="org-dlg-label">Direct reports ({(directOf.get(String(opened.id)) || []).length})</div>
            {(directOf.get(String(opened.id)) || []).length
              ? (directOf.get(String(opened.id)) || []).map(r => <PersonLine key={r.id} p={r} depts={depts} onOpen={openPerson} />)
              : <div className="org-muted">None</div>}
          </div>
        </RecordDialog>
      )}
    </PageShell>
  );
}

function PersonLine({ p, depts, onOpen }) {
  return (
    <button type="button" className="org-person-line" onClick={() => onOpen(p)}>
      <Avatar person={p} color={colorFor(p.department, depts)} size={26} />
      <span className="org-person-line__txt">
        <strong>{p.name}</strong>
        <span>{[p.designation, p.department].filter(Boolean).join(' · ') || '—'}</span>
      </span>
      <ChevronRight size={14} />
    </button>
  );
}
