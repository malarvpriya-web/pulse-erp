import { useState, useEffect, useCallback, useMemo } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import { RefreshCw, CalendarClock, Download, ExternalLink, Clock, CheckCircle, Hourglass, Users } from 'lucide-react';
import api from '@/services/api/client';
import useOpenRecord from '@/hooks/useOpenRecord';
import { RecordDialog, StatBand, Stat } from '@/components/pulse-ui';
import { useMarketingAccess, useWorkMonths, downloadCsv, MkShell, Action, Filters, Spacer, MkTable, Badge, fmtD } from '../marketingShared';

const STATUS = {
  draft:     { text: 'Draft',     tone: 'muted' },
  submitted: { text: 'Waiting',   tone: 'warn' },
  approved:  { text: 'Approved',  tone: 'ok' },
  rejected:  { text: 'Sent back', tone: 'bad' },
};
const StatusBadge = ({ s }) => <Badge value={s} text={STATUS[s]?.text} tone={STATUS[s]?.tone} />;
const hrs = (n) => `${(Number(n) || 0).toFixed(1)}h`;
const notActive = (s) => s && !/^active$/i.test(s);

/**
 * Campaign Hours — the third tab of Marketing → Team Work.
 *
 * Since 8 Dec 26 people book campaign hours in My Timesheet (a campaign column
 * next to their projects, optionally per task) and submit the week; the
 * reporting manager or the campaign owner approves. This tab is Marketing's
 * read-only view of those hours. Hours per person per month live on
 * Dashboard → Team Performance (not repeated here). Sent-back hours are listed
 * but never counted.
 */
