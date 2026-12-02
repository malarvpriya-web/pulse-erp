import { useState, useEffect, useCallback, useMemo } from 'react';
import api from '@/services/api/client';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell } from 'recharts';
import { Users, Star, TrendingUp, Target, Award, CheckCircle, Clock, AlertTriangle, ChevronUp, ChevronDown } from 'lucide-react';
import './TeamPerformance.css';
import { PageHero, PageShell, RecordDialog, rowOpen } from '@/components/pulse-ui';
import ListFilters, { matchesSearch } from '../components/ListFilters';

const ratingColor = r => r >= 4 ? '#10b981' : r >= 3 ? '#6366f1' : r >= 2 ? '#7c5cf0' : '#ef4444';

// The statuses the server writes. manager_submitted, pending and draft were
// missing and showed as "Not Started" (2026-11-26).
const NOT_STARTED = { label: 'Self-review pending', bg: '#f3f4f6', color: '#6b7280' };
const REVIEW_STATUS = {
  completed:             { label: 'Approved',            bg: '#dcfce7', color: '#15803d' },
  manager_submitted:     { label: 'With super admin',    bg: '#e0f2fe', color: '#0369a1' },
  self_submitted:        { label: 'With manager',        bg: '#dbeafe', color: '#1d4ed8' },
  pending_manager_review:{ label: 'With manager',        bg: '#ede9fe', color: '#6d28d9' },
  self_review_pending:   NOT_STARTED,
  pending:               NOT_STARTED,
  draft:                 NOT_STARTED,
};
const SELF_PENDING = ['self_review_pending', 'pending', 'draft'];
const effective = (m) => (m.calibrated_rating ?? m.final_rating);

function ReviewStatusPill({ status }) {
  if (!status) return <span className="tp-status-pill" style={{ background: '#f9fafb', color: '#9ca3af' }}>No review</span>;
  const s = REVIEW_STATUS[status] || NOT_STARTED;
  return <span className="tp-status-pill" style={{ background: s.bg, color: s.color }}>{s.label}</span>;
}

function Stars({ val }) {
  return (
    <span className="tp-stars">
      {[1,2,3,4,5].map(i => (
        <Star key={i} size={11}
          color={i <= Math.round(val||0) ? '#7c5cf0' : '#e5e7eb'}
          fill={i <= Math.round(val||0) ? '#7c5cf0' : 'none'} />
      ))}
      <span className="tp-rating-num">{val ? Number(val).toFixed(1) : '—'}</span>
    </span>
  );
}

function Avatar({ name, size = 30 }) {
  const initials = (name || '?').split(' ').map(n => n[0]).slice(0, 2).join('').toUpperCase();
  return (
    <div className="tp-avatar" style={{ width: size, height: size, fontSize: size * 0.38 }}>
      {initials}
    </div>
  );
}

