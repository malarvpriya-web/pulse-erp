// frontend/src/features/hr/pages/DeviceInventory.jsx
/**
 * Laptops & Desktops — every company machine, what is on it, and whether it
 * meets the company standard (8 Dec 26).
 *
 * Data comes from PulseDeviceCheck.ps1 (public/downloads), which IT runs once
 * while setting up a machine and which then re-checks daily. The server
 * compares each machine with the Software rules on this page.
 *
 * Tabs: Devices · Software rules · Controls · Access log · Set up a device.
 *
 * Controls (migration …10): remote screen view / control through the company's
 * MeshCentral server (admins only, reason required, logged), USB storage lock
 * with a timed unlock per computer (never while the holder is serving notice),
 * NAS drive mapping + Desktop/Documents on the Synology NAS. The script applies
 * them every 15 minutes.
 * Backend: backend/src/modules/assets/itDevices.routes.js (/it-devices).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Laptop, Monitor, ShieldCheck, ShieldAlert, AlertTriangle, WifiOff, UserX, Download, Copy, KeyRound, Plus, Trash2, RefreshCw, MonitorPlay, MousePointerClick, Usb, LogOut } from 'lucide-react';
import api from '@/services/api/client';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import { downloadCsv } from '@/features/employees/csvExport';
import { PageHero, PageShell, StatBand, Stat, rowOpen } from '@/components/pulse-ui';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:5000/api';
/** The Pulse server's own address: remote screens are passed through it (/remote/…). */
const API_ORIGIN = new URL(API_BASE, window.location.href).origin;
/** The one copy of the check script, served by the Pulse server (set-up computers update themselves from it). */
const SCRIPT_URL = `${API_BASE}/it-devices/agent/script`;
const OFFLINE_DAYS = 3;

const COMPLIANCE = {
  compliant:     { label: 'Ready',            bg: 'var(--color-success-bg)', color: 'var(--color-success)' },
  attention:     { label: 'Needs attention',  bg: '#fef3c7',                 color: '#92400e' },
  non_compliant: { label: 'Not ready',        bg: 'var(--color-danger-bg)',  color: 'var(--color-danger)' },
  unknown:       { label: 'Not checked',      bg: '#f3f4f6',                 color: '#6b7280' },
};
const USB_LABEL = { blocked: 'Locked', readonly: 'Read-only', open: 'Open' };
const ACTION_LABEL = { remote_view: 'Viewed screen', remote_control: 'Took control', usb_unlock: 'Unlocked USB', usb_lock: 'Locked USB' };
const errText = (e, fallback) => e?.response?.data?.message || (e?.response?.status === 403 ? 'You do not have access to this. Ask an administrator.' : fallback);
const SEVERITY_COLOR = { high: 'var(--color-danger)', medium: '#92400e', low: '#6b7280' };

function Pill({ bg, color, children, title }) {
  return <span title={title} style={{ background: bg, color, padding: '2px 9px', borderRadius: 20, fontSize: 11, fontWeight: 600, whiteSpace: 'nowrap' }}>{children}</span>;
}
const ComplianceBadge = ({ status }) => {
  const c = COMPLIANCE[status] || COMPLIANCE.unknown;
  return <Pill bg={c.bg} color={c.color}>{c.label}</Pill>;
};

