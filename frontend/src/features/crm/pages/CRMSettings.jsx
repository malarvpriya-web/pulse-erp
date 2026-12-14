/**
 * CRMSettings — the ONE CRM settings page (3 Dec 26).
 *
 * Before: CRM Settings (6 tabs, 24 settings) and Analysis & Automation →
 * Pipeline Automation (stages, scoring, assignment, sequences, win/loss) both
 * configured the pipeline. Owner decision: one settings hub.
 *
 * Only settings the system actually READS are shown. An audit of crm_settings
 * found 18 of the 24 keys were saved and never used by anything (deal scoring,
 * lead lifetime, duplicate detection, reminders, lead sources — those come from
 * Master Setup — status lists, probability auto-update, win/loss toggles, click
 * tracking, BCC, stale alerts, auto-close, report period, include-lost,
 * currency). They are no longer offered; the columns are left untouched.
 *
 * The financial-year start used to be written to a column nothing read
 * (fiscal_year_start) while every report read fiscal_year_start_month — the
 * server now writes both.
 *
 * Email sequences moved to Marketing → Journeys.
 */
import { useEffect, useMemo, useState, lazy, Suspense } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Settings, GitBranch, Target, Users, Scale, Inbox } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { usePageAccess } from '@/hooks/usePageAccess';
import ReadOnlyBanner from '@/components/ReadOnlyBanner';
import { PageHero, PageShell } from '@/components/pulse-ui';

const PipelineStagesTab = lazy(() => import('./PipelineAutomation').then(m => ({ default: m.PipelineStagesTab })));
const LeadScoringTab    = lazy(() => import('./PipelineAutomation').then(m => ({ default: m.LeadScoringTab })));
const AutoAssignmentTab = lazy(() => import('./PipelineAutomation').then(m => ({ default: m.AutoAssignmentTab })));
const SharedMailboxesTab = lazy(() => import('../components/SharedMailboxesTab'));
const WinLossTab        = lazy(() => import('./PipelineAutomation').then(m => ({ default: m.WinLossTab })));

// `page` = the permission unit each tab belongs to (nav.hubs.test reads this):
// the pipeline tabs are what PipelineAutomation used to be.
export const TABS = [
  { id: 'general',    label: 'General',            icon: Settings,  page: 'CRMSettings' },
  { id: 'stages',     label: 'Pipeline stages',    icon: GitBranch, page: 'PipelineAutomation' },
  { id: 'scoring',    label: 'Lead scoring',       icon: Target,    page: 'PipelineAutomation' },
  { id: 'assignment', label: 'Auto-assignment',    icon: Users,     page: 'PipelineAutomation' },
  { id: 'winloss',    label: 'Win / loss reasons', icon: Scale,     page: 'PipelineAutomation' },
  // info@ / sales@ / enquiry@ read into CRM (8 Dec 26)
  { id: 'mailboxes',  label: 'Shared mailboxes',   icon: Inbox,     page: 'CRMSettings' },
];
const IDS = TABS.map(t => t.id);

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const CLOSE_FIELDS = [
  { key: 'value',               label: 'Deal value' },
  { key: 'expected_close_date', label: 'Expected close date' },
  { key: 'probability',         label: 'Probability' },
  { key: 'account',             label: 'Customer account' },
];
const ASSIGN_METHODS = [
  { value: 'manual',        label: 'Manual — nobody is assigned automatically' },
  { value: 'round_robin',   label: 'Round robin across the sales team' },
  { value: 'load_balanced', label: 'Load balanced — fewest open enquiries first' },
  { value: 'territory',     label: 'Assignment rules and territories only (no rotation)' },
];

const card = { background: '#fff', border: '1px solid #f0f0f4', borderRadius: 12, padding: 20 };
const rowStyle = { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 24, padding: '14px 0', borderBottom: '1px solid #f5f5f8' };
const input = { padding: '7px 10px', border: '1px solid #e5e7eb', borderRadius: 8, fontSize: 13, minWidth: 260, background: '#fff' };

