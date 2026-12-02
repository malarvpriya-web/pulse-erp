/**
 * Organization Setup — where HR places people on the Org Chart (2026-11-26).
 *
 * Lists EVERY current employee (there is no separate org "membership": the
 * old Add / Remove Member flow only toggled a row that the chart ignored for
 * non-members). Click a row to edit, all three fields editable:
 *   • Reporting manager — employees.reporting_manager_id, the same field as
 *     Edit Employee and the one approvals follow (validated server-side:
 *     not self, no loops, same company, still employed).
 *   • Display order     — order among people with the same manager.
 *   • Show in chart     — hide someone; their reports move up a level.
 * Name, ID, department and designation come from the employee record.
 * "Head" is read from HR › Department Heads (the old hand-typed Head/Member
 * role here was a second, unconnected copy and is gone).
 *
 * Rendered standalone (Company Setup › Org Setup, super admin) and as the
 * Org Chart › Manage tab (HR) — `embedded` skips the page hero.
 */
import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { Network, Crown, Search } from 'lucide-react';
import api from '@/services/api/client';
import { PageHero, PageShell, RecordDialog, rowOpen } from '@/components/pulse-ui';
import './OrgChart.css';

const fullName = (p) => p?.name || '';

export default function OrganizationSetup({ embedded = false, onSaved }) {
  const [people, setPeople]   = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError]     = useState(null);
  const [search, setSearch]   = useState('');
  const [dept, setDept]       = useState('');
  const [issue, setIssue]     = useState('');
  const [sort, setSort]       = useState({ key: 'department', dir: 'asc' });
  const [editing, setEditing] = useState(null);
  const [msg, setMsg]         = useState(null);
  const mounted = useRef(true);

  const toast = useCallback((text, type = 'ok') => {
    setMsg({ text, type });
    setTimeout(() => { if (mounted.current) setMsg(null); }, 3500);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const { data } = await api.get('/orgchart/members');
      if (mounted.current) setPeople(Array.isArray(data) ? data : []);
    } catch (e) {
      if (mounted.current) { setPeople([]); setError(e?.response?.data?.error || 'Could not load employees'); }
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, []);

  useEffect(() => { mounted.current = true; load(); return () => { mounted.current = false; }; }, [load]);

  const depts = useMemo(() => [...new Set(people.map(p => p.department).filter(Boolean))].sort(), [people]);
  const directCount = useMemo(() => {
    const m = new Map();
    people.forEach(p => { if (p.manager_id != null) m.set(String(p.manager_id), (m.get(String(p.manager_id)) || 0) + 1); });
    return m;
  }, [people]);
  const noMgr = people.filter(p => p.manager_id == null).length;
  const hidden = people.filter(p => !p.show_in_chart).length;

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = people.filter(p =>
      (!q || [p.name, p.employee_code, p.department, p.sub_department, p.designation, p.manager_name]
        .some(v => String(v || '').toLowerCase().includes(q))) &&
      (!dept || p.department === dept) &&
      (issue !== 'nomgr' || p.manager_id == null) &&
      (issue !== 'hidden' || !p.show_in_chart));
    const { key, dir } = sort;
    const mul = dir === 'asc' ? 1 : -1;
    return [...list].sort((a, b) => {
      const av = key === 'display_order' ? Number(a.display_order) : String(a[key] ?? '');
      const bv = key === 'display_order' ? Number(b.display_order) : String(b[key] ?? '');
      const c = typeof av === 'number' ? av - bv : av.localeCompare(bv);
      return (c || String(a.name).localeCompare(String(b.name))) * mul;
    });
  }, [people, search, dept, issue, sort]);

  const toggleSort = key => setSort(s => ({ key, dir: s.key === key && s.dir === 'asc' ? 'desc' : 'asc' }));
  const arrow = key => (sort.key !== key ? '' : sort.dir === 'asc' ? ' ▲' : ' ▼');
  const Th = ({ k, children, className }) => (
    <th className={className} aria-sort={sort.key === k ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}>
      <button type="button" className="org-th-btn" onClick={() => toggleSort(k)}>{children}{arrow(k)}</button>
    </th>
  );

  const save = async (form) => {
    const res = await api.put(`/orgchart/members/${form.id}`, {
      manager_id: form.manager_id === '' ? null : Number(form.manager_id),
      display_order: Number(form.display_order),
      is_active: form.show_in_chart,
    });
    if (res?.data?.success === false) throw new Error(res.data.error || 'Save failed');
    toast(`${form.name} updated`);
    setEditing(null);
    await load();
    onSaved?.();
  };

  const body = (
    <>
      {msg && <div className={`org-toast org-toast--${msg.type}`} role="status">{msg.text}</div>}

      <div className="org-note">
        Every current employee is on the chart. Click a row to set their <strong>reporting manager</strong>,{' '}
        <strong>display order</strong> (order among people with the same manager) or <strong>hide</strong> them.
        Name, department and designation come from the employee record; department heads come from{' '}
        <strong>HR › Department Heads</strong>.
      </div>

      <div className="org-toolbar">
        <label className="org-search">
          <Search size={14} aria-hidden />
          <input type="search" placeholder="Search name, ID, department, designation, manager…" value={search}
            onChange={e => setSearch(e.target.value)} aria-label="Search employees" />
        </label>
        <select className="org-select" value={dept} onChange={e => setDept(e.target.value)} aria-label="Department">
          <option value="">All departments</option>
          {depts.map(d => <option key={d} value={d}>{d}</option>)}
        </select>
        <select className="org-select" value={issue} onChange={e => setIssue(e.target.value)} aria-label="Show">
          <option value="">Everyone</option>
          <option value="nomgr">No reporting manager ({noMgr})</option>
          <option value="hidden">Hidden from chart ({hidden})</option>
        </select>
      </div>

      {error ? (
        <div className="org-card org-state-center">
          <p className="org-error">{error}</p>
          <button type="button" className="pulse-btn-primary" onClick={load}>Retry</button>
        </div>
      ) : (
        <div className="org-card org-list">
          <div className="org-table-scroll">
            <table className="org-table">
              <thead>
                <tr>
                  <Th k="name">Name</Th>
                  <Th k="employee_code">Employee ID</Th>
                  <Th k="department">Department</Th>
                  <Th k="designation">Designation</Th>
                  <Th k="manager_name">Reporting manager</Th>
                  <th className="num">Direct reports</th>
                  <Th k="display_order" className="num">Order</Th>
                  <th>On chart</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(p => (
                  <tr key={p.id} {...rowOpen(() => setEditing(p))} title="Edit">
                    <td>
                      <span className="org-link">{fullName(p)}</span>
                      {p.heads_departments?.length > 0 && (
                        <span className="org-chip org-chip--head" title={`Head of ${p.heads_departments.join(', ')}`}><Crown size={10} /> Head</span>
                      )}
                    </td>
                    <td className="org-mono">{p.employee_code || '—'}</td>
                    <td>{p.department || '—'}{p.sub_department ? <span className="org-sub">{p.sub_department}</span> : null}</td>
                    <td>{p.designation || '—'}</td>
                    <td>{p.manager_name || <span className="org-warn-text">None</span>}</td>
                    <td className="num">{directCount.get(String(p.id)) || '—'}</td>
                    <td className="num">{p.display_order ?? 0}</td>
                    <td>
                      <span className={`org-pill ${p.show_in_chart ? 'org-pill--ok' : 'org-pill--off'}`}>
                        {p.show_in_chart ? 'Shown' : 'Hidden'}
                      </span>
                    </td>
                  </tr>
                ))}
                {!rows.length && (
                  <tr><td colSpan={8} className="org-empty">{loading ? 'Loading…' : people.length ? 'Nobody matches these filters.' : 'No current employees.'}</td></tr>
                )}
              </tbody>
            </table>
          </div>
          <div className="org-foot">{rows.length === people.length ? `${people.length} people` : `${rows.length} of ${people.length} people`}</div>
        </div>
      )}

      {editing && (
        <EditDialog person={editing} people={people} onCancel={() => setEditing(null)} onSave={save} />
      )}
    </>
  );

  if (embedded) return <div className="org-embedded">{body}</div>;
  return (
    <PageShell dock={
      <PageHero icon={Network} eyebrow="Organisation" title="Organization Setup"
        subtitle="Reporting lines, order and visibility on the Org Chart" />
    }>
      {body}
    </PageShell>
  );
}