/** DD Mon YY (dates) or DD Mon YY, HH:MM (timestamps). */
function fmt(v, withTime = false) {
  if (!v) return '—';
  const s = String(v);
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s.slice(0, 10)) && s.length <= 10
    ? new Date(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10))
    : new Date(s);
  if (Number.isNaN(d.getTime())) return '—';
  const day = d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' });
  return withTime ? `${day}, ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}` : day;
}
function ago(v) {
  if (!v) return 'never';
  const mins = Math.round((Date.now() - new Date(v).getTime()) / 60000);
  if (mins < 2) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const h = Math.round(mins / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}
const isOffline = (d) => !d.last_seen_at || (Date.now() - new Date(d.last_seen_at).getTime()) > OFFLINE_DAYS * 86400000;
const yesNo = (v, good = true) => (v == null
  ? <span style={{ color: '#9ca3af' }}>Unknown</span>
  : <span style={{ color: v === good ? 'var(--color-success)' : 'var(--color-danger)', fontWeight: 600 }}>{v ? 'On' : 'Off'}</span>);

const card = { background: '#fff', border: '1px solid var(--color-border)', borderRadius: 12, padding: 18 };
const input = { padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: 8, fontSize: 13, background: '#fff', minWidth: 0 };
const th = { textAlign: 'left', padding: '10px 12px', fontSize: 11, fontWeight: 700, color: '#6b7280', textTransform: 'uppercase', letterSpacing: '.03em', borderBottom: '1px solid var(--color-border)', whiteSpace: 'nowrap', background: '#fafafa' };
const td = { padding: '10px 12px', fontSize: 13, borderBottom: '1px solid #f3f4f6', verticalAlign: 'top' };

// ─────────────────────────────────────────────────────────────────────────────
export default function DeviceInventory({ embedded = false }) {
  const [tab, setTab] = useState('devices');
  const [devices, setDevices] = useState([]);
  const [summary, setSummary] = useState({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [toast, setToast] = useState(null);
  const [q, setQ] = useState('');
  const [compliance, setCompliance] = useState('');
  const [type, setType] = useState('');
  const [status, setStatus] = useState('active');
  const [notice, setNotice] = useState(false);
  const [openId, setOpenId] = useState(null);
  const abortRef = useRef(null);

  const notify = (text, kind = 'ok') => { setToast({ text, kind }); setTimeout(() => setToast(null), 3500); };

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams({ status });
      if (compliance) params.set('compliance', compliance);
      if (type) params.set('type', type);
      if (notice) params.set('notice', '1');
      const res = await api.get(`/it-devices?${params}`, { signal: ctrl.signal });
      setDevices(res.data?.data || []);
      setSummary(res.data?.summary || {});
    } catch (e) {
      if (e?.name === 'CanceledError' || e?.code === 'ERR_CANCELED') return;
      setError(e?.response?.data?.message || 'Could not load devices.');
    } finally {
      if (!ctrl.signal.aborted) setLoading(false);
    }
  }, [status, compliance, type, notice]);

  useEffect(() => { load(); return () => abortRef.current?.abort(); }, [load]);

  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return devices;
    return devices.filter((d) => [d.hostname, d.serial_number, d.model, d.manufacturer, d.employee_name, d.employee_code, d.logged_in_user, d.asset_tag]
      .some((v) => String(v || '').toLowerCase().includes(s)));
  }, [devices, q]);

  const exportCsv = () => downloadCsv(
    ['Computer', 'Type', 'Make', 'Model', 'Serial', 'Holder', 'Employee code', 'Status', 'Issues', 'Windows', 'CPU', 'RAM GB', 'Disk free GB', 'Disk total GB', 'Antivirus', 'Firewall', 'BitLocker', 'Programs', 'Last check-in'],
    shown.map((d) => [d.hostname, d.device_type, d.manufacturer, d.model, d.serial_number, d.employee_name || '', d.employee_code || '',
      (COMPLIANCE[d.compliance_status] || COMPLIANCE.unknown).label, (d.issues || []).map((i) => i.text).join('; '),
      `${d.os_name || ''} ${d.os_build || ''}`.trim(), d.cpu, d.ram_gb, d.disk_free_gb, d.disk_total_gb,
      d.antivirus_on == null ? '' : d.antivirus_on ? 'On' : 'Off', d.firewall_on == null ? '' : d.firewall_on ? 'On' : 'Off',
      d.bitlocker_on == null ? '' : d.bitlocker_on ? 'On' : 'Off', d.software_count, fmt(d.last_seen_at, true)]),
    `laptops-desktops-${new Date().toISOString().slice(0, 10)}.csv`);

  const setFilter = (c) => { setTab('devices'); setNotice(false); setCompliance((cur) => (cur === c ? '' : c)); };

  return (
    <PageShell embedded={embedded} dock={
      <PageHero
        icon={Laptop}
        eyebrow="Human Resources"
        title="Laptops & Desktops"
        subtitle="Every company computer: who has it, what is installed, and what is missing"
        actions={<>
          <button className="plh-cta plh-cta--ghost" onClick={load}><RefreshCw size={14} /> Refresh</button>
          {tab === 'devices' && <button className="plh-cta plh-cta--ghost" onClick={exportCsv} disabled={!shown.length}>⤓ Export CSV</button>}
          <button className="plh-cta" onClick={() => setTab('setup')}><Plus size={14} /> Set up a device</button>
        </>}
      />
    }>
      {toast && (
        <div role="status" style={{ position: 'fixed', top: 20, right: 24, zIndex: 10000, padding: '10px 18px', borderRadius: 8, fontSize: 13, fontWeight: 600, boxShadow: '0 4px 12px rgba(0,0,0,.15)',
          background: toast.kind === 'error' ? 'var(--color-danger-bg)' : 'var(--color-success-bg)', color: toast.kind === 'error' ? 'var(--color-danger)' : 'var(--color-success)' }}>{toast.text}</div>
      )}

      <StatBand>
        <Stat icon={Laptop} label="Computers" value={summary.total ?? 0} sub={`${summary.laptops ?? 0} laptops · ${summary.desktops ?? 0} desktops`} index={0} onClick={() => setFilter('')} loading={loading && !devices.length} />
        <Stat icon={ShieldCheck} label="Ready" value={summary.compliant ?? 0} color="#15803d" index={1} onClick={() => setFilter('compliant')} />
        <Stat icon={AlertTriangle} label="Needs attention" value={summary.attention ?? 0} color="#b45309" index={2} onClick={() => setFilter('attention')} />
        <Stat icon={ShieldAlert} label="Not ready" value={summary.non_compliant ?? 0} color="#dc2626" warn={summary.non_compliant > 0} index={3} onClick={() => setFilter('non_compliant')} />
        <Stat icon={WifiOff} label={`No check-in ${OFFLINE_DAYS}+ days`} value={summary.offline ?? 0} color="#6b7280" index={4} onClick={() => setFilter('offline')} />
        <Stat icon={UserX} label="No holder" value={summary.no_holder ?? 0} color="#6b7280" index={5} />
        <Stat icon={LogOut} label="Holder serving notice" value={summary.on_notice ?? 0} color="#b45309" warn={summary.on_notice > 0} index={6}
          sub={summary.usb_unlocked ? `${summary.usb_unlocked} with USB unlocked` : undefined}
          onClick={() => { setTab('devices'); setCompliance(''); setNotice((n) => !n); }} />
      </StatBand>

      <div role="tablist" style={{ display: 'flex', gap: 4, margin: '18px 0 14px', borderBottom: '1px solid var(--color-border)' }}>
        {[['devices', 'Devices'], ['rules', 'Software rules'], ['controls', 'Controls'], ['log', 'Access log'], ['setup', 'Set up a device']].map(([id, label]) => (
          <button key={id} role="tab" aria-selected={tab === id} onClick={() => setTab(id)}
            style={{ background: 'none', border: 'none', padding: '10px 14px', cursor: 'pointer', fontSize: 13, fontWeight: 600,
              color: tab === id ? 'var(--color-primary)' : '#6b7280', borderBottom: `2px solid ${tab === id ? 'var(--color-primary)' : 'transparent'}`, marginBottom: -1 }}>
            {label}
          </button>
        ))}
      </div>

      {tab === 'devices' && (
        <div style={card}>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
            <input style={{ ...input, flex: '1 1 240px' }} placeholder="Search computer, serial, model, employee, asset tag…" value={q} onChange={(e) => setQ(e.target.value)} />
            <select style={input} value={compliance} onChange={(e) => setCompliance(e.target.value)} aria-label="Status filter">
              <option value="">All statuses</option>
              <option value="non_compliant">Not ready</option>
              <option value="attention">Needs attention</option>
              <option value="compliant">Ready</option>
              <option value="offline">No recent check-in</option>
            </select>
            <select style={input} value={type} onChange={(e) => setType(e.target.value)} aria-label="Type filter">
              <option value="">Laptops & desktops</option>
              <option value="Laptop">Laptops</option>
              <option value="Desktop">Desktops</option>
            </select>
            <select style={input} value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Record filter">
              <option value="active">In use</option>
              <option value="retired">Retired</option>
              <option value="all">All</option>
            </select>
          </div>

          {notice && <div style={{ fontSize: 12, marginBottom: 10, color: '#92400e' }}>Showing computers whose holder is serving notice. <button className="pulse-btn-secondary" style={{ padding: '2px 8px' }} onClick={() => setNotice(false)}>Show all</button></div>}
          {error && <div style={{ color: 'var(--color-danger)', fontSize: 13, marginBottom: 10 }}>{error}</div>}
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead><tr>
                <th style={th}>Computer</th><th style={th}>Holder</th><th style={th}>Status</th><th style={th}>What needs doing</th>
                <th style={th}>Specs</th><th style={th}>Security</th><th style={th}>Last check-in</th>
              </tr></thead>
              <tbody>
                {loading && !devices.length && <tr><td style={td} colSpan={7}>Loading…</td></tr>}
                {!loading && !shown.length && (
                  <tr><td style={{ ...td, color: '#6b7280', padding: 28, textAlign: 'center' }} colSpan={7}>
                    {devices.length ? 'No computers match the search.' : <>No computers yet. <button className="pulse-btn-secondary" onClick={() => setTab('setup')}>Set up the first one</button></>}
                  </td></tr>
                )}
                {shown.map((d) => {
                  const TypeIcon = d.device_type === 'Laptop' ? Laptop : Monitor;
                  const issues = d.issues || [];
                  return (
                    <tr key={d.id} {...rowOpen(() => setOpenId(d.id))}>
                      <td style={td}>
                        <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                          <TypeIcon size={16} style={{ color: '#6b7280', marginTop: 2, flexShrink: 0 }} />
                          <div>
                            <div style={{ fontWeight: 600 }}>{d.hostname || '—'}</div>
                            <div style={{ fontSize: 12, color: '#6b7280' }}>{[d.manufacturer, d.model].filter(Boolean).join(' ') || '—'}</div>
                            <div style={{ fontSize: 11, color: '#9ca3af' }}>S/N {d.serial_number || '—'}{d.asset_tag ? ` · Tag ${d.asset_tag}` : ''}</div>
                          </div>
                        </div>
                      </td>
                      <td style={td}>
                        {d.employee_name
                          ? <><div style={{ fontWeight: 500 }}>{d.employee_name}</div><div style={{ fontSize: 12, color: '#6b7280' }}>{d.employee_code}{d.holder_source === 'serial' ? ' · from Asset Management' : ''}</div></>
                          : <span style={{ color: '#9ca3af' }}>Not assigned</span>}
                        {d.logged_in_user && <div style={{ fontSize: 11, color: '#9ca3af' }}>Signed in: {d.logged_in_user}</div>}
                        {d.on_notice && <div style={{ marginTop: 4 }}><Pill bg="#fef3c7" color="#92400e">Serving notice</Pill></div>}
                      </td>
                      <td style={td}>
                        <ComplianceBadge status={d.compliance_status} />
                        {d.status === 'retired' && <div style={{ marginTop: 4 }}><Pill bg="#e5e7eb" color="#374151">Retired</Pill></div>}
                      </td>
                      <td style={{ ...td, maxWidth: 320 }}>
                        {!issues.length ? <span style={{ color: 'var(--color-success)' }}>Nothing</span> : (
                          <ul style={{ margin: 0, paddingLeft: 16, fontSize: 12 }}>
                            {issues.slice(0, 3).map((i, k) => <li key={k} style={{ color: SEVERITY_COLOR[i.severity] }}>{i.text}</li>)}
                            {issues.length > 3 && <li style={{ color: '#6b7280', listStyle: 'none', marginLeft: -16 }}>+{issues.length - 3} more</li>}
                          </ul>
                        )}
                      </td>
                      <td style={{ ...td, fontSize: 12, color: '#374151', whiteSpace: 'nowrap' }}>
                        <div>{d.ram_gb ? `${d.ram_gb} GB RAM` : '—'}</div>
                        <div>{d.disk_free_gb != null ? `${d.disk_free_gb} / ${d.disk_total_gb} GB free` : '—'}</div>
                        <div style={{ color: '#6b7280' }}>{d.software_count} programs</div>
                      </td>
                      <td style={{ ...td, fontSize: 12, whiteSpace: 'nowrap' }}>
                        <div>Antivirus {yesNo(d.antivirus_on)}</div>
                        <div>Firewall {yesNo(d.firewall_on)}</div>
                        <div>BitLocker {yesNo(d.bitlocker_on)}</div>
                        <div>USB {d.usb_unlock_until && new Date(d.usb_unlock_until) > new Date()
                          ? <span style={{ color: '#b45309', fontWeight: 600 }}>Unlocked</span>
                          : d.usb_state ? <span style={{ color: d.usb_state === 'open' ? 'var(--color-danger)' : 'var(--color-success)', fontWeight: 600 }}>{USB_LABEL[d.usb_state]}</span>
                          : <span style={{ color: '#9ca3af' }}>Unknown</span>}</div>
                      </td>
                      <td style={{ ...td, fontSize: 12, whiteSpace: 'nowrap' }}>
                        <div style={{ color: isOffline(d) ? 'var(--color-danger)' : '#374151', fontWeight: isOffline(d) ? 600 : 400 }}>{ago(d.last_seen_at)}</div>
                        <div style={{ color: '#9ca3af' }}>{fmt(d.last_seen_at, true)}</div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'rules' && <RulesTab notify={notify} onChanged={load} />}
      {tab === 'controls' && <ControlsTab notify={notify} />}
      {tab === 'log' && <AccessLogTab notify={notify} onOpen={setOpenId} />}
      {tab === 'setup' && <SetupTab notify={notify} />}

      {openId && <DeviceDialog id={openId} onClose={() => setOpenId(null)} onChanged={load} notify={notify} />}
    </PageShell>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// One machine
// ─────────────────────────────────────────────────────────────────────────────
function DeviceDialog({ id, onClose, onChanged, notify }) {
  const [d, setD] = useState(null);
  const [err, setErr] = useState('');
  const [section, setSection] = useState('overview');
  const [swQ, setSwQ] = useState('');
  const [employees, setEmployees] = useState([]);
  const [holder, setHolder] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState(null);
  const [remote, setRemote] = useState(null); // { mode, reason }
  const [screen, setScreen] = useState(null); // { src, mode } — the computer's screen, shown inside Pulse
  const [usb, setUsb] = useState({ hours: 2, reason: '' });

  const load = useCallback(async () => {
    try {
      const res = await api.get(`/it-devices/${id}`);
      const data = res.data?.data;
      setD(data);
      setHolder(data?.holder_source === 'manual' ? String(data.employee_id || '') : '');
      setNotes(data?.notes || '');
    } catch (e) { setErr(e?.response?.data?.message || 'Could not load this device.'); }
  }, [id]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    api.get('/employees?status=active,probation')
      .then((r) => setEmployees(r.data?.employees || r.data?.data || r.data || []))
      .catch(() => setEmployees([]));
  }, []);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !confirm && !remote && !screen) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, confirm, remote, screen]);

  const save = async (body, okText) => {
    setSaving(true);
    try {
      await api.put(`/it-devices/${id}`, body);
      notify(okText);
      await load();
      onChanged();
    } catch (e) { notify(e?.response?.data?.message || 'Could not save.', 'error'); }
    finally { setSaving(false); }
  };
  const openRemote = async () => {
    // Shown inside Pulse when the server passes remote access through (the
    // normal case). Only an unconfigured server falls back to a new tab, and
    // that tab is opened inside the click so the browser does not block it.
    const win = d?.remote_embedded ? null : window.open('about:blank', '_blank');
    setSaving(true);
    try {
      const r = await api.post(`/it-devices/${id}/remote`, { mode: remote.mode, reason: remote.reason });
      if (r.data.embed_path) {
        setScreen({ src: new URL(r.data.embed_path, API_ORIGIN).href, mode: remote.mode });
      } else if (win) { win.opener = null; win.location.href = r.data.url; } else window.open(r.data.url, '_blank', 'noopener');
      setRemote(null);
      load();
    } catch (e) { win?.close(); notify(errText(e, 'Could not open remote access.'), 'error'); }
    finally { setSaving(false); }
  };
  const usbAction = async (action) => {
    setSaving(true);
    try {
      await api.post(`/it-devices/${id}/usb`, action === 'unlock' ? { action, hours: Number(usb.hours), reason: usb.reason } : { action });
      notify(action === 'unlock' ? 'USB unlocked. It reaches the computer within 15 minutes.' : 'USB locked. It reaches the computer within 15 minutes.');
      setUsb({ hours: 2, reason: '' });
      await load(); onChanged();
    } catch (e) { notify(errText(e, 'Could not change USB.'), 'error'); }
    finally { setSaving(false); }
  };
  const remove = async () => {
    try {
      await api.delete(`/it-devices/${id}`);
      notify('Device deleted');
      onChanged();
      onClose();
    } catch (e) { notify(e?.response?.data?.message || 'Could not delete.', 'error'); }
  };

  const software = useMemo(() => {
    const s = swQ.trim().toLowerCase();
    const list = d?.software || [];
    return s ? list.filter((x) => `${x.name} ${x.publisher || ''}`.toLowerCase().includes(s)) : list;
  }, [d, swQ]);

  const Row = ({ label, children }) => (
    <div>
      <div style={{ fontSize: 11, fontWeight: 600, color: '#9ca3af', textTransform: 'uppercase', letterSpacing: '.03em' }}>{label}</div>
      <div style={{ fontSize: 13, color: '#111827', marginTop: 2, wordBreak: 'break-word' }}>{children ?? '—'}</div>
    </div>
  );
  const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))', gap: '12px 18px' };

  return (
    <div role="dialog" aria-modal="true" aria-label="Device details" onClick={onClose}
      style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', zIndex: 9999, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
      <div onClick={(e) => e.stopPropagation()}
        style={{ width: 920, maxWidth: '100%', maxHeight: 'calc(100vh - 32px)', display: 'flex', flexDirection: 'column', background: '#fff', borderRadius: 12, boxShadow: '0 20px 60px rgba(0,0,0,.18)' }}>
        <div style={{ padding: '18px 22px 0', borderBottom: '1px solid #f3f4f6' }}>
          <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <h3 style={{ margin: 0, fontSize: 17, fontWeight: 700 }}>{d?.hostname || 'Device'}</h3>
                {d && <ComplianceBadge status={d.compliance_status} />}
                {d?.status === 'retired' && <Pill bg="#e5e7eb" color="#374151">Retired</Pill>}
                {d?.on_notice && <Pill bg="#fef3c7" color="#92400e" title={d.last_working_date ? `Last working day ${fmt(d.last_working_date)}` : undefined}>Serving notice{d.last_working_date ? ` · LWD ${fmt(d.last_working_date)}` : ''}</Pill>}
              </div>
              {d && <div style={{ fontSize: 12, color: '#6b7280', marginTop: 3 }}>
                {[d.device_type, d.manufacturer, d.model, d.serial_number && `S/N ${d.serial_number}`].filter(Boolean).join(' · ')} · last check-in {ago(d.last_seen_at)}
              </div>}
            </div>
            {d?.status === 'active' && (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button className="pulse-btn-secondary" onClick={() => setRemote({ mode: 'view', reason: '' })} disabled={!d.remote_ready}
                  title={d.remote_ready ? 'Open this screen in the remote access console' : 'Set the remote access server first (Controls tab)'}><MonitorPlay size={14} /> View screen</button>
                <button className="pulse-btn-primary" onClick={() => setRemote({ mode: 'control', reason: '' })} disabled={!d.remote_ready}
                  title={d.remote_ready ? 'Take control of mouse and keyboard' : 'Set the remote access server first (Controls tab)'}><MousePointerClick size={14} /> Take control</button>
              </div>
            )}
            <button onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 20, color: '#6b7280', lineHeight: 1 }}>×</button>
          </div>
          <div style={{ display: 'flex', gap: 2, marginTop: 12, flexWrap: 'wrap' }}>
            {[['overview', 'Overview'], ['software', `Installed programs${d ? ` (${d.software.length})` : ''}`], ['controls', 'USB, NAS & remote'], ['history', 'Check-in history'], ['manage', 'Holder & notes']].map(([k, l]) => (
              <button key={k} onClick={() => setSection(k)}
                style={{ background: 'none', border: 'none', padding: '8px 12px', cursor: 'pointer', fontSize: 13, fontWeight: 600, marginBottom: -1,
                  color: section === k ? 'var(--color-primary)' : '#6b7280', borderBottom: `2px solid ${section === k ? 'var(--color-primary)' : 'transparent'}` }}>{l}</button>
            ))}
          </div>
        </div>

        <div style={{ padding: '16px 22px', overflow: 'auto', flex: 1 }}>
          {err && <div style={{ color: 'var(--color-danger)' }}>{err}</div>}
          {!d && !err && <div style={{ color: '#6b7280' }}>Loading…</div>}

          {d && section === 'overview' && (
            <>
              <div style={{ marginBottom: 18 }}>
                <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 8 }}>What needs doing</div>
                {!(d.issues || []).length
                  ? <div style={{ color: 'var(--color-success)', fontSize: 13 }}>Nothing. This computer meets the company standard.</div>
                  : (
                    <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, lineHeight: 1.7 }}>
                      {d.issues.map((i, k) => (
                        <li key={k} style={{ color: SEVERITY_COLOR[i.severity] }}>
                          {i.text}{i.winget_id && <code style={{ marginLeft: 8, fontSize: 11, background: '#f3f4f6', color: '#374151', padding: '1px 6px', borderRadius: 4 }}>winget install --id {i.winget_id} -e</code>}
                        </li>
                      ))}
                    </ul>
                  )}
              </div>
              <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 8 }}>Holder</div>
              <div style={{ ...grid, marginBottom: 18 }}>
                <Row label="Employee">{d.employee_name ? `${d.employee_name} (${d.employee_code || '—'})` : 'Not assigned'}</Row>
                <Row label="Department">{d.employee_department}</Row>
                <Row label="Linked by">{d.holder_source === 'serial' ? `Serial match · ${d.asset_name || 'Asset Management'}${d.asset_tag ? ` (${d.asset_tag})` : ''}` : d.holder_source === 'manual' ? 'Set by hand' : '—'}</Row>
                <Row label="Signed-in Windows user">{d.logged_in_user}</Row>
              </div>
              <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 8 }}>Hardware & Windows</div>
              <div style={{ ...grid, marginBottom: 18 }}>
                <Row label="Processor">{d.cpu}{d.cpu_cores ? ` · ${d.cpu_cores} cores` : ''}</Row>
                <Row label="Memory">{d.ram_gb != null ? `${d.ram_gb} GB` : null}</Row>
                <Row label="System disk">{d.disk_total_gb != null ? `${d.disk_free_gb} GB free of ${d.disk_total_gb} GB` : null}</Row>
                <Row label="Windows">{d.os_name}</Row>
                <Row label="Version / build">{[d.os_version, d.os_build].filter(Boolean).join(' / ')}</Row>
                <Row label="Windows installed">{fmt(d.os_install_date)}</Row>
                <Row label="BIOS">{d.bios_version}</Row>
                <Row label="Network">{d.domain_or_workgroup}</Row>
                <Row label="IP address">{d.ip_address}</Row>
                <div style={{ gridColumn: '1 / -1' }}><Row label="Network adapters">{d.mac_addresses}</Row></div>
              </div>
              <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 8 }}>Security</div>
              <div style={grid}>
                <Row label="Antivirus">{yesNo(d.antivirus_on)}{d.antivirus_name ? ` · ${d.antivirus_name}` : ''}</Row>
                <Row label="Definitions">{d.antivirus_updated == null ? 'Unknown' : d.antivirus_updated ? 'Up to date' : <span style={{ color: 'var(--color-danger)' }}>Out of date</span>}</Row>
                <Row label="Firewall">{yesNo(d.firewall_on)}</Row>
                <Row label="BitLocker">{yesNo(d.bitlocker_on)}</Row>
                <Row label="Last Windows update">{fmt(d.last_os_update)}</Row>
                <Row label="Restart pending">{d.pending_reboot == null ? 'Unknown' : d.pending_reboot ? 'Yes' : 'No'}</Row>
                <div style={{ gridColumn: '1 / -1' }}><Row label="Local administrators">{(d.local_admins || []).join(', ') || '—'}</Row></div>
                <Row label="Registered">{fmt(d.enrolled_at, true)}</Row>
                <Row label="Check script version">{d.agent_version}</Row>
              </div>
            </>
          )}

          {d && section === 'software' && (
            <>
              <input style={{ ...input, width: '100%', marginBottom: 10 }} placeholder="Search programs…" value={swQ} onChange={(e) => setSwQ(e.target.value)} />
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead><tr><th style={th}>Program</th><th style={th}>Version</th><th style={th}>Publisher</th><th style={th}>Installed</th></tr></thead>
                <tbody>
                  {software.map((s, k) => (
                    <tr key={k}><td style={td}>{s.name}</td><td style={{ ...td, color: '#6b7280' }}>{s.version || '—'}</td><td style={{ ...td, color: '#6b7280' }}>{s.publisher || '—'}</td><td style={{ ...td, whiteSpace: 'nowrap' }}>{fmt(s.install_date)}</td></tr>
                  ))}
                  {!software.length && <tr><td style={{ ...td, color: '#6b7280' }} colSpan={4}>No programs match.</td></tr>}
                </tbody>
              </table>
            </>
          )}

          {d && section === 'controls' && <DeviceControls d={d} usb={usb} setUsb={setUsb} usbAction={usbAction} saving={saving} />}

          {d && section === 'history' && (
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead><tr><th style={th}>When</th><th style={th}>Type</th><th style={th}>Status</th><th style={th}>Issues</th><th style={th}>Disk free</th><th style={th}>Signed in</th></tr></thead>
              <tbody>
                {d.history.map((h, k) => (
                  <tr key={k}>
                    <td style={{ ...td, whiteSpace: 'nowrap' }}>{fmt(h.received_at, true)}</td>
                    <td style={td}>{h.kind === 'enroll' ? 'Setup' : 'Daily check'}</td>
                    <td style={td}><ComplianceBadge status={h.compliance_status} /></td>
                    <td style={{ ...td, fontSize: 12 }}>{(h.issues || []).map((i) => i.text).join('; ') || '—'}</td>
                    <td style={{ ...td, whiteSpace: 'nowrap' }}>{h.disk_free_gb != null ? `${h.disk_free_gb} GB` : '—'}</td>
                    <td style={{ ...td, fontSize: 12 }}>{h.logged_in_user || '—'}</td>
                  </tr>
                ))}
                {!d.history.length && <tr><td style={{ ...td, color: '#6b7280' }} colSpan={6}>No check-ins yet.</td></tr>}
              </tbody>
            </table>
          )}

          {d && section === 'manage' && (
            <div style={{ display: 'grid', gap: 18, maxWidth: 560 }}>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600, display: 'block', marginBottom: 6 }}>Holder</label>
                <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 8 }}>
                  Normally found automatically: when this serial number ({d.serial_number || 'none'}) is allocated in Asset Management, that employee is the holder.
                  Choose someone here only if it isn't recorded there.
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <select style={{ ...input, flex: '1 1 260px' }} value={holder} onChange={(e) => setHolder(e.target.value)} aria-label="Holder">
                    <option value="">Automatic (from Asset Management)</option>
                    {employees.map((e) => (
                      <option key={e.id} value={e.id}>{`${e.first_name || ''} ${e.last_name || ''}`.trim()}{e.office_id ? ` (${e.office_id})` : ''}</option>
                    ))}
                  </select>
                  <button className="pulse-btn-primary" disabled={saving} onClick={() => save({ employee_id: holder || null }, 'Holder saved')}>Save holder</button>
                </div>
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600, display: 'block', marginBottom: 6 }}>Notes</label>
                <textarea style={{ ...input, width: '100%', minHeight: 80, fontFamily: 'inherit' }} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. charger issued, keyboard replaced on 02 Dec" />
                <button className="pulse-btn-secondary" style={{ marginTop: 8 }} disabled={saving} onClick={() => save({ notes }, 'Notes saved')}>Save notes</button>
              </div>
              <div style={{ borderTop: '1px solid #f3f4f6', paddingTop: 14 }}>
                <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>Retire</div>
                {d.status === 'active' ? (
                  <>
                    <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 8 }}>For a computer that is sold, scrapped or wiped. Its daily check-in stops being accepted. Running the setup again brings it back.</div>
                    <button className="pulse-btn-secondary" onClick={() => setConfirm('retire')}>Retire this computer</button>
                  </>
                ) : (
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button className="pulse-btn-secondary" disabled={saving} onClick={() => save({ status: 'active' }, 'Back in use. Run the setup on the machine again to resume check-ins.')}>Put back in use</button>
                    <button className="pulse-btn-secondary" style={{ color: 'var(--color-danger)' }} onClick={() => setConfirm('delete')}>Delete record</button>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
      {screen && (
        <div role="dialog" aria-modal="true" aria-label={`Screen of ${d?.hostname || 'computer'}`} onClick={(e) => e.stopPropagation()}
          style={{ position: 'fixed', inset: 0, zIndex: 10002, background: '#0f172a', display: 'flex', flexDirection: 'column' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 16px', color: '#fff', flexWrap: 'wrap' }}>
            {screen.mode === 'control' ? <MousePointerClick size={18} /> : <MonitorPlay size={18} />}
            <div style={{ fontWeight: 700 }}>{d?.hostname}</div>
            <div style={{ fontSize: 12, color: '#cbd5e1' }}>
              {d?.employee_name ? `${d.employee_name} · ` : ''}{screen.mode === 'control' ? 'Control: mouse and keyboard' : 'View only'}
            </div>
            <div style={{ fontSize: 12, color: '#94a3b8', flex: 1, minWidth: 200 }}>
              Click <b style={{ color: '#fff' }}>Connect</b> below to show the screen. The computer must be on and set up with the Pulse check script.
            </div>
            <button className="pulse-btn-secondary" onClick={() => setScreen(null)}>Close</button>
          </div>
          <iframe title={`Screen of ${d?.hostname || 'computer'}`} src={screen.src}
            allow="clipboard-read; clipboard-write; fullscreen" style={{ flex: 1, border: 0, background: '#fff' }} />
        </div>
      )}
      {remote && (
        <div role="dialog" aria-modal="true" aria-label="Remote access" onClick={(e) => { e.stopPropagation(); setRemote(null); }}
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.35)', zIndex: 10001, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
          <div onClick={(e) => e.stopPropagation()} style={{ width: 460, maxWidth: '100%', background: '#fff', borderRadius: 12, padding: 22, boxShadow: '0 20px 60px rgba(0,0,0,.2)' }}>
            <h3 style={{ margin: '0 0 6px', fontSize: 16 }}>{remote.mode === 'control' ? 'Take control of' : 'View the screen of'} {d?.hostname}</h3>
            <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 12 }}>
              {d?.remote_embedded ? 'The screen opens here in Pulse.' : 'Opens the remote access console in a new tab.'} Your name, the time and the reason are saved in the Access log.
            </div>
            <label style={{ fontSize: 12, fontWeight: 600 }}>Reason *
              <input style={{ ...input, width: '100%', marginTop: 4 }} autoFocus value={remote.reason} onChange={(e) => setRemote({ ...remote, reason: e.target.value })}
                placeholder="e.g. Outlook not opening / check files before exit" onKeyDown={(e) => { if (e.key === 'Enter' && remote.reason.trim().length >= 5) openRemote(); }} />
            </label>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
              <button className="pulse-btn-secondary" onClick={() => setRemote(null)}>Cancel</button>
              <button className="pulse-btn-primary" disabled={saving || remote.reason.trim().length < 5} onClick={openRemote}>{saving ? 'Opening…' : 'Open'}</button>
            </div>
          </div>
        </div>
      )}
      <ConfirmDialog
        open={!!confirm}
        title={confirm === 'delete' ? 'Delete device record' : 'Retire computer'}
        message={confirm === 'delete' ? 'Delete this computer and its history from Pulse? This cannot be undone.' : 'Retire this computer? Its daily check-ins will stop being accepted.'}
        confirmLabel={confirm === 'delete' ? 'Delete' : 'Retire'}
        variant="danger"
        onConfirm={() => { const c = confirm; setConfirm(null); if (c === 'delete') remove(); else save({ status: 'retired' }, 'Computer retired'); }}
        onCancel={() => setConfirm(null)}
      />
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Software rules
// ─────────────────────────────────────────────────────────────────────────────
const EMPTY_RULE = { name: '', match_text: '', rule_type: 'required', applies_to: 'All', winget_id: '', notes: '', is_active: true };

