/**
 * DocumentSigning.jsx — e-Signatures › Sign & Send (rebuilt 26–27 Nov 26).
 *
 * Tabs
 *   · Waiting for me — requests where I am a signer and it is (or will be) my
 *     turn; "Sign now" opens my own signing link, so OTP / order / expiry apply.
 *   · Requests       — what I raised and what is addressed to me (admins: the
 *     whole company). Filters, clickable tiles, every row opens the request.
 *   · Templates      — reusable PDFs with a saved field layout; bulk send.
 *   · Webhooks       — admin only.
 *
 * The request dialog edits everything that has not been signed yet: details,
 * recipient, signers (add / edit / remove), PDF, fields, reminders, payment,
 * signing order. "Quick Sign" (the sender signing as the recipient) is gone.
 *
 * Other pages open this one with setPage('DocumentSigning', { new:'1',
 * link_type, link_id, link_label, rname, remail, doc_type, title }) or
 * { open: '<request id>' } — see components/LinkedSignatures.jsx.
 */
import { useState, useEffect, useCallback, useMemo } from 'react';
import { FileText } from 'lucide-react';
import api from '@/services/api/client';
import { PageHero, PageShell, StatBand, Stat, rowOpen } from '@/components/pulse-ui';
import ListFilters, { matchesSearch } from '@/features/performance/components/ListFilters';
import SignatureDesigner from '../components/SignatureDesigner';
import SignAsMe from '../components/SignAsMe';
import {
  PURPLE, LIGHT, BORDER, STATUS_META, SIGNER_META, StatusBadge, fmtDate, fmtDateTime, todayIso, errText,
  publicUrl, downloadAuthed, copyText, Dialog, Field, inputStyle, btn, smallBtn, RecordPicker, useEsignMeta,
} from '../components/esignShared';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ROLE_LABEL = { signer: 'Signer', witness: 'Witness', cc: 'CC (copy only)' };
const OPEN = ['pending', 'sent'];

function useToast() {
  const [toast, setToast] = useState(null);
  const notify = useCallback((msg, type = 'success') => { setToast({ msg, type }); setTimeout(() => setToast(null), 4000); }, []);
  const node = toast && (
    <div role="status" style={{ position: 'fixed', top: 20, right: 24, zIndex: 100000, padding: '12px 18px', borderRadius: 10, fontWeight: 600, fontSize: 13, maxWidth: 420,
      background: toast.type === 'success' ? '#dcfce7' : '#fee2e2', color: toast.type === 'success' ? '#15803d' : '#b91c1c', boxShadow: '0 4px 16px rgba(0,0,0,.12)' }}>
      {toast.msg}
    </div>
  );
  return [notify, node];
}

/* ══════════════════════════════════════════════════════════════════════════
   Signer rows (used in Create and in the request dialog)
   ══════════════════════════════════════════════════════════════════════════ */
function SignerEditor({ value, onChange, minOrder = 2 }) {
  const blank = { name: '', email: '', phone: '', role: 'signer' };
  const [draft, setDraft] = useState(blank);
  const add = () => {
    if (!draft.name.trim() || !EMAIL.test(draft.email.trim())) return;
    onChange([...value, { ...draft, order: minOrder + value.length }]);
    setDraft(blank);
  };
  return (
    <div>
      {value.map((s, i) => (
        <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '6px 10px', background: '#f9fafb', borderRadius: 7, marginBottom: 6, fontSize: 13 }}>
          <strong>#{minOrder + i}</strong><span>{s.name}</span><span style={{ color: '#6b7280' }}>{s.email}</span>
          <span style={{ padding: '1px 7px', background: LIGHT, color: PURPLE, borderRadius: 8, fontSize: 11, fontWeight: 600 }}>{ROLE_LABEL[s.role]}</span>
          <button type="button" onClick={() => onChange(value.filter((_, j) => j !== i))} style={{ ...smallBtn('danger'), marginLeft: 'auto' }}>Remove</button>
        </div>
      ))}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.2fr 1fr 130px auto', gap: 6 }}>
        <input value={draft.name} onChange={e => setDraft(d => ({ ...d, name: e.target.value }))} placeholder="Name" style={inputStyle} />
        <input type="email" value={draft.email} onChange={e => setDraft(d => ({ ...d, email: e.target.value }))} placeholder="E-mail" style={inputStyle} />
        <input type="tel" value={draft.phone} onChange={e => setDraft(d => ({ ...d, phone: e.target.value }))} placeholder="Phone (SMS code)" style={inputStyle} />
        <select value={draft.role} onChange={e => setDraft(d => ({ ...d, role: e.target.value }))} style={inputStyle}>
          {Object.entries(ROLE_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
        <button type="button" onClick={add} disabled={!draft.name.trim() || !EMAIL.test(draft.email.trim())} style={btn('primary')}>Add</button>
      </div>
    </div>
  );
}