export default function TimesheetEntry({ embedded = false }) {
  const [sp] = useSearchParams();
  const navigate = useNavigate();
  const { readOnly } = useMarketingAccess();
  const [rows, setRows] = useState([]);
  const [people, setPeople] = useState([]);
  const [campaigns, setCampaigns] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [openRow, setOpenRow] = useState(null);
  const { opts: monthOpts, idx: selectedMY, setIdx: setSelectedMY, latest, has } = useWorkMonths();
  const [filterCamp, setFilterCamp] = useState(() => sp.get('campaign') || '');
  const [filterEmp, setFilterEmp] = useState(() => sp.get('person') || '');
  const [filterStatus, setFilterStatus] = useState('');

  const load = useCallback(async () => {
    setLoading(true); setError('');
    const opt = monthOpts[selectedMY];
    const params = { month: opt.month, year: opt.year };
    try {
      const [tsRes, sumRes, campsRes] = await Promise.allSettled([
        api.get('/marketing/timesheets', { params: {
          ...params,
          ...(filterCamp ? { campaign_id: filterCamp } : {}),
          ...(filterEmp ? { employee_id: filterEmp } : {}),
          ...(filterStatus ? { status: filterStatus } : {}),
        } }),
        api.get('/marketing/timesheets/summary', { params }),
        api.get('/marketing/campaigns'),
      ]);
      if (tsRes.status !== 'fulfilled') setError(tsRes.reason?.response?.data?.error || 'Campaign hours could not be loaded.');
      setRows(tsRes.status === 'fulfilled' && Array.isArray(tsRes.value?.data) ? tsRes.value.data : []);
      setPeople(sumRes.status === 'fulfilled' && Array.isArray(sumRes.value?.data) ? sumRes.value.data : []);
      setCampaigns(campsRes.status === 'fulfilled' && Array.isArray(campsRes.value?.data) ? campsRes.value.data : []);
    } finally { setLoading(false); }
  }, [selectedMY, filterCamp, filterEmp, filterStatus]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);
  useOpenRecord(rows, setOpenRow);

  const shown = useMemo(() => rows.filter(r => !search
    || [r.employee_name, r.campaign_name, r.task_name, r.description].some(v => String(v || '').toLowerCase().includes(search.toLowerCase()))), [rows, search]);
  const counted = rows.filter(r => r.status !== 'rejected');
  const sumH = (list) => list.reduce((s, r) => s + (Number(r.hours) || 0), 0);
  const month = monthOpts[selectedMY];

  const exportCsv = () => downloadCsv(`campaign-hours-${month.label.replace(' ', '-')}.csv`, [
    { label: 'Date', get: r => r.date }, { key: 'employee_name', label: 'Employee' },
    { key: 'employee_status', label: 'Employee status' }, { key: 'campaign_name', label: 'Campaign' },
    { key: 'task_name', label: 'Task' }, { key: 'hours', label: 'Hours' },
    { label: 'Status', get: r => STATUS[r.status]?.text || r.status }, { key: 'approver_name', label: 'Approved by' },
    { label: 'Note', get: r => r.rejection_reason || r.description || '' },
  ], shown);

  return (
    <MkShell embedded={embedded} icon={CalendarClock} title="Campaign Hours" readOnly={readOnly}
      subtitle="Hours booked to campaigns in My Timesheet — submitted and approved with the rest of the week"
      actions={<>
        <Action icon={RefreshCw} onClick={load} title="Refresh" iconOnly>Refresh</Action>
        <Action icon={Download} onClick={exportCsv} disabled={!shown.length} title="Download this list">Export</Action>
        <Action icon={ExternalLink} primary onClick={() => navigate('/MyTimesheet')} title="Campaign hours are typed in My Timesheet, in the campaign's column">
          Log hours in My Timesheet
        </Action>
      </>}>

      <StatBand cols={4}>
        <Stat icon={Clock} label={`Logged — ${month.label}`} value={hrs(sumH(counted))} loading={loading} />
        <Stat icon={CheckCircle} label="Approved" tone="success" value={hrs(sumH(counted.filter(r => r.status === 'approved')))} loading={loading}
          onClick={() => setFilterStatus('approved')} />
        <Stat icon={Hourglass} label="Waiting for approval" tone="warning" value={hrs(sumH(counted.filter(r => r.status === 'submitted')))} loading={loading}
          onClick={() => setFilterStatus('submitted')} />
        <Stat icon={Users} label="People" value={people.length} loading={loading} sub="Per person: Dashboard → Team Performance" />
      </StatBand>

      <Filters>
        <label>Search<input className="mk-search" value={search} onChange={e => setSearch(e.target.value)} placeholder="Person, campaign, task…" /></label>
        <label>Month
          <select value={selectedMY} onChange={e => setSelectedMY(Number(e.target.value))} title="• = a month with marketing work">
            {monthOpts.map((o, i) => <option key={i} value={i}>{o.label}{has(o) ? ' •' : ''}</option>)}
          </select>
        </label>
        <label>Campaign
          <select value={filterCamp} onChange={e => setFilterCamp(e.target.value)}>
            <option value="">All campaigns</option>
            {campaigns.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
        <label>Person
          <select value={filterEmp} onChange={e => setFilterEmp(e.target.value)}>
            <option value="">Everyone</option>
            {people.map(p => <option key={p.id} value={p.id}>{p.name}{notActive(p.employee_status) ? ` (${p.employee_status})` : ''}</option>)}
          </select>
        </label>
        <label>Status
          <select value={filterStatus} onChange={e => setFilterStatus(e.target.value)}>
            <option value="">Any status</option>
            {Object.entries(STATUS).map(([k, v]) => <option key={k} value={k}>{v.text}</option>)}
          </select>
        </label>
        <Spacer />
        {(search || filterCamp || filterEmp || filterStatus) && (
          <button type="button" className="mk-btn mk-btn--ghost" onClick={() => { setSearch(''); setFilterCamp(''); setFilterEmp(''); setFilterStatus(''); }}>Clear filters</button>
        )}
      </Filters>

      <MkTable loading={loading} error={error} rows={shown} onOpen={setOpenRow} dim={r => r.status === 'rejected'}
        empty={`Nothing booked to a campaign in ${month.label}${filterCamp || filterEmp || filterStatus || search ? ' for these filters' : ''}. People log campaign hours in My Timesheet.`}
        emptyActions={latest >= 0 && latest !== selectedMY
          ? <button type="button" className="pulse-btn-secondary" onClick={() => setSelectedMY(latest)}>Show {monthOpts[latest].label}</button> : null}
        cols={[
          { label: 'Date', get: r => fmtD(r.date), nowrap: true },
          { label: 'Employee', strong: true, get: r => <>{r.employee_name || '—'}{r.mine ? <span className="mk-muted"> · you</span> : null}</> },
          { label: 'Campaign', get: r => r.campaign_name || '—' },
          { label: 'Task', get: r => r.task_name || '—' },
          { label: 'Hours', get: r => hrs(r.hours), num: true },
          { label: 'Status', get: r => <StatusBadge s={r.status} /> },
          { label: 'Note', get: r => r.rejection_reason || r.description || '—', clip: true },
        ]} />

      {openRow && (
        <RecordDialog title={`${openRow.employee_name || 'Employee'} — ${fmtD(openRow.date)}`} subtitle={openRow.campaign_name}
          badge={<StatusBadge s={openRow.status} />} onClose={() => setOpenRow(null)}
          fields={[
            ['Date', fmtD(openRow.date)],
            ['Employee', `${openRow.employee_name || '—'}${notActive(openRow.employee_status) ? ` (${openRow.employee_status})` : ''}`],
            ['Campaign', openRow.campaign_name || '—'],
            ['Task', openRow.task_name || '—'],
            ['Hours', hrs(openRow.hours)],
            ['Status', STATUS[openRow.status]?.text || openRow.status],
            ['Approved by', openRow.status === 'approved' ? (openRow.approver_name || 'Automatic') : '—'],
            ['Reason sent back', openRow.rejection_reason || '—'],
            ['Note', openRow.description || '—'],
          ]}>
          <p className="mk-muted" style={{ margin: 0 }}>
            To change these hours the employee edits the week in My Timesheet (before it is approved, or after it is sent back).
          </p>
        </RecordDialog>
      )}
    </MkShell>
  );
}