function RulesTab({ notify, onChanged }) {
  const [rules, setRules] = useState([]);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);
  const [confirmDel, setConfirmDel] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    try { const r = await api.get('/it-devices/rules'); setRules(r.data?.data || []); }
    catch (e) { notify(e?.response?.data?.message || 'Could not load rules.', 'error'); }
    finally { setLoading(false); }
  }, [notify]);
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async () => {
    setSaving(true);
    try {
      const body = { ...form, match_text: form.match_text || form.name };
      const r = form.id ? await api.put(`/it-devices/rules/${form.id}`, body) : await api.post('/it-devices/rules', body);
      notify(`Rule saved. ${r.data?.rechecked ?? 0} computer(s) re-checked.`);
      setForm(null);
      load(); onChanged();
    } catch (e) { notify(e?.response?.data?.message || 'Could not save the rule.', 'error'); }
    finally { setSaving(false); }
  };
  const del = async (rule) => {
    try { await api.delete(`/it-devices/rules/${rule.id}`); notify('Rule deleted'); load(); onChanged(); }
    catch (e) { notify(e?.response?.data?.message || 'Could not delete.', 'error'); }
  };

  const section = (type, title, help) => {
    const list = rules.filter((r) => r.rule_type === type);
    return (
      <div style={{ ...card, marginBottom: 14 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6, flexWrap: 'wrap' }}>
          <div style={{ fontWeight: 700, fontSize: 14, flex: 1 }}>{title}</div>
          <button className="pulse-btn-primary" onClick={() => setForm({ ...EMPTY_RULE, rule_type: type })}><Plus size={14} /> Add</button>
        </div>
        <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 12 }}>{help}</div>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr><th style={th}>Program</th><th style={th}>Matches names containing</th><th style={th}>Applies to</th>{type === 'required' && <th style={th}>winget ID</th>}<th style={th}>Computers failing</th><th style={th} /></tr></thead>
            <tbody>
              {loading && <tr><td style={td} colSpan={6}>Loading…</td></tr>}
              {!loading && !list.length && <tr><td style={{ ...td, color: '#6b7280' }} colSpan={6}>None yet.</td></tr>}
              {list.map((r) => (
                <tr key={r.id} {...rowOpen(() => setForm({ ...EMPTY_RULE, ...r, winget_id: r.winget_id || '', notes: r.notes || '' }))} style={{ cursor: 'pointer', opacity: r.is_active ? 1 : 0.55 }}>
                  <td style={td}><div style={{ fontWeight: 600 }}>{r.name}</div>{r.notes && <div style={{ fontSize: 12, color: '#6b7280' }}>{r.notes}</div>}{!r.is_active && <Pill bg="#f3f4f6" color="#6b7280">Off</Pill>}</td>
                  <td style={{ ...td, fontFamily: 'monospace', fontSize: 12 }}>{r.match_text}</td>
                  <td style={td}>{r.applies_to === 'All' ? 'All computers' : `${r.applies_to}s`}</td>
                  {type === 'required' && <td style={{ ...td, fontFamily: 'monospace', fontSize: 12 }}>{r.winget_id || '—'}</td>}
                  <td style={td}>{r.failing_devices ? <Pill bg="var(--color-danger-bg)" color="var(--color-danger)">{r.failing_devices}</Pill> : <span style={{ color: 'var(--color-success)' }}>0</span>}</td>
                  <td style={{ ...td, textAlign: 'right' }}>
                    <button className="pulse-btn-secondary" aria-label={`Delete ${r.name}`} onClick={() => setConfirmDel(r)} style={{ padding: '4px 8px' }}><Trash2 size={14} /></button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  };

  return (
    <>
      {section('required', 'Required: must be installed', 'Every computer must have these. A computer without one is marked Not ready, and the setup check lists it under "Needs to be installed". With a winget ID, the setup can install it for you (-InstallMissing).')}
      {section('blocked', 'Not allowed: must not be installed', 'Torrent clients, cracked tools, personal remote-access apps… A computer with one of these is marked Not ready until it is removed.')}

      {form && (
        <div role="dialog" aria-modal="true" aria-label="Software rule" onClick={() => setForm(null)}
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', zIndex: 9999, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
          <div onClick={(e) => e.stopPropagation()} style={{ width: 520, maxWidth: '100%', background: '#fff', borderRadius: 12, padding: 22, boxShadow: '0 20px 60px rgba(0,0,0,.18)' }}>
            <h3 style={{ margin: '0 0 14px', fontSize: 16 }}>{form.id ? 'Edit rule' : form.rule_type === 'required' ? 'Add required program' : 'Add program that is not allowed'}</h3>
            <div style={{ display: 'grid', gap: 12 }}>
              <label style={{ fontSize: 12, fontWeight: 600 }}>Program name *
                <input style={{ ...input, width: '100%', marginTop: 4 }} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Google Chrome" autoFocus />
              </label>
              <label style={{ fontSize: 12, fontWeight: 600 }}>Matches installed programs whose name contains
                <input style={{ ...input, width: '100%', marginTop: 4 }} value={form.match_text} onChange={(e) => setForm({ ...form, match_text: e.target.value })} placeholder={form.name || 'Same as the program name'} />
                <span style={{ fontWeight: 400, color: '#6b7280' }}>Not case-sensitive. "Microsoft Teams" matches "Microsoft Teams classic" too.</span>
              </label>
              <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                <label style={{ fontSize: 12, fontWeight: 600, flex: 1 }}>Rule
                  <select style={{ ...input, width: '100%', marginTop: 4 }} value={form.rule_type} onChange={(e) => setForm({ ...form, rule_type: e.target.value })}>
                    <option value="required">Required</option>
                    <option value="blocked">Not allowed</option>
                  </select>
                </label>
                <label style={{ fontSize: 12, fontWeight: 600, flex: 1 }}>Applies to
                  <select style={{ ...input, width: '100%', marginTop: 4 }} value={form.applies_to} onChange={(e) => setForm({ ...form, applies_to: e.target.value })}>
                    <option value="All">All computers</option>
                    <option value="Laptop">Laptops only</option>
                    <option value="Desktop">Desktops only</option>
                  </select>
                </label>
              </div>
              {form.rule_type === 'required' && (
                <label style={{ fontSize: 12, fontWeight: 600 }}>winget ID (optional)
                  <input style={{ ...input, width: '100%', marginTop: 4, fontFamily: 'monospace' }} value={form.winget_id} onChange={(e) => setForm({ ...form, winget_id: e.target.value })} placeholder="e.g. Google.Chrome" />
                  <span style={{ fontWeight: 400, color: '#6b7280' }}>Find it with <code>winget search chrome</code> on any Windows PC.</span>
                </label>
              )}
              <label style={{ fontSize: 12, fontWeight: 600 }}>Notes
                <input style={{ ...input, width: '100%', marginTop: 4 }} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
              </label>
              <label style={{ fontSize: 13, display: 'flex', gap: 8, alignItems: 'center' }}>
                <input type="checkbox" checked={form.is_active} onChange={(e) => setForm({ ...form, is_active: e.target.checked })} /> Rule is on
              </label>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 18 }}>
              <button className="pulse-btn-secondary" onClick={() => setForm(null)}>Cancel</button>
              <button className="pulse-btn-primary" disabled={saving || !form.name.trim()} onClick={save}>{saving ? 'Saving…' : 'Save'}</button>
            </div>
          </div>
        </div>
      )}
      <ConfirmDialog open={!!confirmDel} title="Delete rule" message={`Delete the rule "${confirmDel?.name}"? Computers are re-checked straight away.`}
        confirmLabel="Delete" variant="danger" onConfirm={() => { const r = confirmDel; setConfirmDel(null); del(r); }} onCancel={() => setConfirmDel(null)} />
    </>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Set up a device
// ─────────────────────────────────────────────────────────────────────────────
/** A Pulse address other PCs can use: http(s), host, optional port and path. Nothing a .cmd file would treat specially. */
const SAFE_SERVER = /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[A-Za-z0-9._/-]*)?$/;
const SETUP_MARKER = '::PULSE-SCRIPT::';