/* Security / reminders / payment block — shared by Create and Edit. */
function SettingsBlock({ form, set, lockPayment }) {
  return (
    <div style={{ display: 'grid', gap: 8, fontSize: 13 }}>
      <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        Signing order
        <select value={form.signing_mode} onChange={e => set('signing_mode', e.target.value)} style={{ ...inputStyle, width: 'auto' }}>
          <option value="parallel">Everyone at once</option>
          <option value="sequential">One after another (by number)</option>
        </select>
      </label>
      <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <input type="checkbox" checked={!!form.require_otp} onChange={e => set('require_otp', e.target.checked)} />
        Ask each signer for a one-time code (e-mail or SMS) before signing
      </label>
      <label style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <input type="checkbox" checked={!!form.auto_reminder} onChange={e => set('auto_reminder', e.target.checked)} />
        Remind signers automatically every
        <input type="number" min="1" disabled={!form.auto_reminder} value={form.reminder_interval_days} onChange={e => set('reminder_interval_days', e.target.value)} style={{ ...inputStyle, width: 60 }} />
        days, up to
        <input type="number" min="1" disabled={!form.auto_reminder} value={form.max_reminders} onChange={e => set('max_reminders', e.target.value)} style={{ ...inputStyle, width: 60 }} />
        times
      </label>
      <label style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <input type="checkbox" disabled={lockPayment} checked={!!form.payment_required} onChange={e => set('payment_required', e.target.checked)} />
        Collect a payment before signing
        {form.payment_required && (<>
          <select disabled={lockPayment} value={form.payment_currency} onChange={e => set('payment_currency', e.target.value)} style={{ ...inputStyle, width: 'auto' }}>
            {['INR', 'USD', 'EUR', 'GBP', 'AED'].map(c => <option key={c} value={c}>{c}</option>)}
          </select>
          <input disabled={lockPayment} type="number" min="1" value={form.payment_amount ?? ''} onChange={e => set('payment_amount', e.target.value)} placeholder="Amount" style={{ ...inputStyle, width: 110 }} />
          <input disabled={lockPayment} value={form.payment_note ?? ''} onChange={e => set('payment_note', e.target.value)} placeholder="What is it for?" style={{ ...inputStyle, width: 180 }} />
        </>)}
        {lockPayment && <span style={{ fontSize: 11, color: '#15803d' }}>Paid — locked</span>}
      </label>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════════════════
   NEW REQUEST
   ══════════════════════════════════════════════════════════════════════════ */
function CreateDialog({ prefill, onClose, onCreated, notify }) {
  const meta = useEsignMeta();
  const [form, setForm] = useState({
    title: prefill?.title || '', doc_type: prefill?.doc_type || 'Other',
    recipient_name: prefill?.rname || '', recipient_email: prefill?.remail || '', recipient_phone: '',
    message: '', expiry_date: '', signing_mode: 'parallel',
    require_otp: false, auto_reminder: true, reminder_interval_days: 3, max_reminders: 3,
    payment_required: false, payment_amount: '', payment_currency: 'INR', payment_note: '',
  });
  const [linkType, setLinkType] = useState(prefill?.link_type || '');
  const [link, setLink] = useState(prefill?.link_id ? { id: prefill.link_id, label: prefill.link_label || `#${prefill.link_id}` } : null);
  const [signers, setSigners] = useState([]);
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const set = (k, v) => setForm(p => ({ ...p, [k]: v }));

  const pickLink = (r) => {
    setLink(r);
    if (!r) return;
    setForm(p => ({
      ...p,
      recipient_name: p.recipient_name || r.recipient_name || '',
      recipient_email: p.recipient_email || r.recipient_email || '',
      title: p.title || r.label,
      doc_type: p.doc_type !== 'Other' ? p.doc_type : (meta.link_types.find(t => t.value === linkType)?.doc_type || 'Other'),
    }));
  };

  const submit = async (next) => {
    setErr(null);
    if (!form.title.trim() || !form.recipient_name.trim()) { setErr('Title and recipient name are required.'); return; }
    if (!EMAIL.test(form.recipient_email.trim())) { setErr('Enter a valid recipient e-mail.'); return; }
    if (linkType && !link) { setErr('Choose the record to link, or set "Linked to" to None.'); return; }
    if (form.expiry_date && form.expiry_date < todayIso()) { setErr('Expiry date cannot be in the past.'); return; }
    if (next !== 'draft' && !file) { setErr('Attach the PDF to be signed (or save as a draft and attach it later).'); return; }
    setBusy(true);
    try {
      const fd = new FormData();
      Object.entries(form).forEach(([k, v]) => { if (v !== '' && v != null) fd.append(k, typeof v === 'boolean' ? String(v) : v); });
      if (linkType && link) { fd.append('linked_entity_type', linkType); fd.append('linked_entity_id', link.id); }
      fd.append('signers_json', JSON.stringify(signers));
      if (file) fd.append('file', file);
      const r = await api.post('/signatures', fd, { headers: { 'Content-Type': 'multipart/form-data' } });
      const created = r.data?.data;
      if (next === 'send') {
        const s = await api.post(`/signatures/${created.id}/send`);
        const mailed = (s.data.sent || []).some(x => x.sent);
        notify(mailed ? 'Sent — signers e-mailed' : 'Sent. E-mail is not set up — copy each signer’s link from the request.');
      } else notify(next === 'prepare' ? 'Created — place the fields' : 'Draft saved');
      onCreated(created, next);
    } catch (e) { setErr(errText(e, 'Failed to create')); }
    finally { setBusy(false); }
  };

  return (
    <Dialog title="New signing request" width={720} onClose={onClose}
      footer={<>
        <button onClick={onClose} style={btn()}>Cancel</button>
        <button disabled={busy} onClick={() => submit('draft')} style={btn()}>Save as draft</button>
        <button disabled={busy} onClick={() => submit('prepare')} style={btn()}>Create &amp; place fields</button>
        <button disabled={busy} onClick={() => submit('send')} style={btn('primary')}>{busy ? 'Working…' : 'Create & send'}</button>
      </>}>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        <Field label="Document title *" span><input value={form.title} onChange={e => set('title', e.target.value)} placeholder="e.g. NDA — Acme Pvt Ltd" style={inputStyle} /></Field>
        <Field label="Document type">
          <select value={form.doc_type} onChange={e => set('doc_type', e.target.value)} style={inputStyle}>
            {meta.doc_types.map(t => <option key={t} value={t}>{t}</option>)}
          </select>
        </Field>
        <Field label="Expiry date"><input type="date" min={todayIso()} value={form.expiry_date} onChange={e => set('expiry_date', e.target.value)} style={inputStyle} /></Field>
        <Field label="Linked to">
          <select value={linkType} onChange={e => { setLinkType(e.target.value); setLink(null); }} style={inputStyle}>
            <option value="">None (standalone)</option>
            {meta.link_types.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
          </select>
        </Field>
        <Field label="Record"><RecordPicker type={linkType} value={link} onChange={pickLink} /></Field>
        <Field label="PDF to sign" span>
          <input type="file" accept="application/pdf" onChange={e => setFile(e.target.files?.[0] || null)} style={{ fontSize: 13 }} />
          <div style={{ fontSize: 11, color: '#9ca3af', marginTop: 3 }}>PDF only, up to 25 MB. If you send without placing fields, a signature box is added for each signer on the last page.</div>
        </Field>
      </div>

      <div style={{ background: LIGHT, borderRadius: 10, padding: 12, margin: '14px 0' }}>
        <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 8 }}>Primary recipient (signer #1)</div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.2fr 1fr', gap: 10 }}>
          <input value={form.recipient_name} onChange={e => set('recipient_name', e.target.value)} placeholder="Full name *" style={inputStyle} />
          <input type="email" value={form.recipient_email} onChange={e => set('recipient_email', e.target.value)} placeholder="E-mail *" style={inputStyle} />
          <input type="tel" value={form.recipient_phone} onChange={e => set('recipient_phone', e.target.value)} placeholder="Phone (SMS code)" style={inputStyle} />
        </div>
      </div>

      <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 6 }}>More signers / witnesses / CC</div>
      <SignerEditor value={signers} onChange={setSigners} />

      <div style={{ fontSize: 13, fontWeight: 700, margin: '14px 0 6px' }}>Settings</div>
      <SettingsBlock form={form} set={set} />

      <Field label="Message to signers"><textarea rows={2} value={form.message} onChange={e => set('message', e.target.value)} placeholder="Optional" style={{ ...inputStyle, resize: 'vertical', marginTop: 4 }} /></Field>
      {err && <div style={{ marginTop: 12, fontSize: 12, color: '#b91c1c', background: '#fee2e2', padding: '8px 12px', borderRadius: 6 }}>{err}</div>}
    </Dialog>
  );
}

/* ══════════════════════════════════════════════════════════════════════════
   ONE REQUEST — view + edit everything not yet signed
   ══════════════════════════════════════════════════════════════════════════ */
