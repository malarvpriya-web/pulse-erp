import { useState, useEffect } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { PageHero, PageShell } from '@/components/pulse-ui';

const PURPLE = '#6B3FDB';
const LIGHT  = '#f5f3ff';
const BORDER = '#e9e4ff';

/*
 * Only settings something reads (2026-11-25). The earlier screen also offered
 * review frequency, review windows, rating scale, PIP / promotion thresholds,
 * goal caps, cascading, skip-level and goal-deadline reminders — none of them
 * was read anywhere, so they were removed. Review dates live on each cycle
 * (Cycles & Goals → Review Cycles); ratings are always 1–5.
 */
// Same defaults as the server (backend/src/shared/performanceScorecard.js).
const DEFAULT_BEHAVIOUR = [
  { key: 'job_knowledge', label: 'Job knowledge & skills', max: 8, hint: 'Knows the work, the product and the tools; needs little supervision' },
  { key: 'quality', label: 'Quality of work', max: 8, hint: 'Accurate, right first time, follows the process and standards' },
  { key: 'communication', label: 'Communication', max: 7, hint: 'Clear, timely updates; listens; reports problems early' },
  { key: 'team_coordination', label: 'Team coordination', max: 7, hint: 'Works with other people and departments; helps colleagues' },
  { key: 'ownership', label: 'Ownership & initiative', max: 7, hint: 'Takes responsibility, follows through, suggests improvements' },
  { key: 'customer_focus', label: 'Customer focus', max: 7, hint: 'Internal and external customers: responsive, keeps commitments' },
  { key: 'discipline_safety', label: 'Discipline & safety', max: 6, hint: 'Follows company rules, conduct and safety practices' },
];
const SYSTEM_KEYS = ['marks_goals', 'marks_tasks', 'marks_attendance', 'marks_leave', 'marks_training'];
const SYSTEM_DEFAULT = { marks_goals: 20, marks_tasks: 10, marks_attendance: 10, marks_leave: 5, marks_training: 5 };
const r1 = (v) => Math.round(v * 10) / 10;
const sysVal = (st, k) => (st[k] === '' || st[k] == null || !Number.isFinite(Number(st[k])) ? SYSTEM_DEFAULT[k] : Number(st[k]));
const systemSum = (st) => r1(SYSTEM_KEYS.reduce((a, k) => a + sysVal(st, k), 0));
const behaviourSum = (list) => r1(list.reduce((a, p) => a + (Number(p.max) || 0), 0));

const SECTIONS = [
  {
    id: 'marks',
    title: 'System marks (50 of 100)',
    icon: '⚖️',
    note: 'Worked out from live data for the review cycle — nobody types them. Goals, tasks and training earn their % of the marks; attendance and leave use the rating tables in Attendance → Settings. A part with no data is left out and the rest scaled to 50. The five must add up to 50; 0 leaves a part out.',
    fields: [
      { key: 'marks_goals', label: 'Goals', type: 'number', placeholder: '20', default: 20 },
      { key: 'marks_tasks', label: 'Task completion', type: 'number', placeholder: '10', default: 10 },
      { key: 'marks_attendance', label: 'Attendance & punctuality', type: 'number', placeholder: '10', default: 10 },
      { key: 'marks_leave', label: 'Leave', type: 'number', placeholder: '5', default: 5 },
      { key: 'marks_training', label: 'Training completed', type: 'number', placeholder: '5', default: 5 },
    ],
  },
  {
    id: 'notifications',
    title: 'Notifications',
    icon: '🔔',
    fields: [
      { key: 'notify_review_due', label: 'Tell employees and managers when a cycle is sent out', type: 'toggle', default: true },
      { key: 'notify_rating_published', label: 'Tell the employee when the super admin approves', type: 'toggle', default: true },
    ],
  },
  {
    id: 'visibility',
    title: 'Visibility',
    icon: '👁️',
    fields: [
      { key: 'employee_can_view_rating', label: 'Employee sees their final rating once approved', type: 'toggle', default: true },
    ],
  },
];