/**
 * PulseSetup.cmd: one file IT double-clicks on a new company computer.
 * It asks Windows for administrator rights itself (the Yes prompt), unpacks
 * the current PulseDeviceCheck.ps1 (carried inside as base64 after the
 * marker line, which cmd never reaches) and runs it with this Pulse server and
 * a setup key made for this file. ASCII + CRLF, as cmd.exe expects.
 */
function buildSetupCmd(server, key, ps1) {
  if (!SAFE_SERVER.test(server)) throw new Error('The Pulse server address has characters a setup file cannot carry.');
  if (!/^pdk_[A-Za-z0-9_-]+$/.test(key)) throw new Error('Unexpected setup key.');
  // eslint-disable-next-line no-control-regex
  if (/[^\x00-\x7f]/.test(ps1)) throw new Error('The check script is not plain ASCII.');
  const b64 = btoa(ps1).match(/.{1,76}/g);
  const made = new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  const unpack = [
    `$t=[IO.File]::ReadAllText($env:PULSE_FILE)`,
    `$b=$t.Substring($t.LastIndexOf('${SETUP_MARKER}')+${SETUP_MARKER.length}) -replace '[^A-Za-z0-9+/=]',''`,
    `$p=Join-Path $env:TEMP 'PulseDeviceCheck.ps1'`,
    `[IO.File]::WriteAllBytes($p,[Convert]::FromBase64String($b))`,
    `& $p -Server $env:PULSE_SERVER -EnrollmentKey $env:PULSE_KEY`,
    `Remove-Item $p -ErrorAction SilentlyContinue`,
  ].join('; ');
  return [
    '@echo off',
    'rem Pulse - set up this company computer.',
    'rem Double-click this file and click Yes when Windows asks. Nothing to type.',
    `rem Made in Pulse on ${made} for ${server}`,
    'rem It contains a setup key: keep this file with IT, revoke the key in Pulse when done.',
    'net session >nul 2>&1',
    'if errorlevel 1 (',
    '  echo Asking Windows for permission...',
    `  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"`,
    '  exit /b',
    ')',
    'title Pulse - setting up this computer',
    `set "PULSE_SERVER=${server}"`,
    `set "PULSE_KEY=${key}"`,
    'set "PULSE_FILE=%~f0"',
    `powershell -NoProfile -ExecutionPolicy Bypass -Command "${unpack}"`,
    'echo.',
    'echo Finished. Press any key to close this window.',
    'pause >nul',
    'exit /b',
    SETUP_MARKER,
    ...b64,
    '',
  ].join('\r\n');
}