function RequestDialog({ id, onClose, onChanged, onPrepare, onSignAsMe, notify }) {
  const meta = useEsignMeta();
  const [d, setD] = useState(null);
  const [form, setForm] = useState(null);
  const [link, setLink] = useState(null);
  const [linkType, setLinkType] = useState('');
  const [busy, setBusy] = useState(false);
  const [editSigner, setEditSigner] = useState(null);
  const [newSigners, setNewSigners] = useState([]);
  const [tab, setTab] = useState('details');

  const load = useCallback(async () => {
    try {
      const r = await api.get(`/signatures/${id}`);
      const x = r.data.data;
      setD(x);
      setForm({
        title: x.title, doc_type: x.doc_type || 'Other', message: x.message || '', expiry_date: x.expiry_date ? String(x.expiry_date).slice(0, 10) : '',
        recipient_name: x.recipient_name, recipient_email: x.recipient_email, recipient_phone: x.recipient_phone || '',
        signing_mode: x.signing_mode || 'parallel', require_otp: !!x.require_otp, auto_reminder: !!x.auto_reminder,
        reminder_interval_days: x.reminder_interval_days || 3, max_reminders: x.max_reminders || 3,
        payment_required: !!x.payment_required, payment_amount: x.payment_amount ?? '', payment_currency: x.payment_currency || 'INR', payment_note: x.payment_note || '',
      });
      setLinkType(x.linked_entity_type || '');
      setLink(x.linked_entity_type ? { id: x.linked_entity_id, label: x.linked_label || `#${x.linked_entity_id}` } : null);
    } catch (e) { notify(errText(e, 'Could not open the request'), 'error'); onClose(); }
  }, [id, notify, onClose]);
  useEffect(() => { load(); }, [load]);

  const act = async (fn, okMsg) => {
    setBusy(true);
    try { const r = await fn(); if (okMsg) notify(typeof okMsg === 'function' ? okMsg(r) : okMsg); await load(); onChanged(); return r; }
    catch (e) { notify(errText(e), 'error'); return null; }
    finally { setBusy(false); }
  };
  if (!d || !form) return <Dialog title="Loading…" onClose={onClose}><div style={{ color: '#9ca3af' }}>Loading…</div></Dialog>;

  const set = (k, v) => setForm(p => ({ ...p, [k]: v }));
  const editable = d.editable;
  const signedAny = (d.signers || []).some(s => s.status === 'signed');

  const saveDetails = () => {
    if (!form.title.trim()) return notify('Title cannot be empty', 'error');
    if (!EMAIL.test(form.recipient_email.trim())) return notify('Enter a valid recipient e-mail', 'error');
    if (linkType && !link) return notify('Choose the linked record, or set Linked to = None', 'error');
    return act(() => api.put(`/signatures/${d.id}`, {
      ...form, linked_entity_type: linkType || null, linked_entity_id: linkType ? link?.id : null,
    }), 'Saved');
  };
  const replacePdf = (f) => {
    if (!f) return;
    const fd = new FormData(); fd.append('file', f);
    act(() => api.post(`/signatures/${d.id}/source`, fd, { headers: { 'Content-Type': 'multipart/form-data' } }), 'PDF attached');
  };
  const send = () => act(() => api.post(`/signatures/${d.id}/send`),
    r => (r.data.sent || []).some(x => x.sent) ? 'Sent — signers e-mailed' : 'Sent. E-mail is not set up — use “Copy link” for each signer.');
  const remind = () => act(() => api.post(`/signatures/${d.id}/remind`),
    r => (r.data.reminded || []).some(x => x.sent) ? 'Reminder e-mailed' : 'Reminder logged — e-mail is not set up, share the links instead.');
  const revoke = () => {
    const reason = window.prompt('Why are you withdrawing this request? (shown to signers)');
    if (reason === null) return;
    act(() => api.post(`/signatures/${d.id}/revoke`, { reason }), 'Request revoked');
  };
  const copyLink = async (s) => {
    const r = await act(() => api.post(`/signatures/${d.id}/signers/${s.id}/link`));
    if (r?.data?.link) notify(await copyText(publicUrl(r.data.link)) ? `Link for ${s.signer_name} copied` : publicUrl(r.data.link));
  };
  // Sign with my saved signature inside Pulse (password-confirmed). "Sign via
  // link" is offered inside the signing screen for drawing a fresh one.
  const signNow = () => onSignAsMe(d.id);
  const inPerson = async (s) => {
    const tabW = window.open('', '_blank');
    try {
      const r = await api.post(`/signatures/${d.id}/in-person`, s ? { signer_id: s.id } : {});
      if (tabW) tabW.location.href = `/sign/${r.data.token}`; else window.open(`/sign/${r.data.token}`, '_blank', 'noopener');
      notify(`In-person signing opened for ${r.data.signer.name}`); load(); onChanged();
    } catch (e) { tabW?.close(); notify(errText(e), 'error'); }
  };
  const verify = async () => {
    try { const r = await api.get(`/signatures/${d.id}/verify`); notify(r.data.verified ? 'Verified — the signed PDF matches its fingerprint' : (r.data.reason || 'The file does NOT match its fingerprint'), r.data.verified ? 'success' : 'error'); }
    catch (e) { notify(errText(e), 'error'); }
  };
  const saveSigner = () => act(() => api.put(`/signatures/${d.id}/signers/${editSigner.id}`, editSigner), 'Signer updated').then(() => setEditSigner(null));
  const removeSigner = (s) => window.confirm(`Remove ${s.signer_name}?`) && act(() => api.delete(`/signatures/${d.id}/signers/${s.id}`), 'Signer removed');
  const addSigners = async () => {
    for (const s of newSigners) {
      await act(() => api.post(`/signatures/${d.id}/signers`, { signer_name: s.name, signer_email: s.email, signer_phone: s.phone || undefined, role: s.role }));
    }
    setNewSigners([]); notify('Signers added');
  };

  const TABS = [['details', 'Details'], ['signers', `Signers (${(d.signers || []).length})`], ['activity', 'Activity'], ['files', `Attachments (${(d.attachments || []).length})`]];
  const footer = (<>
    {d.waiting_for_me && <button onClick={signNow} disabled={!d.my_turn} title={d.my_turn ? '' : 'Waiting for an earlier signer'} style={btn('primary')}>{d.my_turn ? 'Sign now' : 'Not your turn yet'}</button>}
    {d.can_manage && OPEN.includes(d.status) && <>
      {<button onClick={() => onPrepare(d)} disabled={busy || signedAny || !d.page_count} title={!d.page_count ? 'Attach the PDF first' : ''} style={btn()}>Place fields ({d.field_count})</button>}
      <button onClick={() => inPerson(null)} disabled={busy} style={btn()}>Sign in person</button>
      {d.status === 'sent' && <button onClick={remind} disabled={busy} style={btn()}>Remind</button>}
      <button onClick={revoke} disabled={busy} style={btn('danger')}>Revoke</button>
      {d.status === 'pending' && <button onClick={send} disabled={busy} style={btn('primary')}>Send</button>}
    </>}
    {d.status === 'signed' && <>
      <button onClick={verify} style={btn()}>Verify</button>
      <button onClick={() => downloadAuthed(`/signatures/${d.id}/certificate`, `certificate-${d.id}.pdf`, m => notify(m, 'error'))} style={btn()}>Certificate</button>
      {d.page_count ? <button onClick={() => downloadAuthed(`/signatures/${d.id}/signed-pdf`, `signed-${d.id}.pdf`, m => notify(m, 'error'))} style={btn('primary')}>Signed PDF</button> : null}
    </>}
    <button onClick={onClose} style={btn()}>Close</button>
  </>);

  return (
    <Dialog width={780} onClose={onClose} footer={footer}
      title={<span style={{ display: 'inline-flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>{d.title} <StatusBadge status={d.status} /></span>}
      subtitle={`#${d.id} · raised by ${d.raised_by_name || '—'} · ${fmtDate(d.created_at)}${d.linked_label ? ` · linked to ${d.linked_label}` : ''}${d.declined_reason ? ` · ${d.declined_reason}` : ''}`}>
      <div style={{ display: 'flex', gap: 4, marginBottom: 14, borderBottom: `1px solid ${BORDER}` }}>
        {TABS.map(([k, l]) => (
          <button key={k} onClick={() => setTab(k)} style={{ padding: '7px 12px', border: 'none', background: 'none', cursor: 'pointer', fontSize: 13, fontWeight: 600,
            color: tab === k ? PURPLE : '#6b7280', borderBottom: `2px solid ${tab === k ? PURPLE : 'transparent'}`, marginBottom: -1 }}>{l}</button>
        ))}
      </div>

      {tab === 'details' && (
        <fieldset disabled={!editable || busy} style={{ border: 'none', padding: 0, margin: 0 }}>
          {!editable && <div style={{ fontSize: 12, color: '#6b7280', background: '#f9fafb', padding: '8px 12px', borderRadius: 6, marginBottom: 12 }}>
            {d.can_manage ? `This request is ${STATUS_META[d.status]?.label.toLowerCase()} — it can no longer be changed.` : 'Only the person who raised this request (or an admin) can change it.'}
          </div>}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <Field label="Title" span><input value={form.title} onChange={e => set('title', e.target.value)} style={inputStyle} /></Field>
            <Field label="Document type">
              <select value={form.doc_type} onChange={e => set('doc_type', e.target.value)} style={inputStyle}>
                {[...new Set([...meta.doc_types, form.doc_type])].map(t => <option key={t} value={t}>{t}</option>)}
              </select>
            </Field>
            <Field label="Expiry date"><input type="date" min={todayIso()} value={form.expiry_date} onChange={e => set('expiry_date', e.target.value)} style={inputStyle} /></Field>
            <Field label="Linked to">
              <select value={linkType} onChange={e => { setLinkType(e.target.value); setLink(null); }} style={inputStyle}>
                <option value="">None (standalone)</option>
                {meta.link_types.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
              </select>
            </Field>
            <Field label="Record"><RecordPicker type={linkType} value={link} onChange={setLink} disabled={!editable} /></Field>
            <Field label="Recipient name"><input value={form.recipient_name} disabled={signedAny && d.signers?.[0]?.status === 'signed'} onChange={e => set('recipient_name', e.target.value)} style={inputStyle} /></Field>
            <Field label="Recipient e-mail"><input type="email" value={form.recipient_email} disabled={d.signers?.[0]?.status === 'signed'} onChange={e => set('recipient_email', e.target.value)} style={inputStyle} /></Field>
            <Field label="Recipient phone (SMS code)"><input value={form.recipient_phone} onChange={e => set('recipient_phone', e.target.value)} style={inputStyle} /></Field>
            <Field label="PDF">
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12 }}>
                <span style={{ color: d.page_count ? '#111827' : '#b45309' }}>{d.page_count ? `${d.source_file_name || 'document.pdf'} · ${d.page_count} page${d.page_count > 1 ? 's' : ''}` : 'No PDF attached'}</span>
                {editable && !signedAny && <label style={{ ...smallBtn(), display: 'inline-block' }}>{d.page_count ? 'Replace' : 'Attach'}<input type="file" accept="application/pdf" hidden onChange={e => replacePdf(e.target.files?.[0])} /></label>}
              </div>
            </Field>
            <Field label="Message to signers" span><textarea rows={2} value={form.message} onChange={e => set('message', e.target.value)} style={{ ...inputStyle, resize: 'vertical' }} /></Field>
          </div>
          <div style={{ fontSize: 13, fontWeight: 700, margin: '14px 0 6px' }}>Settings</div>
          <SettingsBlock form={form} set={set} lockPayment={d.payment_status === 'paid'} />
          {d.payment_required && <div style={{ fontSize: 12, color: '#6b7280', marginTop: 6 }}>Payment status: <strong>{d.payment_status}</strong>{d.payment_ref ? ` · ref ${d.payment_ref}` : ''}</div>}
          {editable && <div style={{ textAlign: 'right', marginTop: 12 }}><button onClick={saveDetails} style={btn('primary')}>Save changes</button></div>}
        </fieldset>
      )}

      {tab === 'signers' && (
        <div>
          <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 8 }}>
            {d.signing_mode === 'sequential' ? 'One after another, in number order.' : 'Everyone signs at the same time.'} CC recipients get a copy and do not sign.
          </div>
          {(d.signers || []).map(s => {
            const sm = SIGNER_META[s.status] || SIGNER_META.pending;
            const canEdit = d.can_manage && OPEN.includes(d.status) && s.status !== 'signed';
            if (editSigner?.id === s.id) {
              return (
                <div key={s.id} style={{ display: 'grid', gridTemplateColumns: '60px 1fr 1.2fr 1fr 120px auto auto', gap: 6, alignItems: 'center', padding: 8, background: LIGHT, borderRadius: 8, marginBottom: 6 }}>
                  <input type="number" min="2" disabled={s.signing_order === 1} value={editSigner.signing_order} onChange={e => setEditSigner(x => ({ ...x, signing_order: e.target.value }))} style={inputStyle} />
                  <input value={editSigner.signer_name} onChange={e => setEditSigner(x => ({ ...x, signer_name: e.target.value }))} style={inputStyle} />
                  <input value={editSigner.signer_email} onChange={e => setEditSigner(x => ({ ...x, signer_email: e.target.value }))} style={inputStyle} />
                  <input value={editSigner.signer_phone || ''} onChange={e => setEditSigner(x => ({ ...x, signer_phone: e.target.value }))} placeholder="Phone" style={inputStyle} />
                  <select disabled={s.signing_order === 1} value={editSigner.role} onChange={e => setEditSigner(x => ({ ...x, role: e.target.value }))} style={inputStyle}>
                    {Object.entries(ROLE_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                  </select>
                  <button onClick={saveSigner} disabled={busy} style={smallBtn('primary')}>Save</button>
                  <button onClick={() => setEditSigner(null)} style={smallBtn()}>Cancel</button>
                </div>
              );
            }
            return (
              <div key={s.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 12px', border: `1px solid ${BORDER}`, borderRadius: 8, marginBottom: 6, flexWrap: 'wrap' }}>
                <strong style={{ fontSize: 13 }}>#{s.signing_order}</strong>
                <div style={{ minWidth: 180 }}>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>{s.signer_name} <span style={{ fontSize: 11, color: '#6b7280', fontWeight: 400 }}>· {ROLE_LABEL[s.role]}</span></div>
                  <div style={{ fontSize: 11, color: '#6b7280' }}>{s.signer_email}{s.signer_phone ? ` · ${s.signer_phone}` : ''}{s.delegated_from_name ? ` · delegated by ${s.delegated_from_name}` : ''}</div>
                </div>
                <span style={{ fontSize: 12, fontWeight: 700, color: sm.color }}>{s.role === 'cc' ? 'Copy only' : sm.label}{s.signed_at ? ` · ${fmtDateTime(s.signed_at)}` : ''}{s.in_person ? ' · in person' : ''}</span>
                <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                  {d.can_manage && d.status === 'sent' && s.role !== 'cc' && s.status !== 'signed' && <button onClick={() => copyLink(s)} style={smallBtn()}>Copy link</button>}
                  {d.can_manage && d.status === 'sent' && s.role !== 'cc' && s.status !== 'signed' && <button onClick={() => inPerson(s)} style={smallBtn()}>In person</button>}
                  {canEdit && <button onClick={() => setEditSigner({ ...s })} style={smallBtn()}>Edit</button>}
                  {canEdit && s.signing_order !== 1 && <button onClick={() => removeSigner(s)} style={smallBtn('danger')}>Remove</button>}
                </div>
              </div>
            );
          })}
          {d.can_manage && OPEN.includes(d.status) && (
            <div style={{ marginTop: 12 }}>
              <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 6 }}>Add signers</div>
              <SignerEditor value={newSigners} onChange={setNewSigners} minOrder={Math.max(...(d.signers || []).map(s => s.signing_order), 1) + 1} />
              {newSigners.length > 0 && <div style={{ textAlign: 'right', marginTop: 8 }}><button onClick={addSigners} disabled={busy} style={btn('primary')}>Save {newSigners.length} signer{newSigners.length > 1 ? 's' : ''}</button></div>}
            </div>
          )}
        </div>
      )}

      {tab === 'activity' && (
        <div>
          {(d.audit_trail || []).length === 0 ? <div style={{ color: '#9ca3af', fontSize: 13 }}>No events yet.</div> : (d.audit_trail || []).map(e => (
            <div key={e.id} style={{ display: 'flex', gap: 10, padding: '8px 0', borderBottom: '1px solid #f3f4f6' }}>
              <div style={{ width: 8, height: 8, borderRadius: '50%', background: PURPLE, marginTop: 5, flexShrink: 0 }} />
              <div>
                <div style={{ fontWeight: 600, fontSize: 13, textTransform: 'capitalize' }}>{String(e.event).replace(/_/g, ' ')}</div>
                <div style={{ fontSize: 11, color: '#6b7280' }}>{e.actor_name || 'system'} · {fmtDateTime(e.occurred_at)}{e.actor_ip ? ` · IP ${e.actor_ip}` : ''}</div>
              </div>
            </div>
          ))}
        </div>
      )}

      {tab === 'files' && (
        <div>
          {(d.attachments || []).length === 0 ? <div style={{ color: '#9ca3af', fontSize: 13 }}>Signers have not attached any files.</div> : (d.attachments || []).map(a => (
            <div key={a.id} style={{ display: 'flex', gap: 10, alignItems: 'center', padding: '8px 0', borderBottom: '1px solid #f3f4f6', fontSize: 13 }}>
              <span style={{ flex: 1 }}>{a.file_name} <span style={{ color: '#9ca3af', fontSize: 11 }}>· {a.uploaded_by_name} · {fmtDateTime(a.created_at)}</span></span>
              <button onClick={() => downloadAuthed(`/signatures/${d.id}/attachments/${a.id}/download`, a.file_name, m => notify(m, 'error'))} style={smallBtn()}>Download</button>
            </div>
          ))}
        </div>
      )}
    </Dialog>
  );
}

/* ══════════════════════════════════════════════════════════════════════════
   TEMPLATES
   ══════════════════════════════════════════════════════════════════════════ */
function TemplateDialog({ tpl, onClose, onSaved, notify }) {
  const meta = useEsignMeta();
  const [f, setF] = useState({ name: tpl?.name || '', doc_type: tpl?.doc_type || 'Other', description: tpl?.description || '', message: tpl?.message || '', expiry_days: tpl?.expiry_days || 14, require_otp: !!tpl?.require_otp });
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));
  const save = async () => {
    if (!f.name.trim()) return notify('Template name is required', 'error');
    if (!tpl && !file) return notify('Choose the PDF for this template', 'error');
    setBusy(true);
    try {
      let saved;
      if (tpl) saved = (await api.put(`/signatures/templates/${tpl.id}`, f)).data.data;
      else {
        const fd = new FormData(); Object.entries(f).forEach(([k, v]) => fd.append(k, String(v))); fd.append('file', file);
        saved = (await api.post('/signatures/templates', fd, { headers: { 'Content-Type': 'multipart/form-data' } })).data.data;
      }
      notify(tpl ? 'Template saved' : 'Template created — now place its fields');
      onSaved(saved, !tpl);
    } catch (e) { notify(errText(e), 'error'); }
    finally { setBusy(false); }
  };
  return (
    <Dialog title={tpl ? `Edit template — ${tpl.name}` : 'New template'} onClose={onClose}
      footer={<><button onClick={onClose} style={btn()}>Cancel</button><button disabled={busy} onClick={save} style={btn('primary')}>{busy ? 'Saving…' : tpl ? 'Save' : 'Create'}</button></>}>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        <Field label="Name *"><input value={f.name} onChange={e => set('name', e.target.value)} style={inputStyle} /></Field>
        <Field label="Document type"><select value={f.doc_type} onChange={e => set('doc_type', e.target.value)} style={inputStyle}>{[...new Set([...meta.doc_types, f.doc_type])].map(t => <option key={t}>{t}</option>)}</select></Field>
        <Field label="Description" span><input value={f.description} onChange={e => set('description', e.target.value)} style={inputStyle} /></Field>
        <Field label="Default message" span><textarea rows={2} value={f.message} onChange={e => set('message', e.target.value)} style={{ ...inputStyle, resize: 'vertical' }} /></Field>
        <Field label="Expires after (days)"><input type="number" min="1" value={f.expiry_days} onChange={e => set('expiry_days', e.target.value)} style={inputStyle} /></Field>
        <Field label=" "><label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13 }}><input type="checkbox" checked={f.require_otp} onChange={e => set('require_otp', e.target.checked)} /> Ask for a one-time code</label></Field>
        {!tpl && <Field label="PDF *" span><input type="file" accept="application/pdf" onChange={e => setFile(e.target.files?.[0] || null)} /></Field>}
      </div>
    </Dialog>
  );
}

