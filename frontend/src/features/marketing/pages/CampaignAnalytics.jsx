/**
 * CampaignAnalytics — the Results tab of Marketing → Campaigns.
 *
 * One campaign on one screen: pick a campaign (narrowed by status, type and
 * the dates it ran) and see its header, budget vs spend (supplier bills tagged
 * in Finance + other spend), what it produced (enquiries → deals → quotations
 * → orders, each opens), and the work behind it — target accounts, tasks,
 * deliverables, hours by person (from My Timesheet) and bills. Every row
 * opens its record. ?campaign=<id> picks the campaign and is kept in the
 * address as you switch.
 */
import { useState, useEffect, useCallback, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { BarChart, Bar, PieChart, Pie, Cell, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend } from 'recharts';
import { TrendingUp, Users, IndianRupee, Target, Wallet, PiggyBank, Clock, Calculator, Pencil } from 'lucide-react';
import api from '@/services/api/client';
import { StatBand, Stat } from '@/components/pulse-ui';
import { CAMPAIGN_STATUSES, CAMPAIGN_TYPES, label, withSeen, Filters, Spacer, MkTable, Badge, fmtL, fmtD } from '../marketingShared';

const DELIVERABLE_COLORS = { pending: '#9ca3af', in_progress: '#3b82f6', delivered: '#10b981' };

// Where each record a campaign produced opens (?open=<id>, useOpenRecord).
const RECORD_KINDS = [
  { key: 'enquiries', label: 'Enquiries', to: id => `/Leads?open=${id}` },
  { key: 'opportunities', label: 'Opportunities', to: id => `/Opportunities?tab=table&open=${id}` },
  { key: 'quotations', label: 'Quotations', to: id => `/Quotations?open=${id}` },
  { key: 'orders', label: 'Sales orders', to: id => `/SalesOrders?open=${id}` },
];
const d10 = v => (v ? String(v).slice(0, 10) : '');
const dueCell = r => <span className={r.is_overdue ? 'mk-warn-text' : undefined}>{fmtD(r.due_date)}{r.is_overdue ? ' · overdue' : ''}</span>;

export default function CampaignAnalytics() {
  const navigate = useNavigate();
  const [sp, setSp] = useSearchParams();
  const [statusFilter, setStatusFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [campaigns, setCampaigns] = useState([]);
  const [selected, setSelected] = useState('');
  const [data, setData] = useState(null);
  const [loadingCamps, setLoadingCamps] = useState(true);
  const [loadingData, setLoadingData] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api.get('/marketing/campaigns')
      .then(r => {
        const camps = Array.isArray(r.data) ? r.data : [];
        setCampaigns(camps);
        const wanted = sp.get('campaign');
        const hit = wanted && camps.find(c => String(c.id) === wanted);
        if (hit) setSelected(String(hit.id));
        else if (camps.length > 0) setSelected(String(camps[0].id));
      })
      .catch(() => setCampaigns([]))
      .finally(() => setLoadingCamps(false));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // A link that arrives while this tab is already open still switches campaign.
  const urlCampaign = sp.get('campaign');
  useEffect(() => {
    if (urlCampaign && urlCampaign !== selected && campaigns.some(c => String(c.id) === urlCampaign)) setSelected(urlCampaign);
  }, [urlCampaign, campaigns]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (id) => {
    setSelected(String(id));
    const next = new URLSearchParams(sp);
    next.set('tab', 'results'); next.set('campaign', String(id));
    setSp(next, { replace: true });
  };

  const load = useCallback(async (id) => {
    if (!id) return;
    setLoadingData(true); setError('');
    try { const res = await api.get(`/marketing/campaigns/${id}/analytics`); setData(res.data || null); }
    catch (e) { setData(null); setError(e?.response?.data?.error || 'This campaign could not be loaded.'); }
    finally { setLoadingData(false); }
  }, []);
  useEffect(() => { if (selected) load(selected); }, [selected, load]);

  // Dates keep campaigns that RAN in the window (started by "to", not ended before "from").
  const types = useMemo(() => withSeen(CAMPAIGN_TYPES, campaigns.map(c => c.type)), [campaigns]);
  const shown = useMemo(() => campaigns.filter(c =>
    (!statusFilter || c.status === statusFilter) && (!typeFilter || c.type === typeFilter)
    && (!to || !c.start_date || d10(c.start_date) <= to)
    && (!from || !c.end_date || d10(c.end_date) >= from)
  ), [campaigns, statusFilter, typeFilter, from, to]);
  useEffect(() => {
    if (!shown.length) return;
    if (!shown.some(c => String(c.id) === String(selected))) pick(shown[0].id);
  }, [shown]); // eslint-disable-line react-hooks/exhaustive-deps

  const c = data?.campaign || {};
  const work = data?.work || {};
  const taskTotal = Number(data?.task_completion?.total || 0);
  const taskDone = Number(data?.task_completion?.completed || 0);
  const taskPct = taskTotal > 0 ? Math.round((taskDone / taskTotal) * 100) : 0;
  const delivPie = (data?.deliverable_status || []).map(d => ({ name: label(d.status), value: Number(d.cnt), fill: DELIVERABLE_COLORS[d.status] || '#6B3FDB' }));
  const budgetBar = data ? [{ name: 'This campaign', budget: Number(data.budget || 0), billed: Number(data.billed_spent || 0), other: Number(data.other_spent || 0) }] : [];
  const totalHours = (work.hours || []).reduce((s, h) => s + (Number(h.hours) || 0), 0);
  const openTeamWork = (tab, id) => navigate(`/MarketingTeamWork?tab=${tab}&open=${id}`);
  const busy = loadingData || loadingCamps;

  return (
    <div>
      <Filters>
        <label>Campaign
          <select value={selected} onChange={e => pick(e.target.value)} disabled={loadingCamps || shown.length === 0} style={{ minWidth: 260 }}>
            {loadingCamps ? <option>Loading…</option>
              : shown.length === 0 ? <option>No campaigns match</option>
                : shown.map(x => <option key={x.id} value={String(x.id)}>{x.campaign_code ? `${x.campaign_code} · ` : ''}{x.name}</option>)}
          </select>
        </label>
        <label>Status
          <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)}>
            <option value="">All statuses</option>
            {CAMPAIGN_STATUSES.map(v => <option key={v} value={v}>{label(v)}</option>)}
          </select>
        </label>
        <label>Type
          <select value={typeFilter} onChange={e => setTypeFilter(e.target.value)}>
            <option value="">All types</option>
            {types.map(v => <option key={v} value={v}>{label(v)}</option>)}
          </select>
        </label>
        <label>Ran from<input type="date" value={from} onChange={e => setFrom(e.target.value)} /></label>
        <label>To<input type="date" value={to} min={from || undefined} onChange={e => setTo(e.target.value)} /></label>
        <Spacer />
        {(statusFilter || typeFilter || from || to) && (
          <button type="button" className="mk-btn mk-btn--ghost" onClick={() => { setStatusFilter(''); setTypeFilter(''); setFrom(''); setTo(''); }}>Clear filters</button>
        )}
      </Filters>

      {!loadingCamps && campaigns.length === 0 ? (
        <div className="mk-card"><div className="mk-empty">No campaigns yet. Create one on the Campaigns tab.</div></div>
      ) : !loadingCamps && shown.length === 0 ? (
        <div className="mk-card"><div className="mk-empty">No campaign matches these filters.</div></div>
      ) : (<>
        {error && <div className="mk-error" role="alert">{error}</div>}

        <div className="mk-card">
          <div className="mk-card-head">
            <span>{busy || !data ? 'Loading…' : <>{c.name} <Badge value={c.status} /></>}</span>
            <button type="button" className="mk-btn mk-btn--ghost" disabled={!selected} onClick={() => navigate(`/Campaigns?tab=list&open=${selected}`)}>
              <Pencil size={13} /> Open campaign
            </button>
          </div>
          {!busy && data && (
            <div className="mk-card-body">
              <div className="mk-muted">
                {[c.campaign_code, label(c.type), c.owner_name && `Owner: ${c.owner_name}`,
                  `${fmtD(c.start_date)} → ${c.end_date ? fmtD(c.end_date) : 'Ongoing'}`].filter(Boolean).join(' · ')}
              </div>
              {c.target_audience && <div style={{ fontSize: 13, marginTop: 6 }}><b>Audience:</b> {c.target_audience}</div>}
              {c.description && <div className="mk-muted" style={{ marginTop: 4 }}>{c.description}</div>}
            </div>
          )}
        </div>

        <StatBand cols={4}>
          <Stat index={0} icon={PiggyBank} tone="info" label="Budget" value={fmtL(data?.budget)} loading={busy} />
          <Stat index={1} icon={Wallet} tone="danger" label="Spent" value={fmtL(data?.spent)} loading={busy}
            sub={data ? `Bills ${fmtL(data.billed_spent)} + other ${fmtL(data.other_spent)}` : undefined} />
          <Stat index={2} icon={Users} tone="success" label="Enquiries / target" value={data ? `${data.actual_leads ?? 0} / ${data.target_leads ?? 0}` : '—'} loading={busy} />
          <Stat index={3} icon={Target} label="Deals / orders" value={data?.funnel ? `${data.funnel.opportunities} / ${data.funnel.orders_booked}` : '—'} loading={busy} />
        </StatBand>
        <StatBand cols={4}>
          <Stat index={4} icon={IndianRupee} tone="teal" label="Revenue (booked)" value={data?.funnel ? fmtL(data.funnel.revenue) : '—'} loading={busy} />
          <Stat index={5} icon={TrendingUp} label="ROI" value={data?.roi != null ? `${data.roi}%` : '—'} loading={busy} />
          <Stat index={6} icon={Calculator} tone="neutral" label="Cost per enquiry" value={Number(data?.cost_per_lead) > 0 ? fmtL(data.cost_per_lead) : '—'} loading={busy} />
          <Stat index={7} icon={Clock} tone="info" label="Hours (My Timesheet)" value={`${totalHours.toFixed(1)}h`} loading={busy}
            onClick={() => navigate(`/MarketingTeamWork?tab=timesheet&campaign=${selected}`)} />
        </StatBand>

        <div className="mk-grid-2">
          <div className="mk-card">
            <div className="mk-card-head"><span>Budget vs spend</span></div>
            <div className="mk-card-body">
              {busy ? <div className="mk-empty">Loading…</div> : (
                <ResponsiveContainer width="100%" height={210}>
                  <BarChart data={budgetBar}>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border, #e5e7eb)" />
                    <XAxis dataKey="name" tick={{ fontSize: 11 }} />
                    <YAxis tickFormatter={v => fmtL(v)} tick={{ fontSize: 10 }} />
                    <Tooltip formatter={v => [fmtL(v)]} />
                    <Legend />
                    <Bar dataKey="budget" fill="#2563eb" radius={[4, 4, 0, 0]} name="Budget" />
                    <Bar dataKey="billed" stackId="s" fill="#ef4444" name="Bills in Finance" />
                    <Bar dataKey="other" stackId="s" fill="#f59e0b" radius={[4, 4, 0, 0]} name="Other spend" />
                  </BarChart>
                </ResponsiveContainer>
              )}
            </div>
          </div>
          <div className="mk-card">
            <div className="mk-card-head"><span>Deliverables &amp; tasks</span><span className="mk-muted">Tasks {taskDone} of {taskTotal} done · {taskPct}%</span></div>
            <div className="mk-card-body">
              {busy ? <div className="mk-empty">Loading…</div> : delivPie.length === 0 ? <div className="mk-empty">No deliverables yet</div> : (
                <ResponsiveContainer width="100%" height={180}>
                  <PieChart>
                    <Pie data={delivPie} dataKey="value" nameKey="name" cx="50%" cy="50%" outerRadius={70}
                      label={({ name, percent }) => `${name} ${Math.round(percent * 100)}%`} labelLine={false}>
                      {delivPie.map((d, i) => <Cell key={i} fill={d.fill} />)}
                    </Pie>
                    <Tooltip />
                  </PieChart>
                </ResponsiveContainer>
              )}
              <div className="mk-bar" style={{ marginTop: 8 }}><span style={{ width: `${taskPct}%` }} /></div>
            </div>
          </div>
        </div>

        <div className="mk-grid-2">
          {RECORD_KINDS.map(k => (
            <MkTable key={k.key} title={`${k.label} · ${(data?.records?.[k.key] || []).length}`} loading={busy}
              rows={data?.records?.[k.key] || []} onOpen={r => navigate(k.to(r.id))} empty="None tagged to this campaign."
              cols={[
                { label: 'Number', strong: true, nowrap: true, get: r => r.number || `#${r.id}` },
                { label: 'Name', get: r => r.name || '—', clip: true },
                { label: 'Status', get: r => r.status || '—' },
                { label: 'Value', num: true, get: r => (r.value != null ? fmtL(r.value) : '—') },
              ]} />
          ))}
        </div>

        <div className="mk-grid-2">
          <MkTable title={`Target accounts · ${(work.target_accounts || []).length}`} loading={busy} rows={work.target_accounts || []}
            onOpen={r => navigate(`/PursuitList?open=${r.id}`)} empty="No target accounts for this campaign."
            cols={[
              { label: 'Account', strong: true, get: r => r.name || '—' },
              { label: 'Stage', get: r => <Badge value={r.status} /> },
              { label: 'Priority', get: r => <Badge value={r.priority} /> },
              { label: 'Owner', get: r => r.assigned_to_name || '—' },
              { label: 'Enquiry', get: r => (r.lead_id
                ? <button type="button" className="mk-link" onClick={() => navigate(`/Leads?open=${r.lead_id}`)}>{r.lead_number || 'Open'}</button> : '—') },
            ]} />
          <MkTable title={`Tasks · ${(work.tasks || []).length}`} loading={busy} rows={work.tasks || []}
            onOpen={r => openTeamWork('tasks', r.id)} empty="No tasks for this campaign."
            cols={[
              { label: 'Task', strong: true, get: r => r.name },
              { label: 'Assigned to', get: r => r.assigned_to_name || '—' },
              { label: 'Due', nowrap: true, get: dueCell },
              { label: 'Status', get: r => <Badge value={r.status} /> },
              { label: 'Hours', num: true, get: r => (Number(r.hours_logged) > 0 ? `${Number(r.hours_logged).toFixed(1)}h` : '—') },
            ]} />
          <MkTable title={`Deliverables · ${(work.deliverables || []).length}`} loading={busy} rows={work.deliverables || []}
            onOpen={r => openTeamWork('deliverables', r.id)} empty="No deliverables for this campaign."
            cols={[
              { label: 'Deliverable', strong: true, get: r => r.name },
              { label: 'Type', get: r => label(r.type) || '—' },
              { label: 'Assigned to', get: r => r.assigned_to_name || '—' },
              { label: 'Due', nowrap: true, get: dueCell },
              { label: 'Status', get: r => <Badge value={r.status} /> },
            ]} />
          <MkTable title={`Hours by person · ${totalHours.toFixed(1)}h`} loading={busy} rows={work.hours || []}
            onOpen={r => navigate(`/MarketingTeamWork?tab=timesheet&campaign=${selected}&person=${r.id}`)}
            empty="No hours booked to this campaign in My Timesheet."
            headRight={<button type="button" className="mk-link" onClick={() => navigate(`/MarketingTeamWork?tab=timesheet&campaign=${selected}`)}>Campaign hours →</button>}
            cols={[
              { label: 'Person', strong: true, get: r => <>{r.name}{r.employee_status && !/^active$/i.test(r.employee_status) ? <span className="mk-muted"> ({r.employee_status})</span> : null}</> },
              { label: 'Hours', num: true, get: r => `${Number(r.hours).toFixed(1)}h` },
              { label: 'Approved', num: true, get: r => `${Number(r.approved_hours || 0).toFixed(1)}h` },
              { label: 'Entries', num: true, get: r => r.entries },
            ]} />
        </div>

        <MkTable title={`Supplier bills (Finance) · ${(work.bills || []).length}`} loading={busy} rows={work.bills || []}
          empty="No supplier bill names this campaign yet. Finance picks the campaign on the bill to count it as spend."
          cols={[
            { label: 'Bill', strong: true, get: r => r.number || `#${r.id}` },
            { label: 'Supplier', get: r => r.name || '—' },
            { label: 'Date', nowrap: true, get: r => fmtD(r.bill_date) },
            { label: 'Before GST', num: true, get: r => fmtL(r.value) },
            { label: 'Status', get: r => <>{label(r.status)}{!r.counted && <span className="mk-muted"> (not counted yet)</span>}</> },
          ]} />
      </>)}
    </div>
  );
}