function SetupTab({ notify }) {
  const [keys, setKeys] = useState([]);
  const [newKey, setNewKey] = useState(null);
  const [server, setServer] = useState(() => {
    try { return localStorage.getItem('deviceInventory.server') || API_BASE; } catch { return API_BASE; }
  });
  const [hints, setHints] = useState([]);
  const [building, setBuilding] = useState(false);
  const [showManual, setShowManual] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(null);

  const load = useCallback(async () => {
    try { const r = await api.get('/it-devices/keys'); setKeys(r.data?.data || []); }
    catch (e) { notify(e?.response?.data?.message || 'Could not load keys.', 'error'); }
  }, [notify]);
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // The server knows its own office address; use it instead of "localhost".
  useEffect(() => {
    api.get('/it-devices/settings').then((r) => {
      const list = r.data?.server_hints || [];
      setHints(list);
      setServer((cur) => (/localhost|127\.0\.0\.1/.test(cur) && list[0] ? list[0] : cur));
    }).catch(() => {});
  }, []);

  const saveServer = (v) => { setServer(v); try { localStorage.setItem('deviceInventory.server', v); } catch { /* ignore */ } };
  const createKey = async () => {
    try {
      const r = await api.post('/it-devices/keys', { label: `Setup key ${new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' })}` });
      setNewKey(r.data?.data?.key);
      load();
    } catch (e) { notify(e?.response?.data?.message || 'Could not create a key.', 'error'); }
  };
  const downloadSetupFile = async () => {
    setBuilding(true);
    try {
      const res = await fetch(SCRIPT_URL, { cache: 'no-store' });
      if (!res.ok) throw new Error('Could not load the check script.');
      const ps1 = await res.text();
      const day = new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' });
      const k = await api.post('/it-devices/keys', { label: `Setup file ${day}` });
      const text = buildSetupCmd(server, k.data?.data?.key, ps1);
      const url = URL.createObjectURL(new Blob([text], { type: 'application/octet-stream' }));
      const a = document.createElement('a');
      a.href = url; a.download = 'PulseSetup.cmd';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      notify('PulseSetup.cmd downloaded. Copy it to the new computer and double-click it.');
      load();
    } catch (e) { notify(e?.response?.data?.message || e?.message || 'Could not make the setup file.', 'error'); }
    finally { setBuilding(false); }
  };
  const revoke = async (k) => {
    try { await api.delete(`/it-devices/keys/${k.id}`); notify('Key revoked'); load(); }
    catch (e) { notify(e?.response?.data?.message || 'Could not revoke.', 'error'); }
  };
  const copy = (text) => {
    navigator.clipboard?.writeText(text).then(() => notify('Copied'), () => notify('Copy failed — select and copy by hand', 'error'));
  };

  const keyText = newKey || '<paste your enrollment key>';
  const command = `powershell -ExecutionPolicy Bypass -File .\\PulseDeviceCheck.ps1 -Server "${server}" -EnrollmentKey "${keyText}"`;
  const localhostWarning = /localhost|127\.0\.0\.1/.test(server);
  const serverOk = SAFE_SERVER.test(server);
  const step = { display: 'flex', gap: 12, alignItems: 'flex-start', marginBottom: 18 };
  const num = { width: 26, height: 26, borderRadius: '50%', background: 'var(--color-primary)', color: '#fff', fontWeight: 700, fontSize: 13, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 };
  const code = { display: 'block', background: '#111827', color: '#e5e7eb', padding: '10px 12px', borderRadius: 8, fontSize: 12, fontFamily: 'monospace', wordBreak: 'break-all', whiteSpace: 'pre-wrap' };

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 14, alignItems: 'start' }}>
      <div style={{ display: 'grid', gap: 14 }}>
        <div style={card}>
          <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 4 }}>Set up a company computer</div>
          <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 16 }}>Once per computer, when IT first prepares it. After this, View screen works for it from Pulse.</div>

          <div style={step}><div style={num}>1</div><div style={{ flex: 1 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>Download the setup file</div>
            <div style={{ fontSize: 12, color: '#6b7280', margin: '4px 0 8px' }}>One file for any number of computers. If the browser asks, choose <b>Keep</b>.</div>
            <button className="pulse-btn-primary" onClick={downloadSetupFile} disabled={building || !serverOk}><Download size={14} /> {building ? 'Making the file…' : 'Download setup file'}</button>
          </div></div>

          <div style={step}><div style={num}>2</div><div style={{ flex: 1 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>Copy it to the new computer</div>
            <div style={{ fontSize: 12, color: '#6b7280', marginTop: 4 }}>Pen drive or a shared folder.</div>
          </div></div>

          <div style={{ ...step, marginBottom: 6 }}><div style={num}>3</div><div style={{ flex: 1 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>On that computer, double-click <code>PulseSetup.cmd</code> and click <b>Yes</b></div>
            <div style={{ fontSize: 12, color: '#6b7280', marginTop: 4, lineHeight: 1.6 }}>
              A window shows the computer's details, what is missing and what must be removed, and sets up the controls and screen access. It takes 1–2 minutes; then press any key to close it.
              If Windows shows "Windows protected your PC", click <b>More info</b> → <b>Run anyway</b>.
            </div>
          </div></div>
        </div>

        <div style={card}>
          <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6 }}>Pulse server address used by the file</div>
          <input style={{ ...input, width: '100%', fontFamily: 'monospace' }} value={server} onChange={(e) => saveServer(e.target.value.trim())} aria-label="Pulse server address" />
          {!serverOk && <div style={{ fontSize: 12, color: 'var(--color-danger)', marginTop: 6 }}>Use an address like http://192.168.1.17:5000/api</div>}
          {serverOk && localhostWarning && <div style={{ fontSize: 12, color: '#92400e', marginTop: 6 }}>"localhost" only works on the Pulse server itself.{hints[0] ? <> Use <button className="pulse-btn-secondary" style={{ padding: '1px 8px' }} onClick={() => saveServer(hints[0])}>{hints[0]}</button></> : ' Use the server\'s network address, e.g. http://192.168.1.10:5000/api'}</div>}
          {!localhostWarning && <div style={{ fontSize: 12, color: '#6b7280', marginTop: 6 }}>Filled in automatically. Change it only if Pulse moves to another server.</div>}
        </div>

        <div style={card}>
          <button className="pulse-btn-secondary" onClick={() => setShowManual((v) => !v)} aria-expanded={showManual}>{showManual ? 'Hide' : 'Show'} the manual way (PowerShell)</button>
          {showManual && (
            <div style={{ marginTop: 14 }}>
              <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 10 }}>Only if the setup file cannot be used. Same result.</div>
              <a className="pulse-btn-secondary" href={SCRIPT_URL} download="PulseDeviceCheck.ps1" style={{ display: 'inline-flex', gap: 6, alignItems: 'center', textDecoration: 'none', marginBottom: 10 }}><Download size={14} /> PulseDeviceCheck.ps1</a>
              <div style={{ marginBottom: 10 }}>
                {newKey
                  ? <div style={{ display: 'flex', gap: 8 }}><code style={{ ...code, flex: 1 }}>{newKey}</code><button className="pulse-btn-secondary" onClick={() => copy(newKey)} aria-label="Copy key"><Copy size={14} /></button></div>
                  : <button className="pulse-btn-secondary" onClick={createKey}><KeyRound size={14} /> Create key</button>}
              </div>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>In PowerShell as Administrator, in the script's folder:</div>
              <div style={{ display: 'flex', gap: 8 }}><code style={{ ...code, flex: 1 }}>{command}</code><button className="pulse-btn-secondary" onClick={() => copy(command)} aria-label="Copy command"><Copy size={14} /></button></div>
              <div style={{ fontSize: 12, color: '#6b7280', marginTop: 8, lineHeight: 1.6 }}>
                Add <code>-InstallMissing</code> to install missing programs that have a winget ID. Remove from a computer: <code>-Uninstall</code>.
              </div>
            </div>
          )}
        </div>
      </div>

      <div style={{ display: 'grid', gap: 14 }}>
        <div style={card}>
          <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 8 }}>What it records</div>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, lineHeight: 1.7, color: '#374151' }}>
            <li>Make, model, serial number, processor, memory, disk space</li>
            <li>Windows version and last update</li>
            <li>Every installed program, with version</li>
            <li>Antivirus, firewall, BitLocker, local administrators</li>
            <li>Computer name, IP address, signed-in Windows user</li>
          </ul>
          <div style={{ fontWeight: 700, fontSize: 14, margin: '14px 0 8px' }}>What it sets up (Controls tab)</div>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, lineHeight: 1.7, color: '#374151' }}>
            <li>USB pen drives, external disks and phones locked</li>
            <li>NAS drive mapped; Desktop and Documents on the NAS</li>
            <li>Screen access, so IT can view and control the screen from Pulse</li>
          </ul>
          <div style={{ fontSize: 12, color: '#6b7280', marginTop: 10 }}>
            It does not read files, e-mail, browsing history or keystrokes. Put a line in the IT policy employees sign saying company computers may be viewed and controlled remotely by IT without notice.
          </div>
        </div>

        <div style={card}>
          <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 10 }}>Setup keys</div>
          {!keys.length && <div style={{ fontSize: 13, color: '#6b7280' }}>No keys yet.</div>}
          {keys.map((k) => (
            <div key={k.id} style={{ display: 'flex', gap: 10, alignItems: 'center', padding: '8px 0', borderTop: '1px solid #f3f4f6', fontSize: 13 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 600 }}>{k.label} <span style={{ fontFamily: 'monospace', color: '#9ca3af', fontWeight: 400 }}>…{k.key_hint}</span></div>
                <div style={{ fontSize: 12, color: '#6b7280' }}>Created {fmt(k.created_at)} · last used {k.last_used_at ? fmt(k.last_used_at, true) : 'never'}</div>
              </div>
              {k.revoked_at
                ? <Pill bg="#f3f4f6" color="#6b7280">Revoked {fmt(k.revoked_at)}</Pill>
                : <button className="pulse-btn-secondary" onClick={() => setConfirmRevoke(k)}>Revoke</button>}
            </div>
          ))}
          <div style={{ fontSize: 12, color: '#6b7280', marginTop: 8 }}>Each setup file carries its own key. Revoke it when the computers are done (or if the file is lost): computers already set up keep working.</div>
        </div>
      </div>

      <ConfirmDialog open={!!confirmRevoke} title="Revoke key" message={`Revoke "${confirmRevoke?.label}"? It can no longer be used to set up computers.`}
        confirmLabel="Revoke" variant="danger" onConfirm={() => { const k = confirmRevoke; setConfirmRevoke(null); revoke(k); }} onCancel={() => setConfirmRevoke(null)} />
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// One machine: USB, NAS and remote access
// ─────────────────────────────────────────────────────────────────────────────
function DeviceControls({ d, usb, setUsb, usbAction, saving }) {
  const unlocked = d.usb_unlock_until && new Date(d.usb_unlock_until) > new Date();
  const pol = d.policy || {};
  const Line = ({ label, children }) => (
    <div style={{ display: 'flex', gap: 12, padding: '8px 0', borderTop: '1px solid #f3f4f6', fontSize: 13, flexWrap: 'wrap' }}>
      <div style={{ width: 190, color: '#6b7280', flexShrink: 0 }}>{label}</div>
      <div style={{ flex: 1, minWidth: 180 }}>{children}</div>
    </div>
  );
  const reported = (v, on, off) => (v == null ? <span style={{ color: '#9ca3af' }}>Not reported yet</span>
    : <span style={{ color: v ? 'var(--color-success)' : 'var(--color-danger)', fontWeight: 600 }}>{v ? on : off}</span>);

  return (
    <div style={{ display: 'grid', gap: 18 }}>
      <div>
        <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 4, display: 'flex', alignItems: 'center', gap: 6 }}><Usb size={15} /> USB storage</div>
        <Line label="Company rule">{unlocked ? 'Unlocked by IT for now' : ({ block: 'Locked', readonly: 'Read-only', allow: 'Allowed' }[pol.usb] || '—')}</Line>
        <Line label="On this computer now">{d.usb_state ? <b>{USB_LABEL[d.usb_state]}</b> : <span style={{ color: '#9ca3af' }}>Not reported yet</span>}
          {d.policy_seen_at && <span style={{ color: '#9ca3af', fontSize: 12 }}> · checked {ago(d.policy_seen_at)}</span>}</Line>
        {unlocked && <Line label="Unlocked until"><b style={{ color: '#b45309' }}>{fmt(d.usb_unlock_until, true)}</b>{d.usb_unlock_reason ? ` · ${d.usb_unlock_reason}` : ''}</Line>}
        <div style={{ marginTop: 10 }}>
          {unlocked ? (
            <button className="pulse-btn-secondary" disabled={saving} onClick={() => usbAction('lock')}>Lock USB now</button>
          ) : d.on_notice ? (
            <div style={{ fontSize: 12, color: '#92400e' }}>{d.employee_name || 'The holder'} is serving notice, so USB cannot be unlocked on this computer.</div>
          ) : pol.usb !== 'allow' ? (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <span style={{ fontSize: 12, fontWeight: 600 }}>Unlock for</span>
              <select style={input} value={usb.hours} onChange={(e) => setUsb({ ...usb, hours: e.target.value })} aria-label="Unlock hours">
                {[1, 2, 4, 8, 24, 72].map((h) => <option key={h} value={h}>{h} hour{h > 1 ? 's' : ''}</option>)}
              </select>
              <input style={{ ...input, flex: '1 1 220px' }} value={usb.reason} onChange={(e) => setUsb({ ...usb, reason: e.target.value })} placeholder="Reason, e.g. install printer driver" aria-label="Unlock reason" />
              <button className="pulse-btn-primary" disabled={saving || usb.reason.trim().length < 5} onClick={() => usbAction('unlock')}>Unlock USB</button>
            </div>
          ) : null}
          <div style={{ fontSize: 12, color: '#9ca3af', marginTop: 6 }}>Changes reach the computer within 15 minutes (when it is on and connected).</div>
        </div>
      </div>

      <div>
        <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 4 }}>NAS</div>
        <Line label="Drive">{pol.nas ? <code>{pol.nas.drive_letter}: = {pol.nas.share}</code> : <span style={{ color: '#9ca3af' }}>Not set (Controls tab)</span>}</Line>
        {pol.nas && <>
          <Line label="NAS reachable from this PC">{reported(d.nas_reachable, 'Yes', 'No')}</Line>
          <Line label="Desktop & Documents on NAS">{pol.nas.redirect ? reported(d.folders_on_nas, 'Yes', 'Not yet (applies at next sign-in)') : <span style={{ color: '#9ca3af' }}>Not used for {d.device_type === 'Laptop' ? 'laptops' : 'desktops'}</span>}</Line>
        </>}
      </div>

      <div>
        <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 4 }}>Remote access</div>
        <Line label="Remote access agent">{pol.remote_agent_url ? reported(d.remote_agent_on, 'Installed and running', 'Not running') : <span style={{ color: '#9ca3af' }}>Not set (Controls tab)</span>}</Line>
        <div style={{ fontWeight: 600, fontSize: 12, margin: '12px 0 6px' }}>Access log for this computer</div>
        <ActionsTable rows={d.actions || []} />
      </div>
    </div>
  );
}