function Row({ label, desc, children }) {
  return (
    <div style={rowStyle}>
      <div style={{ maxWidth: 520 }}>
        <div style={{ fontSize: 14, fontWeight: 600, color: '#111827' }}>{label}</div>
        {desc && <div style={{ fontSize: 12, color: '#6b7280', marginTop: 3 }}>{desc}</div>}
      </div>
      <div>{children}</div>
    </div>
  );
}

function GeneralTab({ readOnly }) {
  const toast = useToast();
  const [loaded, setLoaded] = useState(null);   // the full row, so a save keeps every column
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api.get('/crm/settings').then(r => {
      const d = r.data?.data || {};
      const f = {
        fiscal_year_start: d.fiscal_year_start_month ?? d.fiscal_year_start ?? 4,
        required_fields_to_close: Array.isArray(d.required_fields_to_close) ? d.required_fields_to_close : ['value', 'expected_close_date'],
        auto_assign_owner: !!d.auto_assign_owner,
        lead_assignment_method: d.lead_assignment_method || 'manual',
        auto_score_on_create: d.auto_score_on_create ?? true,
        email_open_tracking: !!d.email_open_tracking,
      };
      setLoaded(d); setForm(f);
    }).catch(() => toast.error('Could not load CRM settings'));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const dirty = useMemo(() => loaded && form && JSON.stringify(form) !== JSON.stringify({
    fiscal_year_start: loaded.fiscal_year_start_month ?? loaded.fiscal_year_start ?? 4,
    required_fields_to_close: loaded.required_fields_to_close || ['value', 'expected_close_date'],
    auto_assign_owner: !!loaded.auto_assign_owner,
    lead_assignment_method: loaded.lead_assignment_method || 'manual',
    auto_score_on_create: loaded.auto_score_on_create ?? true,
    email_open_tracking: !!loaded.email_open_tracking,
  }), [loaded, form]);

  if (!form) return <div style={{ padding: 40, textAlign: 'center', color: '#9ca3af' }}>Loading…</div>;
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));
  const toggleClose = k => set('required_fields_to_close',
    form.required_fields_to_close.includes(k) ? form.required_fields_to_close.filter(x => x !== k) : [...form.required_fields_to_close, k]);

  const save = async () => {
    setSaving(true);
    try {
      const { data } = await api.put('/crm/settings', { ...loaded, ...form, fiscal_year_start: Number(form.fiscal_year_start) });
      setLoaded(data?.data || { ...loaded, ...form, fiscal_year_start_month: Number(form.fiscal_year_start) });
      toast.success('CRM settings saved');
    } catch (e) { toast.error(e.response?.data?.error || 'Save failed'); } finally { setSaving(false); }
  };

  return (
    <div style={card}>
      <Row label="Financial year starts in" desc="Drives the year on the CRM dashboard, the IEM grid and the opportunity table.">
        <select style={input} value={form.fiscal_year_start} disabled={readOnly} onChange={e => set('fiscal_year_start', Number(e.target.value))}>
          {MONTHS.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
        </select>
      </Row>
      <Row label="Required before a deal can be created or closed" desc="The server refuses an opportunity missing any ticked field.">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {CLOSE_FIELDS.map(f => (
            <label key={f.key} style={{ fontSize: 13, display: 'inline-flex', gap: 8, alignItems: 'center' }}>
              <input type="checkbox" disabled={readOnly} checked={form.required_fields_to_close.includes(f.key)} onChange={() => toggleClose(f.key)} /> {f.label}
            </label>
          ))}
        </div>
      </Row>
      <Row label="Assign an owner automatically" desc="When an enquiry or opportunity is created without an owner, pick one using the method below and the Auto-assignment rules.">
        <input type="checkbox" disabled={readOnly} checked={form.auto_assign_owner} onChange={e => set('auto_assign_owner', e.target.checked)} />
      </Row>
      <Row label="Assignment method" desc="Used only when automatic assignment is on.">
        <select style={input} value={form.lead_assignment_method} disabled={readOnly || !form.auto_assign_owner} onChange={e => set('lead_assignment_method', e.target.value)}>
          {ASSIGN_METHODS.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
        </select>
      </Row>
      <Row label="Score enquiries automatically" desc="Applies the Lead scoring rules when an enquiry is created or edited. Use “Re-score all” under Lead scoring after changing the rules.">
        <input type="checkbox" disabled={readOnly} checked={form.auto_score_on_create} onChange={e => set('auto_score_on_create', e.target.checked)} />
      </Row>
      <Row label="Track email opens" desc="Adds an open-tracking pixel to CRM and journey emails. Off by default.">
        <input type="checkbox" disabled={readOnly} checked={form.email_open_tracking} onChange={e => set('email_open_tracking', e.target.checked)} />
      </Row>
      {!readOnly && (
        <div style={{ display: 'flex', justifyContent: 'flex-end', paddingTop: 16 }}>
          <button className="pulse-btn-primary" onClick={save} disabled={!dirty || saving}>{saving ? 'Saving…' : 'Save changes'}</button>
        </div>
      )}
    </div>
  );
}

/** Settings → Lead scoring: apply today's rules to every open enquiry. */
function RescoreBar({ readOnly }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const r = await api.post('/crm/lead-scoring-rules/rescore');
      toast.success(r.data?.message || 'Enquiries re-scored');
    } catch (e) { toast.error(e?.response?.data?.error || 'Could not re-score'); }
    finally { setBusy(false); }
  };
  return (
    <div style={{ ...card, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16, marginBottom: 16, flexWrap: 'wrap' }}>
      <div style={{ fontSize: 13, color: '#4b5563' }}>Changed a rule? Apply the rules below to every open enquiry now.</div>
      {!readOnly && <button type="button" className="pulse-btn-primary" disabled={busy} onClick={run}>{busy ? 'Re-scoring…' : 'Re-score all enquiries'}</button>}
    </div>
  );
}

