// frontend/src/features/quality/pages/QualitySettings.jsx
//
// Quality Settings (rebuilt 12 Dec 26). The old page saved 14 setting names
// that did not exist on the server (the save failed or changed nothing). Every
// switch here is a real quality_settings column, and each one says what reads it.
import { useEffect, useState } from 'react';
import { SlidersHorizontal, Save, Undo2 } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { usePageAccess } from '@/hooks/usePageAccess';
import { PageHero, PageShell } from '@/components/pulse-ui';
import { S, errText, useQualityLookups, PickList } from '../components/qualityKit';

function Section({ title, children }) {
  return (
    <div style={{ background: '#fff', border: '1px solid #e5e7eb', borderRadius: 12, padding: 20, marginBottom: 16 }}>
      <h3 style={{ margin: '0 0 14px', fontSize: 14, fontWeight: 700, color: '#374151', borderBottom: '1px solid #f3f4f6', paddingBottom: 10 }}>{title}</h3>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>{children}</div>
    </div>
  );
}
function Row({ label, desc, children }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 16 }}>
      <div><div style={{ fontSize: 13, fontWeight: 500 }}>{label}</div>{desc && <div style={{ fontSize: 12, color: '#9ca3af', marginTop: 2, maxWidth: 560 }}>{desc}</div>}</div>
      <div style={{ flexShrink: 0 }}>{children}</div>
    </div>
  );
}
function Toggle({ value, onChange, disabled }) {
  return (
    <button type="button" role="switch" aria-checked={!!value} disabled={disabled} onClick={onChange}
      style={{ width: 44, height: 24, borderRadius: 12, border: 'none', background: value ? '#6B3FDB' : '#d1d5db', cursor: disabled ? 'default' : 'pointer', position: 'relative', padding: 0 }}>
      <span style={{ position: 'absolute', top: 2, left: value ? 22 : 2, width: 20, height: 20, borderRadius: '50%', background: '#fff', transition: 'left .2s' }} />
    </button>
  );
}

export default function QualitySettings({ embedded = false }) {
  const toast = useToast();
  const { readOnly } = usePageAccess();
  const [s, setS] = useState(null);
  const [orig, setOrig] = useState(null);
  const [saving, setSaving] = useState(false);
  const [lookups] = useQualityLookups();
  useEffect(() => {
    api.get('/quality/settings').then(r => { const d = r.data?.data; setS(d); setOrig(d); }).catch(e => toast.error(errText(e, 'Could not load quality settings')));
  }, [toast]);
  if (!s) return <div style={{ padding: 32, color: '#6b7280' }}>Loading settings…</div>;
  const dirty = JSON.stringify(s) !== JSON.stringify(orig);
  const set = (k, v) => setS(p => ({ ...p, [k]: v }));
  const tog = k => <Toggle disabled={readOnly} value={s[k]} onChange={() => set(k, !s[k])} />;
  const num = (k, min, max, unit) => (
    <span><input type="number" min={min} max={max} disabled={readOnly} value={s[k] ?? ''} onChange={e => set(k, e.target.value === '' ? '' : Number(e.target.value))} style={{ ...S.inp, width: 90 }} /> <span style={S.muted}>{unit}</span></span>
  );
  const save = async () => {
    setSaving(true);
    try { const r = await api.put('/quality/settings', s); setS(r.data?.data); setOrig(r.data?.data); toast.success('Quality settings saved'); }
    catch (e) { toast.error(errText(e, 'Save failed')); }
    finally { setSaving(false); }
  };

  return (
    <PageShell embedded={embedded} dock={embedded ? null : (
      <PageHero icon={SlidersHorizontal} eyebrow="Quality" title="Quality Settings" subtitle="Inspection, NCR, CAPA, calibration and FAT / SAT rules for the company"
        meta={[dirty ? { value: 'Unsaved', label: 'changes pending', tone: 'warn' } : { value: 'Saved', label: 'all changes stored', tone: 'good' }]}
        actions={readOnly ? null : (
          <>
            {dirty && <button className="plh-cta plh-cta--ghost" onClick={() => setS(orig)}><Undo2 size={14} /> Discard</button>}
            <button className="plh-cta" onClick={save} disabled={!dirty || saving}><Save size={14} /> {saving ? 'Saving…' : 'Save settings'}</button>
          </>
        )} />
    )}>
      <Section title="Inspections">
        <Row label="Hold received stock until incoming inspection passes" desc="A GRN's accepted quantity is not added to stock until its incoming inspection / tests pass (or an NCR is closed use-as-is).">{tog('require_iqc_before_stock')}</Row>
        <Row label="Raise an NCR automatically when an inspection or test fails" desc="Supplier, incoming, in-process and final inspections and parameter tests.">{tog('iqc_auto_ncr_on_fail')}</Row>
        <Row label="Default sampling plan" desc="Used when no inspection plan matches the item or supplier (Quality Planning). Blank = inspector types the sample size.">
          <div style={{ width: 300 }}><PickList disabled={readOnly} options={lookups.sampling_plans} value={s.default_sampling_plan_id ?? ''} onChange={id => set('default_sampling_plan_id', id ?? null)} getLabel={p => p.name} placeholder="None" /></div>
        </Row>
        <Row label="Block inspections with an out-of-calibration instrument" desc="An inspection cannot use an instrument whose calibration is overdue or expired.">{tog('calibration_overdue_blocks_inspection')}</Row>
      </Section>
      <Section title="NCR">
        <Row label="NCR number prefix" desc="NCR numbers read PREFIX-YEAR-number (Quality and Procurement).">
          <input disabled={readOnly} value={s.ncr_auto_number_prefix || ''} maxLength={10} onChange={e => set('ncr_auto_number_prefix', e.target.value)} style={{ ...S.inp, width: 120 }} />
        </Row>
        <Row label="NCR must be approved before it can be closed">{tog('ncr_approval_required')}</Row>
        <Row label="Containment action required to approve a major / critical NCR">{tog('ncr_containment_required')}</Row>
        <Row label="Escalate an open critical NCR after" desc="The escalation job notifies Quality management.">{num('ncr_escalate_critical_mins', 5, 10080, 'minutes')}</Row>
      </Section>
      <Section title="CAPA">
        <Row label="Default CAPA due in" desc="Used when a CAPA is raised without a due date.">{num('capa_default_due_days', 1, 365, 'days')}</Row>
        <Row label="NCR closes only after its CAPAs are verified" desc="Off: completed CAPAs are enough.">{tog('capa_verification_required')}</Row>
        <Row label="Notify the CAPA owner when assigned">{tog('capa_auto_notify_assignee')}</Row>
        <Row label="Remind owners of overdue CAPAs every" desc="0 = no reminders.">{num('capa_overdue_notify_days', 0, 90, 'days')}</Row>
      </Section>
      <Section title="Calibration">
        <Row label="Calibration alert window" desc="Instruments due within this many days show as Due and get an alert.">{num('calibration_alert_days', 1, 365, 'days')}</Row>
      </Section>
      <Section title="FAT / SAT and dispatch">
        <Row label="Dispatch needs a passed FAT" desc="The dispatch gate holds an order whose product has no passed FAT.">{tog('fat_dispatch_gate')}</Row>
        <Row label="All FAT punch points closed before dispatch">{tog('fat_punch_point_closure_req')}</Row>
        <Row label="FAT must be customer-witnessed">{tog('fat_customer_witness_req')}</Row>
        <Row label="A SAT passes only with the customer's acceptance">{tog('sat_customer_signoff_req')}</Row>
      </Section>
    </PageShell>
  );
}