function UseTemplateDialog({ tpl, onClose, onCreated, notify }) {
  const [f, setF] = useState({ title: tpl.name, recipient_name: '', recipient_email: '', recipient_phone: '', expiry_date: '', message: tpl.message || '' });
  const [busy, setBusy] = useState(false);
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));
  const go = async (send) => {
    if (!f.title.trim() || !f.recipient_name.trim() || !EMAIL.test(f.recipient_email.trim())) return notify('Title, recipient name and a valid e-mail are required', 'error');
    setBusy(true);
    try {
      const r = await api.post(`/signatures/templates/${tpl.id}/use`, f);
      if (send) await api.post(`/signatures/${r.data.data.id}/send`);
      notify(send ? 'Sent for signature' : 'Draft created');
      onCreated(r.data.data);
    } catch (e) { notify(errText(e), 'error'); }
    finally { setBusy(false); }
  };
  return (
    <Dialog title={`Use template — ${tpl.name}`} onClose={onClose}
      footer={<><button onClick={onClose} style={btn()}>Cancel</button><button disabled={busy} onClick={() => go(false)} style={btn()}>Create draft</button><button disabled={busy} onClick={() => go(true)} style={btn('primary')}>Create &amp; send</button></>}>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        <Field label="Title *" span><input value={f.title} onChange={e => set('title', e.target.value)} style={inputStyle} /></Field>
        <Field label="Recipient name *"><input value={f.recipient_name} onChange={e => set('recipient_name', e.target.value)} style={inputStyle} /></Field>
        <Field label="Recipient e-mail *"><input type="email" value={f.recipient_email} onChange={e => set('recipient_email', e.target.value)} style={inputStyle} /></Field>
        <Field label="Phone (SMS code)"><input value={f.recipient_phone} onChange={e => set('recipient_phone', e.target.value)} style={inputStyle} /></Field>
        <Field label="Expiry date"><input type="date" min={todayIso()} value={f.expiry_date} onChange={e => set('expiry_date', e.target.value)} style={inputStyle} /></Field>
        <Field label="Message" span><textarea rows={2} value={f.message} onChange={e => set('message', e.target.value)} style={{ ...inputStyle, resize: 'vertical' }} /></Field>
      </div>
      <div style={{ fontSize: 11, color: '#9ca3af', marginTop: 8 }}>The template’s field layout ({(tpl.fields_json || []).length} fields) is copied onto the request.</div>
    </Dialog>
  );
}