export default function CRMSettings() {
  const { readOnly } = usePageAccess();
  const [sp, setSp] = useSearchParams();
  const urlTab = sp.get('tab');
  const [active, setActive] = useState(IDS.includes(urlTab) ? urlTab : 'general');
  useEffect(() => { if (IDS.includes(urlTab) && urlTab !== active) setActive(urlTab); }, [urlTab]); // eslint-disable-line react-hooks/exhaustive-deps
  const go = id => { setActive(id); setSp({ tab: id }, { replace: true }); };

  return (
    <PageShell dock={
      <PageHero
        icon={Settings}
        eyebrow="CRM"
        title="CRM Settings"
        subtitle="Financial year, required fields, assignment, scoring, pipeline stages and win/loss reasons — in one place"
        actions={TABS.map(({ id, label, icon: Icon }) => (
          <button key={id} type="button" role="tab" aria-selected={active === id}
            className={`plh-cta${active === id ? '' : ' plh-cta--ghost'}`} onClick={() => go(id)}>
            <Icon size={14} />{label}
          </button>
        ))}
      />
    }>
      {readOnly && <ReadOnlyBanner />}
      <Suspense fallback={<div style={{ padding: 40, textAlign: 'center', color: '#9ca3af' }}>Loading…</div>}>
        {active === 'general'    && <GeneralTab readOnly={readOnly} />}
        {/* View-only (8 Dec 26): the pipeline tabs ignored it and showed Add /
            Edit / Delete that the server then refused. A disabled fieldset
            switches every control inside them off. */}
        {active === 'mailboxes'  && <SharedMailboxesTab readOnly={readOnly} />}
        {!['general', 'mailboxes'].includes(active) && (
          <fieldset disabled={readOnly} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
            {active === 'stages'     && <PipelineStagesTab />}
            {active === 'scoring'    && <><RescoreBar readOnly={readOnly} /><LeadScoringTab /></>}
            {active === 'assignment' && <AutoAssignmentTab />}
            {active === 'winloss'    && <WinLossTab />}
          </fieldset>
        )}
      </Suspense>
    </PageShell>
  );
}