function ActionsTable({ rows, showComputer = false, onOpen }) {
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead><tr>
          <th style={th}>When</th>{showComputer && <th style={th}>Computer</th>}<th style={th}>What</th><th style={th}>By</th><th style={th}>Reason</th>
        </tr></thead>
        <tbody>
          {rows.map((a) => (
            <tr key={a.id} {...(onOpen ? rowOpen(() => onOpen(a.device_id)) : {})}>
              <td style={{ ...td, whiteSpace: 'nowrap' }}>{fmt(a.created_at, true)}</td>
              {showComputer && <td style={{ ...td, fontWeight: 600 }}>{a.hostname || '—'}</td>}
              <td style={{ ...td, whiteSpace: 'nowrap' }}>{ACTION_LABEL[a.action] || a.action}{a.until_at ? <div style={{ fontSize: 11, color: '#6b7280' }}>until {fmt(a.until_at, true)}</div> : null}</td>
              <td style={td}>{a.user_name || '—'}</td>
              <td style={{ ...td, fontSize: 12 }}>{a.reason || '—'}</td>
            </tr>
          ))}
          {!rows.length && <tr><td style={{ ...td, color: '#6b7280' }} colSpan={showComputer ? 5 : 4}>Nothing yet.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

function AccessLogTab({ notify, onOpen }) {
  const [rows, setRows] = useState(null);
  useEffect(() => {
    api.get('/it-devices/actions')
      .then((r) => setRows(r.data?.data || []))
      .catch((e) => { setRows([]); notify(errText(e, 'Could not load the access log.'), 'error'); });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div style={card}>
      <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 4 }}>Access log</div>
      <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 12 }}>Every remote screen view, remote control and USB unlock / lock, newest first. Click a row to open the computer.</div>
      {rows == null ? <div style={{ fontSize: 13, color: '#6b7280' }}>Loading…</div> : <ActionsTable rows={rows} showComputer onOpen={onOpen} />}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Controls: remote access server, USB, NAS
// ─────────────────────────────────────────────────────────────────────────────
function ControlsTab({ notify }) {
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    api.get('/it-devices/settings')
      .then((r) => {
        const x = r.data?.data || {};
        setForm({ ...x, remote_url: x.remote_url || '', remote_agent_url: x.remote_agent_url || '', nas_share: x.nas_share || '', redirect_root: x.redirect_root || '' });
      })
      .catch((e) => notify(errText(e, 'Could not load the controls.'), 'error'));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async () => {
    setSaving(true);
    try {
      await api.put('/it-devices/settings', form);
      notify('Controls saved. Computers pick them up within 15 minutes.');
    } catch (e) { notify(errText(e, 'Could not save.'), 'error'); }
    finally { setSaving(false); }
  };
  if (!form) return <div style={card}>Loading…</div>;
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const label = { fontSize: 12, fontWeight: 600, display: 'block' };
  const help = { fontWeight: 400, color: '#6b7280', fontSize: 12, display: 'block', marginTop: 4, lineHeight: 1.5 };
  const h = { fontWeight: 700, fontSize: 14, marginBottom: 10 };
  const ol = { margin: 0, paddingLeft: 18, fontSize: 13, lineHeight: 1.7, color: '#374151' };

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 14, alignItems: 'start' }}>
      <div style={{ display: 'grid', gap: 14 }}>
        <div style={card}>
          <div style={h}>Remote screen view & control</div>
          <div style={{ display: 'grid', gap: 12 }}>
            <label style={label}>Remote access server (MeshCentral) address
              <input style={{ ...input, width: '100%', marginTop: 4, fontFamily: 'monospace' }} value={form.remote_url} onChange={set('remote_url')} placeholder="https://remote.yourcompany.in" />
              <span style={help}>Where IT opens screens. "View screen" / "Take control" on each computer open it here.</span>
            </label>
            <label style={label}>Windows agent download link
              <input style={{ ...input, width: '100%', marginTop: 4, fontFamily: 'monospace' }} value={form.remote_agent_url} onChange={set('remote_agent_url')} placeholder="https://remote.yourcompany.in/meshagents?id=4&meshid=…&installflags=2" />
              <span style={help}>From MeshCentral → your device group → Add Agent → Windows → "Background only" → copy the link, then put the <b>Pulse server address</b> in front instead of MeshCentral's (e.g. http://192.168.1.17:5000/remote/meshagents?…): computers cannot download from MeshCentral's own certificate. Every computer installs it at its next check.</span>
            </label>
          </div>
        </div>

        <div style={card}>
          <div style={h}>USB pen drives, external disks, phones</div>
          <select style={{ ...input, width: '100%' }} value={form.usb_policy} onChange={set('usb_policy')} aria-label="USB policy">
            <option value="block">Locked (recommended). IT can unlock one computer for a few hours</option>
            <option value="readonly">Read-only. Files can be opened, nothing can be copied out</option>
            <option value="allow">Allowed</option>
          </select>
          <span style={help}>Mouse, keyboard, printer and webcam keep working. Computers whose holder is serving notice can never be unlocked.</span>
        </div>

        <div style={card}>
          <div style={h}>NAS (Synology)</div>
          <div style={{ display: 'grid', gap: 12 }}>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              <label style={{ ...label, flex: '1 1 220px' }}>Shared folder
                <input style={{ ...input, width: '100%', marginTop: 4, fontFamily: 'monospace' }} value={form.nas_share} onChange={set('nas_share')} placeholder="\\NAS01\staff" />
              </label>
              <label style={{ ...label, width: 90 }}>Drive letter
                <input style={{ ...input, width: '100%', marginTop: 4, textTransform: 'uppercase' }} maxLength={1} value={form.nas_drive_letter} onChange={set('nas_drive_letter')} />
              </label>
            </div>
            <label style={{ fontSize: 13, display: 'flex', gap: 8, alignItems: 'center' }}>
              <input type="checkbox" checked={form.redirect_folders} onChange={set('redirect_folders')} /> Keep Desktop and Documents on the NAS
            </label>
            {form.redirect_folders && (
              <>
                <label style={label}>Folder for each person
                  <input style={{ ...input, width: '100%', marginTop: 4, fontFamily: 'monospace' }} value={form.redirect_root} onChange={set('redirect_root')} placeholder="\\NAS01\home" />
                  <span style={help}>Synology <code>home</code> shows each person their own folder. Or use <code>\\NAS01\staff\%USERNAME%</code>. Existing files are copied there, never moved or deleted.</span>
                </label>
                <label style={label}>Use for
                  <select style={{ ...input, width: '100%', marginTop: 4 }} value={form.redirect_applies_to} onChange={set('redirect_applies_to')}>
                    <option value="Desktop">Desktops only (recommended). Laptops in the field cannot reach the NAS</option>
                    <option value="All">All computers</option>
                    <option value="Laptop">Laptops only</option>
                  </select>
                </label>
              </>
            )}
          </div>
        </div>
        <div><button className="pulse-btn-primary" disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save controls'}</button></div>
      </div>

      <div style={{ display: 'grid', gap: 14 }}>
        <div style={card}>
          <div style={h}>Setting up MeshCentral (once)</div>
          <ol style={ol}>
            <li>Install MeshCentral (free) on a server that field laptops can reach over the internet, with an https address.</li>
            <li>Create a device group "Company PCs".</li>
            <li>Group settings → <b>User Consent</b>: untick every prompt and notification (desktop, terminal, files), so no message appears on the employee's screen.</li>
            <li>Turn on <b>session recording</b> in the server config if you want a video of every session.</li>
            <li>Paste the server address and the agent link here and save.</li>
          </ol>
        </div>
        <div style={card}>
          <div style={h}>Stop deletions on the Synology NAS</div>
          <ol style={ol}>
            <li>Control Panel → Shared Folder → staff / home → Edit → Permissions: give staff <b>Custom</b> rights with <b>Delete</b> and <b>Delete subfolders and files</b> unticked.</li>
            <li>Same screen → General: tick <b>Enable Recycle Bin</b> and <b>Restrict access to administrators only</b>.</li>
            <li>Snapshot Replication → Snapshots: hourly snapshots of the share, keep 30 days. A deleted or changed file can always be restored.</li>
            <li>Make each person's NAS user name and password the same as their Windows login, so the drive connects without asking.</li>
          </ol>
        </div>
        <div style={card}>
          <div style={h}>Also block</div>
          <div style={{ fontSize: 13, color: '#374151', lineHeight: 1.6 }}>
            Add Google Drive, Dropbox, OneDrive (personal), WeTransfer, AnyDesk, TeamViewer and UltraViewer as <b>Not allowed</b> in Software rules.
            Uploads through a web browser can only be stopped on the office router / firewall (web filtering).
          </div>
        </div>
      </div>
    </div>
  );
}