export default function TeamPerformance() {
  const [openRow, setOpenRow] = useState(null);
  const [members,   setMembers]   = useState([]);
  const [loading,   setLoading]   = useState(false);
  const [q,         setQ]         = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [sortKey,   setSortKey]   = useState('name');
  const [sortAsc,   setSortAsc]   = useState(true);
  const [deptFilter,setDeptFilter]= useState('all');
  const [tab,       setTab]       = useState('team');

  // Dept Analytics and Top Performers are worked out from THIS list (the
  // caller's team; HR: everyone). They used to call the company-wide
  // dashboard endpoints, so a manager saw every department's ratings — the
  // same charts as Insights & Setup → Dashboard (2026-11-26).
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await api.get('/performance/team/members');
      setMembers(Array.isArray(r.data) ? r.data : []);
    } catch { setMembers([]); }
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const departments = useMemo(() => ['all', ...new Set(members.map(m => m.department).filter(Boolean))], [members]);
  const statusOf = (m) => (!m.review_status ? 'none' : SELF_PENDING.includes(m.review_status) ? 'self_review_pending' : m.review_status);

  const filtered = useMemo(() => {
    let list = deptFilter === 'all' ? members : members.filter(m => m.department === deptFilter);
    list = list.filter(m => matchesSearch(q, m.name, m.office_id, m.designation, m.department) && (!statusFilter || statusOf(m) === statusFilter));
    list = [...list].sort((a, b) => {
      let av = a[sortKey], bv = b[sortKey];
      if (sortKey === 'final_rating') { av = Number(effective(a)) || 0; bv = Number(effective(b)) || 0; }
      else if (['avg_goal_pct', 'self_rating', 'manager_rating'].includes(sortKey)) { av = Number(av) || 0; bv = Number(bv) || 0; }
      else { av = String(av || '').toLowerCase(); bv = String(bv || '').toLowerCase(); }
      if (av < bv) return sortAsc ? -1 : 1;
      if (av > bv) return sortAsc ? 1 : -1;
      return 0;
    });
    return list;
  }, [members, deptFilter, sortKey, sortAsc, q, statusFilter]);

  // Department breakdown and top performers from the same (filtered by department) team.
  const scoped = useMemo(() => (deptFilter === 'all' ? members : members.filter(m => m.department === deptFilter)), [members, deptFilter]);
  const deptStats = useMemo(() => {
    const by = {};
    for (const m of scoped) {
      const d = m.department || 'General';
      by[d] = by[d] || { dept: d, count: 0, rated: 0, sum: 0, promos: 0, done: 0 };
      by[d].count += 1;
      if (effective(m) != null && m.review_status === 'completed') { by[d].rated += 1; by[d].sum += Number(effective(m)); }
      if (m.promotion_recommendation) by[d].promos += 1;
      if (m.review_status === 'completed') by[d].done += 1;
    }
    return Object.values(by).map(d => ({ ...d, avg: d.rated ? +(d.sum / d.rated).toFixed(2) : 0 })).sort((a, b) => a.dept.localeCompare(b.dept));
  }, [scoped]);
  const topPerfs = useMemo(() => scoped
    .filter(m => m.review_status === 'completed' && Number(effective(m)) >= 4)
    .sort((a, b) => Number(effective(b)) - Number(effective(a)))
    .slice(0, 5), [scoped]);

  const kpis = useMemo(() => {
    const completed  = members.filter(m => m.review_status === 'completed').length;
    const notStarted = members.filter(m => !m.review_status || SELF_PENDING.includes(m.review_status)).length;
    // Average of the people who HAVE a rating — an unrated review is
    // unmeasured, not 0 (it pulled 4.3 down to "1.7" for a team of seven).
    const rated      = members.filter(m => effective(m) != null && effective(m) !== '');
    const avgRating  = rated.length ? (rated.reduce((s, m) => s + Number(effective(m)), 0) / rated.length).toFixed(1) : '—';
    const totalGoals = members.reduce((s, m) => s + Number(m.total_goals || 0), 0);
    const achieved   = members.reduce((s, m) => s + Number(m.achieved_goals || 0), 0);
    return { total: members.length, completed, notStarted, avgRating, totalGoals, achieved };
  }, [members]);

  const sort = (key) => {
    if (sortKey === key) setSortAsc(a => !a);
    else { setSortKey(key); setSortAsc(true); }
  };

  const SortIcon = ({ k }) => sortKey === k
    ? (sortAsc ? <ChevronUp size={12} /> : <ChevronDown size={12} />)
    : null;

  return (
    <PageShell dock={
      <PageHero
        icon={Users}
        eyebrow="Performance"
        title="Team Performance"
        subtitle="Reviews, goals, and ratings across the team"
        actions={
          <select className="tp-dept-sel" aria-label="Department" value={deptFilter} onChange={e => setDeptFilter(e.target.value)}>
            {departments.map(d => <option key={d} value={d}>{d === 'all' ? 'All Departments' : d}</option>)}
          </select>
        }
      />
    }>
      <div className="tp-body">
        {/* KPIs */}
        <div className="tp-kpis">
          {[
            { icon: <Users size={18} />,       val: kpis.total,      label: 'Team Size',         bg: '#eef2ff', color: '#4338ca' },
            { icon: <CheckCircle size={18} />,  val: kpis.completed,  label: 'Approved',          bg: '#dcfce7', color: '#15803d' },
            { icon: <Clock size={18} />,        val: kpis.notStarted, label: 'Self-review pending', bg: '#ede9fe', color: '#6d28d9' },
            { icon: <Star size={18} />,         val: kpis.avgRating,  label: 'Avg Team Rating',   bg: '#f5f3ff', color: '#6d28d9' },
            { icon: <Target size={18} />,       val: kpis.totalGoals, label: 'Total Goals',       bg: '#f0fdf4', color: '#15803d' },
            { icon: <Award size={18} />,        val: kpis.achieved,   label: 'Goals Achieved',    bg: '#dcfce7', color: '#065f46' },
          ].map(k => (
            <div key={k.label} className="tp-kpi">
              <div className="tp-kpi-icon" style={{ background: k.bg, color: k.color }}>{k.icon}</div>
              <div className="tp-kpi-val">{loading ? '…' : k.val}</div>
              <div className="tp-kpi-lbl">{k.label}</div>
            </div>
          ))}
        </div>

        {/* Tab bar */}
        <div className="tp-tabs">
          {[['team','Team Members'],['analytics','Dept Analytics'],['top','Top Performers']].map(([id,label]) => (
            <button key={id} className={`tp-tab${tab===id?' active':''}`} onClick={() => setTab(id)}>{label}</button>
          ))}
        </div>

        {/* ── Team Members tab ── */}
        {tab === 'team' && (
          <div className="tp-table-wrap">
            {!loading && members.length > 0 && (
              <div style={{ padding: '12px 12px 0' }}>
                <ListFilters search={q} onSearch={setQ} placeholder="Search name, code, designation…" noun="person"
                  selects={[{ key: 'status', label: 'Review status', value: statusFilter, onChange: setStatusFilter, allLabel: 'All statuses', width: 180,
                    options: [
                      { value: 'self_review_pending', label: 'Self-review pending' }, { value: 'self_submitted', label: 'With manager' },
                      { value: 'manager_submitted', label: 'With super admin' }, { value: 'completed', label: 'Approved' }, { value: 'none', label: 'No review' },
                    ] }]}
                  shown={filtered.length} total={deptFilter === 'all' ? members.length : scoped.length}
                  onClear={() => { setQ(''); setStatusFilter(''); }} />
              </div>
            )}
            {loading ? (
              <div className="tp-loading"><div className="tp-spinner" /></div>
            ) : filtered.length === 0 ? (
              <div style={{ textAlign: 'center', padding: '60px', color: '#9ca3af' }}>{members.length ? 'Nobody matches these filters' : 'No team members found'}</div>
            ) : (
              <table className="tp-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th onClick={() => sort('name')} style={{ cursor: 'pointer' }}>
                      Employee <SortIcon k="name" />
                    </th>
                    <th onClick={() => sort('department')} style={{ cursor: 'pointer' }}>Department <SortIcon k="department" /></th>
                    <th>Review Status</th>
                    <th onClick={() => sort('self_rating')} style={{ cursor: 'pointer' }}>
                      Self <SortIcon k="self_rating" />
                    </th>
                    <th onClick={() => sort('manager_rating')} style={{ cursor: 'pointer' }}>
                      Manager <SortIcon k="manager_rating" />
                    </th>
                    <th onClick={() => sort('final_rating')} style={{ cursor: 'pointer' }}>
                      Final <SortIcon k="final_rating" />
                    </th>
                    <th onClick={() => sort('avg_goal_pct')} style={{ cursor: 'pointer' }}>
                      Goals % <SortIcon k="avg_goal_pct" />
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((m, i) => {
                    const goalPct = Math.round(Number(m.avg_goal_pct) || 0);
                    return (
                      <tr key={m.id} {...rowOpen(() => setOpenRow(m), undefined, 'tp-row')}>
                        <td className="tp-rank">{i + 1}</td>
                        <td>
                          <div className="tp-emp">
                            <Avatar name={m.name} />
                            <div>
                              <div className="tp-emp-name">{m.name}</div>
                              <div className="tp-emp-role">{m.designation || '—'}</div>
                            </div>
                          </div>
                        </td>
                        <td style={{ fontSize: 12, color: '#6b7280' }}>{m.department || '—'}</td>
                        <td><ReviewStatusPill status={m.review_status} /></td>
                        <td><Stars val={m.self_rating} /></td>
                        <td><Stars val={m.manager_rating} /></td>
                        <td>
                          <span style={{ fontSize: 14, fontWeight: 800, color: ratingColor(effective(m)) }}
                            title={m.calibrated_rating != null ? `Calibrated (manager gave ${Number(m.final_rating)})` : undefined}>
                            {effective(m) ? Number(effective(m)).toFixed(1) : '—'}
                          </span>
                        </td>
                        <td>
                          <div className="tp-goals">
                            <span className="tp-goals-num">{goalPct}%</span>
                            <div className="tp-goals-track">
                              <div className="tp-goals-fill" style={{ width: `${goalPct}%`, background: goalPct >= 75 ? '#10b981' : goalPct >= 50 ? '#6366f1' : '#7c5cf0' }} />
                            </div>
                            <span style={{ fontSize: 10, color: '#9ca3af' }}>({m.achieved_goals}/{m.total_goals})</span>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        )}

        {/* ── Dept Analytics tab ── */}
        {tab === 'analytics' && (
          <div className="tp-analytics-grid">
            <div className="tp-chart-card">
              <h3 className="tp-card-title">Average Rating by Department</h3>
              {deptStats.length === 0 ? (
                <div style={{ height: 200, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#9ca3af' }}>No data</div>
              ) : (
                <ResponsiveContainer width="100%" height={260}>
                  <BarChart data={deptStats} barSize={40}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f4" />
                    <XAxis dataKey="dept" tick={{ fontSize: 11 }} />
                    <YAxis domain={[0, 5]} tick={{ fontSize: 11 }} tickCount={6} />
                    <Tooltip formatter={v => [`${v} / 5`, 'Avg Rating']} />
                    <Bar dataKey="avg" radius={[5, 5, 0, 0]}>
                      {deptStats.map((d, i) => (
                        <Cell key={i} fill={ratingColor(d.avg)} />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              )}
            </div>
            <div className="tp-dept-table-card">
              <h3 className="tp-card-title">Department Breakdown</h3>
              <table className="tp-dept-table">
                <thead>
                  <tr>
                    <th>Department</th>
                    <th>Headcount</th>
                    <th>Avg Rating</th>
                    <th>Promotions</th>
                    <th>Approved %</th>
                  </tr>
                </thead>
                <tbody>
                  {deptStats.length === 0 && <tr><td colSpan={5} style={{ color: '#9ca3af' }}>No data</td></tr>}
                  {deptStats.map(d => {
                    const pct = d.count ? Math.round((d.done / d.count) * 100) : 0;
                    return (
                      <tr key={d.dept}>
                        <td style={{ fontWeight: 700 }}>{d.dept}</td>
                        <td>{d.count}</td>
                        <td>
                          <span style={{ fontWeight: 800, color: ratingColor(d.avg) }}>
                            {d.avg ? d.avg.toFixed(1) : '—'}
                          </span>
                        </td>
                        <td>{d.promos || 0}</td>
                        <td>
                          <div className="tp-goals">
                            <span className="tp-goals-num">{pct}%</span>
                            <div className="tp-goals-track" style={{ minWidth: 50 }}>
                              <div className="tp-goals-fill" style={{ width: `${pct}%`, background: '#6366f1' }} />
                            </div>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* ── Top Performers tab ── */}
        {tab === 'top' && (
          <div className="tp-top-grid">
            {loading ? (
              <div className="tp-loading"><div className="tp-spinner" /></div>
            ) : topPerfs.length === 0 ? (
              <div style={{ textAlign: 'center', padding: '60px', color: '#9ca3af', gridColumn: '1/-1' }}>
                Nobody here has an approved rating of 4.0 or more yet
              </div>
            ) : topPerfs.map((p, i) => (
              <div key={p.id} className="tp-top-card">
                <div className="tp-top-rank">
                  {i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `#${i + 1}`}
                </div>
                <Avatar name={p.name} size={48} />
                <div className="tp-top-name">{p.name}</div>
                <div className="tp-top-dept">{p.department}</div>
                <div className="tp-top-rating" style={{ color: ratingColor(effective(p)) }}>
                  {Number(effective(p)).toFixed(1)}
                  <span style={{ fontSize: 12, color: '#9ca3af', fontWeight: 500 }}> / 5</span>
                </div>
                <div style={{ fontSize: 11, color: '#9ca3af' }}>{p.review_period || p.designation || ''}</div>
                <Stars val={effective(p)} />
              </div>
            ))}
          </div>
        )}
      </div>
      {openRow && <RecordDialog title={openRow.name} subtitle={[openRow.designation, openRow.department].filter(Boolean).join(' · ')} record={openRow} onClose={() => setOpenRow(null)} />}
    </PageShell>
  );
}