export default function PerformanceSettings({ setPage }) {
  const [settings, setSettings] = useState({});
  const [saving, setSaving] = useState(false);
  // 'loading' | 'ready' | 'error'. POST /settings/performance REPLACES the
  // stored blob, so Save must send the blob it read plus the edits. Before the
  // read succeeds there is no such blob: the form used to render (and Save
  // post) `{}` while loading and after a swallowed failure, wiping every saved
  // key. So the form and Save exist only once the read has succeeded.
  // GET answers 200 {} when nothing is saved, 500 when the read fails (§200).
  const [loadState, setLoadState] = useState('loading');
  const [loadError, setLoadError] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const toast = useToast();

  useEffect(() => {
    let alive = true;
    setLoadState('loading');
    setLoadError(null);
    api.get('/settings/performance').then(r => {
      if (!alive) return;
      const body = r?.data ?? {};
      // An HTML error page or an array is not a settings blob.
      if (typeof body !== 'object' || Array.isArray(body)) {
        setLoadError('the server returned something that is not a settings object');
        setLoadState('error');
        return;
      }
      setSettings(body);
      setLoadState('ready');
    }).catch(err => {
      if (!alive) return;
      setLoadError(err?.response?.data?.message || err?.response?.data?.error || err?.message || 'request failed');
      setLoadState('error');
    });
    return () => { alive = false; };
  }, [attempt]);

  const behaviour = Array.isArray(settings.behaviour_params) ? settings.behaviour_params : DEFAULT_BEHAVIOUR;
  const setBehaviour = (list) => setSettings((st) => ({ ...st, behaviour_params: list }));

  const save = async () => {
    if (loadState !== 'ready') return;   // never save over settings that did not load
    // Both halves of the 100 must be whole: 50 system + 50 manager.
    if (systemSum(settings) !== 50) { toast.error(`System marks add up to ${systemSum(settings)} — they must add up to 50`); return; }
    if (behaviour.some((p) => !String(p.label || '').trim() || !(Number(p.max) > 0))) { toast.error('Every behaviour parameter needs a name and marks'); return; }
    if (behaviourSum(behaviour) !== 50) { toast.error(`Behaviour marks add up to ${behaviourSum(behaviour)} — they must add up to 50`); return; }
    setSaving(true);
    try {
      await api.post('/settings/performance', settings);

      toast.success('Performance settings saved');
    } catch {
      toast.error('Failed to save settings');
    } finally { setSaving(false); }
  };

  const set = (key, val) => setSettings(s => ({ ...s, [key]: val }));

  return (
    <PageShell dock={
      <PageHero
        icon={SlidersHorizontal}
        eyebrow="Performance"
        title="Performance Settings"
        subtitle="Appraisal marks (system 50 + manager 50), notifications and rating visibility."
      />
    }>

      {loadState === 'loading' && (
        <div style={{ padding: 40, textAlign: 'center', color: '#9ca3af', fontSize: 14 }}>Loading settings…</div>
      )}

      {loadState === 'error' && (
        <div role="alert" style={{ maxWidth: 740, padding: '14px 16px', borderRadius: 8, background: '#fef2f2',
          border: '1px solid #fecaca', color: '#991b1b', fontSize: 13 }}>
          Could not load the saved Performance settings ({loadError}). They are not shown and cannot be saved
          until they load, so nothing can overwrite them.
          <div style={{ marginTop: 10 }}>
            <button onClick={() => setAttempt(a => a + 1)} style={{ padding: '7px 16px', borderRadius: 7,
              border: '1px solid #fecaca', background: '#fff', color: '#991b1b', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>
              Retry
            </button>
          </div>
        </div>
      )}

      {loadState === 'ready' && <>
      {SECTIONS.map(section => (
        <div key={section.id} style={{ background: '#fff', border: `1px solid ${BORDER}`, borderRadius: 12, padding: 20, marginBottom: 16 }}>
          <h3 style={{ fontWeight: 700, fontSize: 15, color: '#1f2937', margin: '0 0 16px', display: 'flex', alignItems: 'center', gap: 8 }}>
            <span>{section.icon}</span>{section.title}
            {section.id === 'marks' && (
              <span style={{ marginLeft: 'auto', fontSize: 13, fontWeight: 600, color: systemSum(settings) === 50 ? '#16a34a' : '#dc2626' }}>
                Total {systemSum(settings)} / 50
              </span>
            )}
          </h3>
          {section.note && <p style={{ fontSize: 12, color: '#6b7280', margin: '-8px 0 14px' }}>{section.note}</p>}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 16 }}>
            {section.fields.map(field => (
              <div key={field.key}>
                <label style={{ display: 'block', fontSize: 13, fontWeight: 600, color: '#374151', marginBottom: 6 }}>{field.label}</label>
                {field.type === 'toggle' ? (
                  <button
                    type="button"
                    onClick={() => set(field.key, !(settings[field.key] ?? field.default))}
                    style={{ display: 'flex', alignItems: 'center', gap: 8, background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}
                  >
                    <div style={{
                      width: 42, height: 24, borderRadius: 12, flexShrink: 0, position: 'relative',
                      background: (settings[field.key] ?? field.default) ? PURPLE : '#d1d5db',
                      transition: 'background 0.2s',
                    }}>
                      <div style={{
                        position: 'absolute', top: 3,
                        left: (settings[field.key] ?? field.default) ? 21 : 3,
                        width: 18, height: 18, borderRadius: '50%', background: '#fff',
                        transition: 'left 0.2s', boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                      }} />
                    </div>
                    <span style={{ fontSize: 13, fontWeight: (settings[field.key] ?? field.default) ? 600 : 400, color: (settings[field.key] ?? field.default) ? PURPLE : '#9ca3af' }}>
                      {(settings[field.key] ?? field.default) ? 'Enabled' : 'Disabled'}
                    </span>
                  </button>
                ) : field.type === 'select' ? (
                  <select value={settings[field.key] || ''} onChange={e => set(field.key, e.target.value)} style={{ width: '100%', padding: '8px 10px', borderRadius: 8, border: `1px solid ${BORDER}`, fontSize: 13 }}>
                    <option value="">Select…</option>
                    {field.options.map(o => <option key={o} value={o}>{o}</option>)}
                  </select>
                ) : (
                  <input type={field.type} min={field.type === 'number' ? 0 : undefined} value={settings[field.key] ?? ''} onChange={e => set(field.key, e.target.value)} placeholder={field.placeholder} style={{ width: '100%', padding: '8px 10px', borderRadius: 8, border: `1px solid ${BORDER}`, fontSize: 13, boxSizing: 'border-box' }} />
                )}
              </div>
            ))}
          </div>
        </div>
      ))}

      <div style={{ background: '#fff', border: `1px solid ${BORDER}`, borderRadius: 12, padding: 20, marginBottom: 16 }} data-testid="behaviour-params">
        <h3 style={{ fontWeight: 700, fontSize: 15, color: '#1f2937', margin: '0 0 6px', display: 'flex', alignItems: 'center', gap: 8 }}>
          <span>🤝</span>Manager&apos;s behaviour marks (50 of 100)
          <span style={{ marginLeft: 'auto', fontSize: 13, fontWeight: 600, color: behaviourSum(behaviour) === 50 ? '#16a34a' : '#dc2626' }}>
            Total {behaviourSum(behaviour)} / 50
          </span>
        </h3>
        <p style={{ fontSize: 12, color: '#6b7280', margin: '0 0 12px' }}>
          The manager rates each one 1–5 stars; it earns stars ÷ 5 of its marks. Total (system + manager) ÷ 20 is the suggested 1–5 final rating.
          {' '}Changing these affects reviews submitted from now on; submitted ones keep the marks they were given.
        </p>
        {behaviour.map((p, i) => (
          <div key={p.key} style={{ display: 'grid', gridTemplateColumns: 'minmax(160px, 1fr) minmax(200px, 2fr) 80px 32px', gap: 8, marginBottom: 8, alignItems: 'center' }}>
            <input aria-label={`Parameter ${i + 1} name`} value={p.label} placeholder="Name"
              onChange={(e) => setBehaviour(behaviour.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))}
              style={{ padding: '8px 10px', borderRadius: 8, border: `1px solid ${BORDER}`, fontSize: 13 }} />
            <input aria-label={`Parameter ${i + 1} guidance`} value={p.hint || ''} placeholder="What the manager looks for"
              onChange={(e) => setBehaviour(behaviour.map((x, j) => (j === i ? { ...x, hint: e.target.value } : x)))}
              style={{ padding: '8px 10px', borderRadius: 8, border: `1px solid ${BORDER}`, fontSize: 13 }} />
            <input aria-label={`Parameter ${i + 1} marks`} type="number" min="1" value={p.max}
              onChange={(e) => setBehaviour(behaviour.map((x, j) => (j === i ? { ...x, max: e.target.value === '' ? '' : Number(e.target.value) } : x)))}
              style={{ padding: '8px 10px', borderRadius: 8, border: `1px solid ${BORDER}`, fontSize: 13 }} />
            <button type="button" aria-label={`Remove ${p.label || 'parameter'}`} disabled={behaviour.length <= 1}
              onClick={() => setBehaviour(behaviour.filter((_, j) => j !== i))}
              style={{ border: 'none', background: 'none', color: '#dc2626', fontSize: 18, cursor: behaviour.length <= 1 ? 'not-allowed' : 'pointer' }}>×</button>
          </div>
        ))}
        <div style={{ display: 'flex', gap: 10, marginTop: 4 }}>
          <button type="button" onClick={() => setBehaviour([...behaviour, { key: `param_${Date.now()}`, label: '', max: 5, hint: '' }])}
            style={{ padding: '7px 14px', borderRadius: 7, border: `1px solid ${BORDER}`, background: LIGHT, color: PURPLE, fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>
            + Add parameter
          </button>
          <button type="button" onClick={() => setBehaviour(DEFAULT_BEHAVIOUR)}
            style={{ padding: '7px 14px', borderRadius: 7, border: `1px solid ${BORDER}`, background: '#fff', color: '#374151', fontSize: 13, cursor: 'pointer' }}>
            Reset to the standard list
          </button>
        </div>
      </div>

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 12 }}>
        <button onClick={() => setPage?.('PerformanceReviews')} style={{ padding: '10px 24px', borderRadius: 8, border: `1px solid ${BORDER}`, background: '#fff', color: '#374151', fontWeight: 600, fontSize: 14, cursor: 'pointer' }}>Cancel</button>
        <button onClick={save} disabled={saving} style={{ padding: '10px 24px', borderRadius: 8, background: saving ? '#d1d5db' : PURPLE, color: '#fff', fontWeight: 700, fontSize: 14, border: 'none', cursor: saving ? 'not-allowed' : 'pointer' }}>{saving ? 'Saving…' : 'Save Settings'}</button>
      </div>
      </>}
    </PageShell>
  );
}