function BulkSendDialog({ templates, onClose, onSent, notify }) {
  const [templateId, setTemplateId] = useState('');
  const [raw, setRaw] = useState('');
  const [opts, setOpts] = useState({ message: '', require_otp: false, auto_reminder: true, expiry_date: '' });
  const [busy, setBusy] = useState(false);
  const recipients = useMemo(() => raw.split('\n').map(l => l.trim()).filter(Boolean).map(line => {
    const [name, email, phone] = line.split(',').map(x => (x || '').trim());
    return { name, email, phone };
  }), [raw]);
  const valid = recipients.filter(r => r.name && EMAIL.test(r.email || ''));
  const submit = async () => {
    if (!templateId) return notify('Choose a template', 'error');
    if (!valid.length) return notify('Add at least one line: Name, e-mail', 'error');
    setBusy(true);
    try {
      const r = await api.post('/signatures/bulk', { template_id: Number(templateId), recipients: valid, ...opts });
      notify(`Sent to ${r.data.count} recipient(s)${(r.data.created || []).some(c => c.sent) ? '' : ' — e-mail is not set up, share links from each request'}`);
      onSent();
    } catch (e) { notify(errText(e), 'error'); }
    finally { setBusy(false); }
  };
  return (
    <Dialog title="Bulk send from a template" width={640} onClose={onClose}
      footer={<><button onClick={onClose} style={btn()}>Cancel</button><button disabled={busy || !valid.length} onClick={submit} style={btn('primary')}>{busy ? 'Sending…' : `Send to ${valid.length}`}</button></>}>
      {templates.length === 0 ? <div style={{ fontSize: 13, color: '#9ca3af' }}>No templates yet — create one on the Templates tab first.</div> : (<>
        <Field label="Template"><select value={templateId} onChange={e => setTemplateId(e.target.value)} style={inputStyle}>
          <option value="">Choose a template…</option>
          {templates.map(t => <option key={t.id} value={t.id}>{t.name} · {(t.fields_json || []).length} fields</option>)}
        </select></Field>
        <div style={{ marginTop: 12 }}><Field label="Recipients — one per line: Name, e-mail, phone (optional)">
          <textarea rows={6} value={raw} onChange={e => setRaw(e.target.value)} placeholder={'Arjun Sharma, arjun@example.com, +919812345678\nMeera Nair, meera@example.com'} style={{ ...inputStyle, fontFamily: 'monospace' }} />
        </Field></div>
        <div style={{ fontSize: 12, color: valid.length === recipients.length ? '#15803d' : '#b45309', margin: '4px 0 10px' }}>
          {valid.length} valid{recipients.length > valid.length ? ` · ${recipients.length - valid.length} line(s) skipped (need a name and a valid e-mail)` : ''}
        </div>
        <textarea rows={2} value={opts.message} onChange={e => setOpts(o => ({ ...o, message: e.target.value }))} placeholder="Message to everyone (optional)" style={{ ...inputStyle, marginBottom: 10 }} />
        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 13 }}>
          <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}><input type="checkbox" checked={opts.require_otp} onChange={e => setOpts(o => ({ ...o, require_otp: e.target.checked }))} /> One-time code</label>
          <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}><input type="checkbox" checked={opts.auto_reminder} onChange={e => setOpts(o => ({ ...o, auto_reminder: e.target.checked }))} /> Auto-remind</label>
          <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>Expiry <input type="date" min={todayIso()} value={opts.expiry_date} onChange={e => setOpts(o => ({ ...o, expiry_date: e.target.value }))} style={{ ...inputStyle, width: 150 }} /></label>
        </div>
      </>)}
    </Dialog>
  );
}

