/**
 * MarketingSettings — only settings that take effect (3 Dec 26).
 *
 * Before: 14 settings were saved to marketing_settings and NOTHING read any of
 * them. Now each one shown here is used:
 *   default_campaign_type    — New campaign, when no type is picked
 *   default_owner_id         — New campaign, when no owner is picked
 *   campaign_prefix / _next  — the campaign number (CAMP-1006 …)
 *   budget_alert_threshold   — the budget alert on each campaign card
 *   default_pursuit_priority — New target account, when no priority is picked
 * The rest (financial year — the company FY is used; auto-assign tasks;
 * notification toggles; auto-close; lead expiry; currency) had no behaviour
 * behind them and are no longer offered. Their columns are left untouched.
 */
import { useEffect, useState } from 'react';
import { Settings, AlertCircle, Hash, Briefcase } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { usePageAccess } from '@/hooks/usePageAccess';
import ReadOnlyBanner from '@/components/ReadOnlyBanner';
import { PageHero, PageShell } from '@/components/pulse-ui';
import { CAMPAIGN_TYPES, PRIORITIES, label, withCurrent } from '../marketingShared';
import '../marketing.css';

const KEYS = ['default_campaign_type', 'default_owner_id', 'campaign_prefix', 'campaign_next', 'budget_alert_threshold', 'default_pursuit_priority'];
function Section({ icon: Icon, title, children }) {
  return (
    <div className="mk-card">
      <div className="mk-card-head"><span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><Icon size={16} /> {title}</span></div>
      {children}
    </div>
  );
}
function Row({ label: text, hint, children }) {
  return (
    <div className="mk-set-row">
      <div className="mk-set-row-text"><strong>{text}</strong>{hint && <span>{hint}</span>}</div>
      <div>{children}</div>
    </div>
  );
}

export default function MarketingSettings() {
  const { readOnly } = usePageAccess();
  const toast = useToast();
  const [full, setFull] = useState(null);       // the whole row — a save keeps every column
  const [form, setForm] = useState(null);
  const [employees, setEmployees] = useState([]);
  const [saving, setSaving] = useState(false);

  const pick = d => Object.fromEntries(KEYS.map(k => [k, d?.[k] ?? '']));

  useEffect(() => {
    api.get('/marketing/settings').then(r => { setFull(r.data || {}); setForm(pick(r.data || {})); })
      .catch(() => toast.error('Could not load Marketing Settings'));
    api.get('/employees').then(r => { const d = r.data; setEmployees(Array.isArray(d) ? d : (d?.employees || d?.data || [])); }).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (!form) return <PageShell dock={<PageHero icon={Settings} eyebrow="Marketing" title="Marketing Settings" />}><div className="mk-card"><div className="mk-empty">Loading…</div></div></PageShell>;

  const dirty = JSON.stringify(form) !== JSON.stringify(pick(full));
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));

  const save = async () => {
    const pct = Number(form.budget_alert_threshold);
    if (!(pct >= 1 && pct <= 100)) return toast.error('Budget alert must be between 1 and 100%');
    if (!String(form.campaign_prefix || '').trim()) return toast.error('Campaign number prefix is required');
    if (!(Number(form.campaign_next) >= 1)) return toast.error('Next campaign number must be 1 or more');
    setSaving(true);
    try {
      const body = { ...full, ...form, budget_alert_threshold: pct, campaign_next: Number(form.campaign_next),
        campaign_prefix: String(form.campaign_prefix).trim(), default_owner_id: form.default_owner_id || null,
        fiscal_year_start: Number(full?.fiscal_year_start) || 4 };
      const { data } = await api.put('/marketing/settings', body);
      setFull(data || body); setForm(pick(data || body));
      toast.success('Marketing settings saved');
    } catch (e) { toast.error(e.response?.data?.error || 'Save failed'); } finally { setSaving(false); }
  };

  return (
    <PageShell dock={
      <PageHero icon={Settings} eyebrow="Marketing" title="Marketing Settings"
        subtitle="Defaults for new campaigns and target accounts, campaign numbering and the budget alert"
        actions={!readOnly && <button className="plh-cta" onClick={save} disabled={!dirty || saving}>{saving ? 'Saving…' : 'Save changes'}</button>} />
    }>
      {readOnly && <ReadOnlyBanner />}
      <Section icon={Settings} title="New campaign defaults">
        <Row label="Campaign type" hint="Used when a new campaign is created without choosing a type.">
          <select value={form.default_campaign_type} disabled={readOnly} onChange={e => set('default_campaign_type', e.target.value)}>
            {withCurrent(CAMPAIGN_TYPES, form.default_campaign_type).map(t => <option key={t} value={t}>{label(t)}</option>)}
          </select>
        </Row>
        <Row label="Campaign owner" hint="Used when a new campaign is created without an owner.">
          <select value={form.default_owner_id || ''} disabled={readOnly} onChange={e => set('default_owner_id', e.target.value)}>
            <option value="">— None —</option>
            {employees.map(e => <option key={e.id} value={e.id}>{e.name || `${e.first_name || ''} ${e.last_name || ''}`.trim()}</option>)}
          </select>
        </Row>
      </Section>
      <Section icon={Hash} title="Campaign numbering">
        <Row label="Prefix" hint={`Next campaign will be ${String(form.campaign_prefix || 'CAMP').trim()}-${form.campaign_next || 1}.`}>
          <input value={form.campaign_prefix} disabled={readOnly} maxLength={12} onChange={e => set('campaign_prefix', e.target.value.toUpperCase())} />
        </Row>
        <Row label="Next number" hint="Advances by one with every campaign. Lowering it below a number already used is refused by the database.">
          <input type="number" min={1} value={form.campaign_next} disabled={readOnly} onChange={e => set('campaign_next', e.target.value)} />
        </Row>
      </Section>
      <Section icon={AlertCircle} title="Budget alert">
        <Row label="Warn when spend reaches" hint="A campaign's spend turns red in the Campaigns list once its spend reaches this share of its budget.">
          <span><input type="number" min={1} max={100} className="mk-narrow" value={form.budget_alert_threshold} disabled={readOnly} onChange={e => set('budget_alert_threshold', e.target.value)} /> %</span>
        </Row>
      </Section>
      <Section icon={Briefcase} title="Target accounts">
        <Row label="Default priority" hint="Used when a target account is added without choosing a priority.">
          <select value={form.default_pursuit_priority} disabled={readOnly} onChange={e => set('default_pursuit_priority', e.target.value)}>
            {withCurrent(PRIORITIES, form.default_pursuit_priority).map(p => <option key={p} value={p}>{label(p)}</option>)}
          </select>
        </Row>
      </Section>
    </PageShell>
  );
}