function EditDialog({ person, people, onCancel, onSave }) {
  const [managerId, setManagerId] = useState(person.manager_id == null ? '' : String(person.manager_id));
  const [order, setOrder] = useState(String(person.display_order ?? 0));
  const [show, setShow] = useState(!!person.show_in_chart);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState(null);

  // Anyone below this person cannot become their manager (that is a loop).
  // The server checks too; this just keeps the list honest.
  const below = useMemo(() => {
    const kids = new Map();
    people.forEach(p => { if (p.manager_id != null) kids.set(String(p.manager_id), [...(kids.get(String(p.manager_id)) || []), String(p.id)]); });
    const out = new Set();
    const walk = id => (kids.get(id) || []).forEach(k => { if (!out.has(k)) { out.add(k); walk(k); } });
    walk(String(person.id));
    return out;
  }, [people, person.id]);

  const options = useMemo(() => people
    .filter(p => String(p.id) !== String(person.id) && !below.has(String(p.id)))
    .sort((a, b) => String(a.name).localeCompare(String(b.name))), [people, person.id, below]);

  const orderNum = Number(order);
  const orderOk = order !== '' && Number.isInteger(orderNum) && orderNum >= 0 && orderNum <= 9999;
  const dirty = managerId !== (person.manager_id == null ? '' : String(person.manager_id)) ||
    String(orderNum) !== String(person.display_order ?? 0) || show !== !!person.show_in_chart;

  const submit = async () => {
    if (!orderOk) { setErr('Display order must be a whole number from 0 to 9999.'); return; }
    setSaving(true); setErr(null);
    try {
      await onSave({ id: person.id, name: person.name, manager_id: managerId, display_order: orderNum, show_in_chart: show });
    } catch (e) {
      setErr(e?.response?.data?.error || e.message || 'Save failed');
      setSaving(false);
    }
  };

  return (
    <RecordDialog
      title={`Edit ${person.name}`}
      subtitle={[person.employee_code, person.designation, person.department].filter(Boolean).join(' · ')}
      onClose={onCancel}
      width={560}
      fields={[
        ['Employee ID', person.employee_code],
        ['Department', person.department],
        ['Designation', person.designation],
        ['Heads', person.heads_departments?.length ? person.heads_departments.join(', ') : null],
      ]}
      actions={<>
        <button type="button" className="pulse-btn-secondary" onClick={onCancel} disabled={saving}>Cancel</button>
        <button type="button" className="pulse-btn-primary" onClick={submit} disabled={saving || !dirty || !orderOk}>
          {saving ? 'Saving…' : 'Save changes'}
        </button>
      </>}
    >
      <div className="org-form">
        <label className="org-field org-field--wide">
          <span>Reporting manager</span>
          <select className="org-select" value={managerId} onChange={e => setManagerId(e.target.value)}>
            <option value="">None — top of the chart</option>
            {options.map(p => (
              <option key={p.id} value={p.id}>{p.name}{p.designation ? ` — ${p.designation}` : ''}{p.department ? ` (${p.department})` : ''}</option>
            ))}
          </select>
          <small>Same field as Edit Employee. Leave, attendance and timesheet approvals go to this person.</small>
        </label>
        <label className="org-field">
          <span>Display order</span>
          <input type="number" min="0" max="9999" step="1" className="org-input" value={order}
            onChange={e => setOrder(e.target.value)} aria-invalid={!orderOk} />
          <small>Lower comes first among people with the same manager.</small>
        </label>
        <label className="org-field org-field--check">
          <input type="checkbox" checked={show} onChange={e => setShow(e.target.checked)} />
          <span>Show on the org chart</span>
          <small>Hidden people's reports move up to the next manager shown.</small>
        </label>
        {err && <div className="org-error org-field--wide" role="alert">{err}</div>}
      </div>
    </RecordDialog>
  );
}