function TemplatesTab({ notify, onCreatedRequest }) {
  const [list, setList] = useState([]);
  const [q, setQ] = useState('');
  const [type, setType] = useState('');
  const [editing, setEditing] = useState(null);   // tpl | 'new'
  const [using, setUsing] = useState(null);
  const [designing, setDesigning] = useState(null);
  const [bulk, setBulk] = useState(false);
  const load = useCallback(async () => {
    try { const r = await api.get('/signatures/templates'); setList(r.data.data || []); } catch { setList([]); }
  }, []);
  useEffect(() => { load(); }, [load]);
  const del = async (t) => {
    if (!window.confirm(`Delete template "${t.name}"? Requests already made from it are not affected.`)) return;
    try { await api.delete(`/signatures/templates/${t.id}`); notify('Template deleted'); load(); } catch (e) { notify(errText(e), 'error'); }
  };
  const shown = list.filter(t => (!type || t.doc_type === type) && matchesSearch(q, t.name, t.description, t.doc_type, t.created_by_display));
  return (
    <div>
      <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
        <button onClick={() => setEditing('new')} style={btn('primary')}>+ New template</button>
        <button onClick={() => setBulk(true)} style={btn()}>Bulk send</button>
      </div>
      <ListFilters search={q} onSearch={setQ} placeholder="Search templates…" noun="template" shown={shown.length} total={list.length}
        selects={[{ key: 'type', label: 'Type', value: type, onChange: setType, options: [...new Set(list.map(t => t.doc_type))].map(v => ({ value: v, label: v })) }]}
        onClear={() => { setQ(''); setType(''); }} />
      <div style={{ background: '#fff', border: `1px solid ${BORDER}`, borderRadius: 12, overflow: 'hidden' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
          <thead><tr style={{ background: '#f9fafb' }}>{['Template', 'Type', 'Pages', 'Fields', 'Expires after', 'By', ''].map(h => <th key={h} style={{ padding: '10px 14px', textAlign: 'left', fontWeight: 600 }}>{h}</th>)}</tr></thead>
          <tbody>
            {shown.length === 0 ? <tr><td colSpan={7} style={{ padding: 30, textAlign: 'center', color: '#9ca3af' }}>{list.length ? 'No templates match.' : 'No templates yet.'}</td></tr> : shown.map(t => (
              <tr key={t.id} {...rowOpen(() => setUsing(t))} style={{ borderTop: '1px solid #f3f4f6', cursor: 'pointer' }}>
                <td style={{ padding: '10px 14px' }}><div style={{ fontWeight: 600 }}>{t.name}</div>{t.description && <div style={{ fontSize: 11, color: '#9ca3af' }}>{t.description}</div>}</td>
                <td style={{ padding: '10px 14px' }}>{t.doc_type}</td>
                <td style={{ padding: '10px 14px' }}>{t.page_count || '—'}</td>
                <td style={{ padding: '10px 14px', color: (t.fields_json || []).length ? '#111827' : '#b45309' }}>{(t.fields_json || []).length || 'None — add'}</td>
                <td style={{ padding: '10px 14px' }}>{t.expiry_days} days</td>
                <td style={{ padding: '10px 14px', color: '#6b7280' }}>{t.created_by_display || t.created_by_name}</td>
                <td style={{ padding: '10px 14px' }}>
                  <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                    <button onClick={() => setUsing(t)} style={smallBtn('primary')}>Use</button>
                    {t.can_manage && <button onClick={() => setDesigning(t)} style={smallBtn()}>Fields</button>}
                    {t.can_manage && <button onClick={() => setEditing(t)} style={smallBtn()}>Edit</button>}
                    {t.can_manage && <button onClick={() => del(t)} style={smallBtn('danger')}>Delete</button>}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {editing && <TemplateDialog tpl={editing === 'new' ? null : editing} notify={notify} onClose={() => setEditing(null)}
        onSaved={(t, isNew) => { setEditing(null); load(); if (isNew) setDesigning(t); }} />}
      {using && <UseTemplateDialog tpl={using} notify={notify} onClose={() => setUsing(null)} onCreated={r => { setUsing(null); onCreatedRequest(r); }} />}
      {designing && <SignatureDesigner template={designing} notify={notify} onClose={() => { setDesigning(null); load(); }} onSaved={load} />}
      {bulk && <BulkSendDialog templates={list} notify={notify} onClose={() => setBulk(false)} onSent={() => { setBulk(false); onCreatedRequest(null); }} />}
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════════════════
   WEBHOOKS (admin)
   ══════════════════════════════════════════════════════════════════════════ */
const WEBHOOK_EVENTS = ['all', 'request.sent', 'signer.signed', 'request.completed', 'request.declined', 'request.revoked', 'signer.delegated', 'payment.captured'];
function WebhooksTab({ notify }) {
  const [list, setList] = useState([]);
  const [form, setForm] = useState({ url: '', events: ['all'], description: '' });
  const [secret, setSecret] = useState(null);
  const [editing, setEditing] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => { api.get('/signatures/webhooks').then(r => setList(r.data.data || [])).catch(() => setList([])); }, []);
  useEffect(() => { load(); }, [load]);
  const toggleEvent = (f, ev) => {
    if (ev === 'all') return { ...f, events: ['all'] };
    const has = f.events.includes(ev);
    const next = has ? f.events.filter(x => x !== ev) : [...f.events.filter(x => x !== 'all'), ev];
    return { ...f, events: next.length ? next : ['all'] };
  };
  const create = async () => {
    setBusy(true);
    try { const r = await api.post('/signatures/webhooks', form); setSecret(r.data.data?.secret || null); setForm({ url: '', events: ['all'], description: '' }); notify('Webhook added'); load(); }
    catch (e) { notify(errText(e), 'error'); } finally { setBusy(false); }
  };
  const save = async () => {
    try { await api.put(`/signatures/webhooks/${editing.id}`, { url: editing.url, events: editing.events, description: editing.description }); setEditing(null); notify('Webhook saved'); load(); }
    catch (e) { notify(errText(e), 'error'); }
  };
  const test = async (id) => {
    try { const r = await api.post(`/signatures/webhooks/${id}/test`); notify(r.data.success ? `Test OK (HTTP ${r.data.status})` : `Test failed: ${r.data.error || r.data.status}`, r.data.success ? 'success' : 'error'); load(); }
    catch (e) { notify(errText(e, 'Test failed'), 'error'); }
  };
  const chips = (f, setF) => (
    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
      {WEBHOOK_EVENTS.map(ev => {
        const on = f.events.includes(ev);
        return <button type="button" key={ev} onClick={() => setF(toggleEvent(f, ev))} style={{ padding: '3px 9px', borderRadius: 12, fontSize: 11, fontWeight: 600, cursor: 'pointer', border: `1px solid ${on ? PURPLE : BORDER}`, background: on ? PURPLE : '#fff', color: on ? '#fff' : '#6b7280' }}>{ev}</button>;
      })}
    </div>
  );
  return (
    <div style={{ maxWidth: 900 }}>
      <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 12 }}>Pulse posts signing events to these addresses, signed with HMAC-SHA256 in the <code>X-Pulse-Signature</code> header. Only public https addresses are accepted.</div>
      {secret && <div style={{ background: '#ede9fe', border: '1px solid #c4b5fd', borderRadius: 8, padding: '10px 12px', marginBottom: 14, fontSize: 12 }}>
        <strong>Signing secret (shown once — copy it now):</strong><div style={{ fontFamily: 'monospace', wordBreak: 'break-all', marginTop: 4 }}>{secret}</div></div>}
      <div style={{ background: LIGHT, borderRadius: 10, padding: 14, marginBottom: 16, display: 'grid', gap: 8 }}>
        <strong style={{ fontSize: 13 }}>Add endpoint</strong>
        <input value={form.url} onChange={e => setForm(f => ({ ...f, url: e.target.value }))} placeholder="https://your-app.example.com/webhooks/pulse-sign" style={inputStyle} />
        <input value={form.description} onChange={e => setForm(f => ({ ...f, description: e.target.value }))} placeholder="Description (optional)" style={inputStyle} />
        {chips(form, setForm)}
        <div><button onClick={create} disabled={busy || !form.url} style={btn('primary')}>{busy ? 'Adding…' : 'Add webhook'}</button></div>
      </div>
      {list.length === 0 ? <div style={{ fontSize: 13, color: '#9ca3af' }}>No webhooks configured.</div> : list.map(w => (
        <div key={w.id} style={{ border: `1px solid ${BORDER}`, borderRadius: 8, padding: '10px 12px', marginBottom: 8, background: '#fff' }}>
          {editing?.id === w.id ? (
            <div style={{ display: 'grid', gap: 8 }}>
              <input value={editing.url} onChange={e => setEditing(x => ({ ...x, url: e.target.value }))} style={inputStyle} />
              <input value={editing.description || ''} onChange={e => setEditing(x => ({ ...x, description: e.target.value }))} placeholder="Description" style={inputStyle} />
              {chips(editing, setEditing)}
              <div style={{ display: 'flex', gap: 6 }}><button onClick={save} style={smallBtn('primary')}>Save</button><button onClick={() => setEditing(null)} style={smallBtn()}>Cancel</button></div>
            </div>
          ) : (<>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ width: 8, height: 8, borderRadius: '50%', background: w.active ? '#16a34a' : '#9ca3af' }} />
              <div style={{ flex: 1, fontSize: 13, fontWeight: 600, wordBreak: 'break-all' }}>{w.url}</div>
              <button onClick={() => test(w.id)} style={smallBtn()}>Test</button>
              <button onClick={() => setEditing({ ...w, events: Array.isArray(w.events) ? w.events : ['all'] })} style={smallBtn()}>Edit</button>
              <button onClick={async () => { await api.put(`/signatures/webhooks/${w.id}`, { active: !w.active }).catch(e => notify(errText(e), 'error')); load(); }} style={smallBtn()}>{w.active ? 'Pause' : 'Enable'}</button>
              <button onClick={async () => { if (!window.confirm('Delete this webhook?')) return; await api.delete(`/signatures/webhooks/${w.id}`).catch(e => notify(errText(e), 'error')); load(); }} style={smallBtn('danger')}>Delete</button>
            </div>
            <div style={{ fontSize: 11, color: '#9ca3af', marginTop: 4 }}>
              {w.description ? `${w.description} · ` : ''}{(Array.isArray(w.events) ? w.events : []).join(', ')}{w.last_status ? ` · last HTTP ${w.last_status}` : ''}{w.failure_count > 0 ? ` · ${w.failure_count} failures` : ''}
            </div>
          </>)}
        </div>
      ))}
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════════════════
   PAGE
   ══════════════════════════════════════════════════════════════════════════ */
export default function DocumentSigning({ setPage, pageParams = {} }) {
  const meta = useEsignMeta();
  const [notify, toastNode] = useToast();
  const [tab, setTab] = useState(pageParams.tab || 'requests');
  const [docs, setDocs] = useState([]);
  const [waiting, setWaiting] = useState([]);
  const [loading, setLoading] = useState(false);
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [docType, setDocType] = useState('');
  const [linkType, setLinkType] = useState('');
  const [scope, setScope] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [creating, setCreating] = useState(null);   // prefill object
  const [openId, setOpenId] = useState(null);
  const [preparing, setPreparing] = useState(null);
  const [signAsMe, setSignAsMe] = useState(null);   // { id, sig }
  const openSignAsMe = async (sid) => {
    let sig = null;
    try { sig = (await api.get('/signatures/my-signature')).data?.data || null; } catch { sig = null; }
    setOpenId(null);
    setSignAsMe({ id: sid, sig });
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [a, w] = await Promise.all([api.get('/signatures', { params: { limit: 1000 } }), api.get('/signatures', { params: { view: 'waiting' } })]);
      setDocs(a.data.data || []); setWaiting(w.data.data || []);
    } catch { setDocs([]); setWaiting([]); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  // Arrivals from other pages: ?new=1&link_type=… or ?open=<id>
  useEffect(() => {
    if (pageParams.new === '1') {
      setCreating({ ...pageParams });
      setTab('requests');
    } else if (pageParams.open) setOpenId(pageParams.open);
    if ((pageParams.new || pageParams.open) && setPage) setPage('DocumentSigning');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageParams.new, pageParams.open]);

  const filtered = docs.filter(d =>
    (!status || d.status === status || (status === 'closed' && ['declined', 'revoked', 'expired'].includes(d.status))) && (!docType || d.doc_type === docType) && (!linkType || d.linked_entity_type === linkType)
    && (!scope || (scope === 'mine' ? d.can_manage : !d.can_manage))
    && (!from || String(d.created_at).slice(0, 10) >= from) && (!to || String(d.created_at).slice(0, 10) <= to)
    && matchesSearch(q, d.title, d.recipient_name, d.recipient_email, d.doc_type, d.raised_by_name, ...(d.signers || []).map(s => `${s.signer_name} ${s.signer_email}`)));
  const count = s => docs.filter(d => d.status === s).length;
  const clear = () => { setQ(''); setStatus(''); setDocType(''); setLinkType(''); setScope(''); setFrom(''); setTo(''); };
  const linkLabel = v => meta.link_types.find(t => t.value === v)?.label || v;

  const TABS = [
    ['waiting', `Waiting for me${waiting.length ? ` (${waiting.length})` : ''}`],
    ['requests', 'Requests'],
    ['templates', 'Templates'],
    ...(meta.is_admin ? [['webhooks', 'Webhooks']] : []),
  ];

  const table = (rows, empty) => (
    <div style={{ background: '#fff', border: `1px solid ${BORDER}`, borderRadius: 12, overflow: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
        <thead><tr style={{ background: '#f9fafb' }}>
          {['Document', 'Recipient / signers', 'Linked to', 'Sent', 'Expires', 'Status'].map(h => <th key={h} style={{ padding: '10px 14px', textAlign: 'left', fontWeight: 600, color: '#374151', whiteSpace: 'nowrap' }}>{h}</th>)}
        </tr></thead>
        <tbody>
          {loading && !rows.length ? <tr><td colSpan={6} style={{ padding: 40, textAlign: 'center', color: '#9ca3af' }}>Loading…</td></tr>
            : rows.length === 0 ? <tr><td colSpan={6} style={{ padding: 40, textAlign: 'center', color: '#9ca3af' }}>{empty}</td></tr>
            : rows.map(d => {
              const counting = (d.signers || []).filter(s => s.role !== 'cc');
              return (
                <tr key={d.id} {...rowOpen(() => setOpenId(d.id))} style={{ borderTop: '1px solid #f3f4f6', cursor: 'pointer' }}>
                  <td style={{ padding: '10px 14px' }}><div style={{ fontWeight: 600, color: '#111827' }}>{d.title}</div><div style={{ fontSize: 11, color: '#9ca3af' }}>{d.doc_type} · by {d.raised_by_name || '—'}</div></td>
                  <td style={{ padding: '10px 14px' }}><div>{d.recipient_name}</div><div style={{ fontSize: 11, color: '#6b7280' }}>{d.recipient_email}{counting.length > 1 ? ` · +${counting.length - 1} more` : ''}</div></td>
                  <td style={{ padding: '10px 14px', fontSize: 12, color: d.linked_entity_type ? '#374151' : '#9ca3af' }}>{d.linked_entity_type ? linkLabel(d.linked_entity_type) : '—'}</td>
                  <td style={{ padding: '10px 14px', fontSize: 12, color: '#6b7280', whiteSpace: 'nowrap' }}>{fmtDate(d.status === 'pending' ? null : d.sent_date)}</td>
                  <td style={{ padding: '10px 14px', fontSize: 12, color: '#6b7280', whiteSpace: 'nowrap' }}>{fmtDate(d.expiry_date)}</td>
                  <td style={{ padding: '10px 14px' }}>
                    <StatusBadge status={d.status} />
                    {counting.length > 1 && <div style={{ fontSize: 10, color: '#9ca3af', marginTop: 3 }}>{d.signed_count || 0}/{counting.length} signed</div>}
                    {d.waiting_for_me && <div style={{ fontSize: 10, color: PURPLE, marginTop: 3, fontWeight: 700 }}>{d.my_turn ? 'Your signature needed' : 'You sign later'}</div>}
                  </td>
                </tr>
              );
            })}
        </tbody>
      </table>
    </div>
  );

  return (
    <PageShell dock={
      <PageHero icon={FileText} eyebrow="e-Signatures" title="Sign & Send"
        subtitle="Send PDFs for signature · multi-signer, in order or together · one-time code · tamper-evident certificate"
        actions={<>
          <button className="plh-cta plh-cta--ghost" onClick={load} disabled={loading}>{loading ? '…' : '↻ Refresh'}</button>
          <button className="plh-cta plh-cta--ghost" onClick={() => setPage?.('DocumentMaster')}>Document Vault</button>
          <button className="plh-cta" onClick={() => setCreating({})}>+ New request</button>
        </>} />
    }>
      {toastNode}
      <div style={{ display: 'flex', gap: 4, marginBottom: 16, borderBottom: `1px solid ${BORDER}` }}>
        {TABS.map(([k, l]) => (
          <button key={k} onClick={() => setTab(k)} style={{ padding: '8px 14px', border: 'none', background: 'none', cursor: 'pointer', fontSize: 13, fontWeight: 600,
            color: tab === k ? PURPLE : '#6b7280', borderBottom: `2px solid ${tab === k ? PURPLE : 'transparent'}`, marginBottom: -1 }}>{l}</button>
        ))}
      </div>

      {tab === 'waiting' && table(waiting, 'Nothing is waiting for your signature.')}

      {tab === 'requests' && (<>
        <StatBand cols={5}>
          <Stat label="All" value={docs.length} onClick={() => setStatus('')} />
          <Stat label="Drafts" value={count('pending')} onClick={() => setStatus('pending')} />
          <Stat label="Awaiting signature" value={count('sent')} onClick={() => setStatus('sent')} index={1} />
          <Stat label="Signed" value={count('signed')} onClick={() => setStatus('signed')} tone="success" index={2} />
          <Stat label="Declined / revoked / expired" value={count('declined') + count('revoked') + count('expired')} onClick={() => setStatus('closed')} tone="danger" index={3} />
        </StatBand>
        <div style={{ height: 14 }} />
        <ListFilters search={q} onSearch={setQ} placeholder="Search title, recipient, signer…" noun="request" shown={filtered.length} total={docs.length} onClear={clear}
          selects={[
            { key: 'status', label: 'Status', value: status, onChange: setStatus, options: [...Object.entries(STATUS_META).map(([v, m]) => ({ value: v, label: m.label })), { value: 'closed', label: 'Declined, revoked or expired' }] },
            { key: 'type', label: 'Document type', value: docType, onChange: setDocType, options: [...new Set(docs.map(d => d.doc_type).filter(Boolean))].sort().map(v => ({ value: v, label: v })) },
            { key: 'link', label: 'Linked to', value: linkType, onChange: setLinkType, allLabel: 'Any record', options: meta.link_types.map(t => ({ value: t.value, label: t.label })) },
            { key: 'scope', label: 'Whose', value: scope, onChange: setScope, allLabel: 'All I can see', options: [{ value: 'mine', label: 'Raised by me' }, { value: 'tome', label: 'Addressed to me' }] },
          ]}>
          <label style={{ fontSize: 12, color: '#6b7280', display: 'flex', gap: 4, alignItems: 'center' }}>From <input type="date" value={from} onChange={e => setFrom(e.target.value)} style={{ ...inputStyle, width: 140 }} /></label>
          <label style={{ fontSize: 12, color: '#6b7280', display: 'flex', gap: 4, alignItems: 'center' }}>To <input type="date" value={to} onChange={e => setTo(e.target.value)} style={{ ...inputStyle, width: 140 }} /></label>
        </ListFilters>
        {table(filtered, docs.length ? 'No requests match these filters.' : 'No signing requests yet — click + New request.')}
      </>)}

      {tab === 'templates' && <TemplatesTab notify={notify} onCreatedRequest={r => { load(); if (r) setOpenId(r.id); }} />}
      {tab === 'webhooks' && meta.is_admin && <WebhooksTab notify={notify} />}

      {creating && <CreateDialog prefill={creating} notify={notify} onClose={() => setCreating(null)}
        onCreated={(r, next) => { setCreating(null); load(); if (next === 'prepare') setPreparing(r); else setOpenId(r.id); }} />}
      {openId && !preparing && <RequestDialog id={openId} notify={notify} onClose={() => setOpenId(null)} onChanged={load} onPrepare={r => setPreparing(r)} onSignAsMe={openSignAsMe} />}
      {signAsMe && <SignAsMe signingId={signAsMe.id} mySignature={signAsMe.sig} notify={notify} onDone={load}
        onNeedSignature={() => { setSignAsMe(null); if (setPage) setPage('MySignature'); else notify('Create your signature on My Signature first', 'error'); }}
        onClose={() => setSignAsMe(null)} />}
      {preparing && <SignatureDesigner signing={preparing} notify={notify}
        onClose={() => { setOpenId(preparing.id); setPreparing(null); load(); }}
        onSent={() => { setOpenId(preparing.id); setPreparing(null); load(); }} />}
    </PageShell>
  );
}
