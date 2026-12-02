// PATH: frontend/src/features/documents/pages/DocumentMaster.jsx
// e-Signatures › Document Vault (rebuilt 26–27 Nov 26).
//
// Every company document with its revisions, approval and signature state.
//  · Files are kept on the Pulse server when Google Drive is not connected
//    (they used to be discarded, so Download always failed).
//  · Linked record is chosen from a list, not typed as a number.
//  · Every row opens the document: edit its details, submit for approval,
//    approve / reject (with a reason), upload a new revision, send it for
//    e-signature, download, delete.
//  · Signed copies from Sign & Send are filed here automatically.
import { useState, useEffect, useCallback } from 'react';
import { Upload, FileText, FolderOpen } from 'lucide-react';
import api from '@/services/api/client';
import { PageHero, PageShell, StatBand, Stat, rowOpen } from '@/components/pulse-ui';
import ListFilters, { matchesSearch } from '@/features/performance/components/ListFilters';
import {
  PURPLE, BORDER, fmtDate, fmtDateTime, todayIso, errText, downloadAuthed, Dialog, Field, inputStyle, btn,
  RecordPicker, useEsignMeta, StatusBadge,
} from '../components/esignShared';

const MODULE_TYPES = [
  { value: 'engineering', label: 'Engineering' }, { value: 'quality', label: 'Quality' }, { value: 'hr', label: 'HR' },
  { value: 'finance', label: 'Finance' }, { value: 'operations', label: 'Operations' }, { value: 'projects', label: 'Projects' },
  { value: 'procurement', label: 'Procurement' }, { value: 'sales', label: 'Sales & CRM' }, { value: 'servicedesk', label: 'Service' },
  { value: 'production', label: 'Production' }, { value: 'maintenance', label: 'Maintenance' }, { value: 'recruitment', label: 'Recruitment' },
];
const moduleLabel = v => MODULE_TYPES.find(m => m.value === v)?.label || v || '—';
// The Vault links by a numeric id, so the offer (UUID) and the duplicate
// "joining letter" employee type are not offered here.
const vaultLinkTypes = types => types.filter(t => !['offer', 'joining_letter'].includes(t.value));

const APPROVAL_META = {
  draft:            { color: '#4b5563', bg: '#f3f4f6', label: 'Draft' },
  pending_approval: { color: '#5b21b6', bg: '#ede9fe', label: 'Pending approval' },
  approved:         { color: '#15803d', bg: '#dcfce7', label: 'Approved' },
  rejected:         { color: '#b91c1c', bg: '#fee2e2', label: 'Rejected' },
};
const SIGNED_META = { unsigned: 'Not signed', pending: 'Out for signature', signed: 'Signed' };
function ApprovalBadge({ status }) {
  const m = APPROVAL_META[status] || APPROVAL_META.draft;
  return <span style={{ padding: '2px 10px', background: m.bg, color: m.color, borderRadius: 20, fontSize: 11, fontWeight: 600, whiteSpace: 'nowrap' }}>{m.label}</span>;
}
function formatBytes(b) {
  if (!b) return '—';
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / 1048576).toFixed(1)} MB`;
}
function expiryInfo(d) {
  if (!d) return null;
  const [y, m, dd] = String(d).slice(0, 10).split('-').map(Number);
  const days = Math.round((new Date(y, m - 1, dd) - new Date(new Date().toDateString())) / 86400000);
  return { days, overdue: days < 0, soon: days >= 0 && days <= 30 };
}
function useToast() {
  const [t, setT] = useState(null);
  const notify = useCallback((msg, type = 'success') => { setT({ msg, type }); setTimeout(() => setT(null), 4000); }, []);
  const node = t && <div role="status" style={{ position: 'fixed', top: 20, right: 24, zIndex: 100000, padding: '12px 18px', borderRadius: 10, fontWeight: 600, fontSize: 13, maxWidth: 420, background: t.type === 'success' ? '#dcfce7' : '#fee2e2', color: t.type === 'success' ? '#15803d' : '#b91c1c', boxShadow: '0 4px 16px rgba(0,0,0,.12)' }}>{t.msg}</div>;
  return [notify, node];
}

/* ── Upload (new document, or a new revision of one) ────────────────────── */
function UploadDialog({ base, onClose, onUploaded, notify }) {
  const meta = useEsignMeta();
  const [file, setFile] = useState(null);
  const [form, setForm] = useState({
    title: base?.title || '', module_type: base?.module_type || 'engineering', revision_label: '',
    is_confidential: !!base?.is_confidential, access_level: base?.access_level || 'internal', expiry_date: '',
  });
  const [linkType, setLinkType] = useState(base?.linked_entity_type || '');
  const [link, setLink] = useState(base?.linked_entity_id ? { id: String(base.linked_entity_id), label: `#${base.linked_entity_id}` } : null);
  const [busy, setBusy] = useState(false);
  const set = (k, v) => setForm(p => ({ ...p, [k]: v }));
  const submit = async () => {
    if (!file) return notify('Choose a file to upload', 'error');
    if (linkType && !link) return notify('Choose the record to link, or set Linked to = None', 'error');
    setBusy(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      Object.entries(form).forEach(([k, v]) => { if (v !== '' && v != null) fd.append(k, typeof v === 'boolean' ? String(v) : v); });
      if (linkType && link) { fd.append('linked_entity_type', linkType); fd.append('linked_entity_id', link.id); }
      if (base) fd.append('supersedes_id', base.id);
      const r = await api.post('/document-master/upload', fd, { headers: { 'Content-Type': 'multipart/form-data' } });
      notify(r.data.drive_stored ? 'Uploaded to Google Drive' : 'Uploaded — kept on the Pulse server');
      onUploaded();
    } catch (e) { notify(errText(e, 'Upload failed'), 'error'); }
    finally { setBusy(false); }
  };
  return (
    <Dialog title={base ? `New revision — ${base.title || base.file_name}` : 'Upload document'} width={600} onClose={onClose}
      footer={<><button onClick={onClose} style={btn()}>Cancel</button><button disabled={busy || !file} onClick={submit} style={btn('primary')}>{busy ? 'Uploading…' : 'Upload'}</button></>}>
      <label style={{ display: 'block', border: `2px dashed ${file ? PURPLE : BORDER}`, borderRadius: 10, padding: 18, textAlign: 'center', cursor: 'pointer', marginBottom: 14, background: file ? '#f5f3ff' : '#fafafa' }}>
        <input type="file" hidden onChange={e => setFile(e.target.files?.[0] || null)} />
        <Upload size={22} color={file ? PURPLE : '#9ca3af'} />
        <div style={{ fontSize: 13, marginTop: 6, color: file ? PURPLE : '#6b7280', fontWeight: file ? 600 : 400 }}>{file ? `${file.name} · ${formatBytes(file.size)}` : 'Click to choose a file (max 50 MB)'}</div>
      </label>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        <Field label="Title" span><input value={form.title} onChange={e => set('title', e.target.value)} placeholder="Defaults to the file name" style={inputStyle} /></Field>
        <Field label="Module"><select value={form.module_type} onChange={e => set('module_type', e.target.value)} style={inputStyle}>{MODULE_TYPES.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}</select></Field>
        <Field label="Revision label"><input value={form.revision_label} onChange={e => set('revision_label', e.target.value)} placeholder="Auto (Rev A, Rev B…) if blank" style={inputStyle} /></Field>
        <Field label="Linked to"><select value={linkType} onChange={e => { setLinkType(e.target.value); setLink(null); }} style={inputStyle}>
          <option value="">None</option>{vaultLinkTypes(meta.link_types).map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
        </select></Field>
        <Field label="Record"><RecordPicker type={linkType} value={link} onChange={setLink} /></Field>
        <Field label="Access"><select value={form.access_level} onChange={e => set('access_level', e.target.value)} style={inputStyle}>
          <option value="internal">Internal</option><option value="restricted">Restricted</option><option value="confidential">Confidential</option><option value="public">Public</option>
        </select></Field>
        <Field label="Expiry date (certificates, licences, contracts)"><input type="date" value={form.expiry_date} onChange={e => set('expiry_date', e.target.value)} style={inputStyle} /></Field>
        <Field label=" " span><label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13 }}><input type="checkbox" checked={form.is_confidential} onChange={e => set('is_confidential', e.target.checked)} /> Confidential — only the uploader and document managers can see it</label></Field>
      </div>
    </Dialog>
  );
}

/* ── Send a Vault PDF for signature ─────────────────────────────────────── */
function SendForSignDialog({ doc, onClose, onDone, notify }) {
  const meta = useEsignMeta();
  const [f, setF] = useState({ title: doc.title || doc.original_file_name || doc.file_name, doc_type: 'Other', recipient_name: '', recipient_email: '', expiry_date: '', message: '' });
  const [busy, setBusy] = useState(false);
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));
  const go = async () => {
    setBusy(true);
    try { const r = await api.post(`/document-master/${doc.id}/send-for-signature`, f); notify('Signing request created — place the fields and send'); onDone(r.data.data); }
    catch (e) { notify(errText(e), 'error'); }
    finally { setBusy(false); }
  };
  return (
    <Dialog title="Send for e-signature" subtitle={doc.original_file_name || doc.file_name} onClose={onClose}
      footer={<><button onClick={onClose} style={btn()}>Cancel</button><button disabled={busy} onClick={go} style={btn('primary')}>{busy ? 'Creating…' : 'Create request'}</button></>}>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        <Field label="Title" span><input value={f.title} onChange={e => set('title', e.target.value)} style={inputStyle} /></Field>
        <Field label="Recipient name *"><input value={f.recipient_name} onChange={e => set('recipient_name', e.target.value)} style={inputStyle} /></Field>
        <Field label="Recipient e-mail *"><input type="email" value={f.recipient_email} onChange={e => set('recipient_email', e.target.value)} style={inputStyle} /></Field>
        <Field label="Document type"><select value={f.doc_type} onChange={e => set('doc_type', e.target.value)} style={inputStyle}>{meta.doc_types.map(t => <option key={t}>{t}</option>)}</select></Field>
        <Field label="Expiry date"><input type="date" min={todayIso()} value={f.expiry_date} onChange={e => set('expiry_date', e.target.value)} style={inputStyle} /></Field>
        <Field label="Message" span><textarea rows={2} value={f.message} onChange={e => set('message', e.target.value)} style={{ ...inputStyle, resize: 'vertical' }} /></Field>
      </div>
      <div style={{ fontSize: 11, color: '#9ca3af', marginTop: 8 }}>More signers, fields and settings can be added on the request in Sign &amp; Send. The signed copy is filed back here.</div>
    </Dialog>
  );
}

/* ── One document ───────────────────────────────────────────────────────── */
function DocDialog({ doc, onClose, onChanged, onRevision, onSendSign, setPage, notify }) {
  const meta = useEsignMeta();
  const [f, setF] = useState({
    title: doc.title || '', module_type: doc.module_type, revision_label: doc.revision_label || '', access_level: doc.access_level || 'internal',
    is_confidential: !!doc.is_confidential, expiry_date: doc.expiry_date ? String(doc.expiry_date).slice(0, 10) : '',
  });
  const [linkType, setLinkType] = useState(doc.linked_entity_type || '');
  const [link, setLink] = useState(doc.linked_entity_id ? { id: String(doc.linked_entity_id), label: `#${doc.linked_entity_id}` } : null);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));
  useEffect(() => {
    if (!doc.linked_entity_type || !doc.linked_entity_id) return;
    api.get('/signatures/link-targets', { params: { type: doc.linked_entity_type, id: doc.linked_entity_id } })
      .then(r => { const hit = r.data?.data?.[0]; if (hit) setLink(hit); }).catch(() => {});
  }, [doc.linked_entity_type, doc.linked_entity_id]);
  const act = async (fn, ok) => {
    setBusy(true);
    try { await fn(); notify(ok); onChanged(); return true; } catch (e) { notify(errText(e), 'error'); return false; } finally { setBusy(false); }
  };
  const save = () => {
    if (linkType && !link) return notify('Choose the record to link, or set Linked to = None', 'error');
    return act(() => api.put(`/document-master/${doc.id}`, { ...f, linked_entity_type: linkType || null, linked_entity_id: linkType ? link?.id : null }), 'Saved');
  };
  const locked = doc.signed_status === 'signed';
  return (
    <Dialog width={720} onClose={onClose}
      title={<span style={{ display: 'inline-flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>{doc.title || doc.original_file_name || doc.file_name} <ApprovalBadge status={doc.approval_status} /></span>}
      subtitle={`${doc.original_file_name || doc.file_name} · ${formatBytes(doc.file_size_bytes)} · ${doc.revision_label || `Rev ${doc.revision}`} · uploaded ${fmtDateTime(doc.uploaded_at)} by ${doc.uploaded_by_name || '—'}`}
      footer={<>
        <button onClick={() => downloadAuthed(`/document-master/${doc.id}/download`, doc.original_file_name || doc.file_name, m => notify(m, 'error'))} disabled={!doc.has_file} style={btn()}>Download</button>
        <button onClick={() => onRevision(doc)} style={btn()}>New revision</button>
        {['draft', 'rejected'].includes(doc.approval_status) && <button disabled={busy} onClick={() => act(() => api.post(`/document-master/${doc.id}/submit`), 'Submitted for approval')} style={btn()}>Submit for approval</button>}
        {['draft', 'pending_approval'].includes(doc.approval_status) && <button disabled={busy} onClick={() => act(() => api.post(`/document-master/${doc.id}/approve`), 'Approved')} style={btn()}>Approve</button>}
        {doc.approval_status !== 'rejected' && <button disabled={busy} onClick={() => setRejecting(true)} style={btn('danger')}>Reject</button>}
        {doc.signing_id ? <button onClick={() => setPage?.('DocumentSigning', { open: String(doc.signing_id) })} style={btn()}>Open signature request</button>
          : /pdf/i.test(doc.mime_type || doc.original_file_name || '') && doc.has_file && <button onClick={() => onSendSign(doc)} style={btn('primary')}>Send for e-sign</button>}
        {!locked && doc.approval_status !== 'approved' && <button disabled={busy} onClick={() => window.confirm('Delete this document?') && act(() => api.delete(`/document-master/${doc.id}`), 'Deleted').then(ok => ok && onClose())} style={btn('danger')}>Delete</button>}
      </>}>
      {doc.reject_reason && <div style={{ fontSize: 12, color: '#b91c1c', background: '#fee2e2', padding: '8px 12px', borderRadius: 6, marginBottom: 12 }}>Rejected: {doc.reject_reason}</div>}
      {!doc.has_file && <div style={{ fontSize: 12, color: '#92400e', background: '#fef3c7', padding: '8px 12px', borderRadius: 6, marginBottom: 12 }}>The file was not kept when this was uploaded (Google Drive was not connected). Upload it again as a new revision.</div>}
      {rejecting && (
        <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
          <input autoFocus value={reason} onChange={e => setReason(e.target.value)} placeholder="Reason for rejecting (required)" style={inputStyle} />
          <button disabled={busy || !reason.trim()} onClick={() => act(() => api.post(`/document-master/${doc.id}/reject`, { reason }), 'Rejected').then(ok => ok && setRejecting(false))} style={btn('danger')}>Reject</button>
          <button onClick={() => setRejecting(false)} style={btn()}>Cancel</button>
        </div>
      )}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        <Field label="Title" span><input value={f.title} onChange={e => set('title', e.target.value)} placeholder={doc.original_file_name} style={inputStyle} /></Field>
        <Field label="Module"><select value={f.module_type} onChange={e => set('module_type', e.target.value)} style={inputStyle}>
          {[...MODULE_TYPES, ...(MODULE_TYPES.some(m => m.value === f.module_type) ? [] : [{ value: f.module_type, label: f.module_type }])].map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
        </select></Field>
        <Field label="Revision label"><input value={f.revision_label} onChange={e => set('revision_label', e.target.value)} style={inputStyle} /></Field>
        <Field label="Linked to"><select value={linkType} onChange={e => { setLinkType(e.target.value); setLink(null); }} style={inputStyle}>
          <option value="">None</option>{vaultLinkTypes(meta.link_types).map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
          {linkType && !vaultLinkTypes(meta.link_types).some(t => t.value === linkType) && <option value={linkType}>{linkType}</option>}
        </select></Field>
        <Field label="Record"><RecordPicker type={linkType} value={link} onChange={setLink} /></Field>
        <Field label="Access"><select value={f.access_level} onChange={e => set('access_level', e.target.value)} style={inputStyle}>
          <option value="internal">Internal</option><option value="restricted">Restricted</option><option value="confidential">Confidential</option><option value="public">Public</option>
        </select></Field>
        <Field label="Expiry date"><input type="date" value={f.expiry_date} onChange={e => set('expiry_date', e.target.value)} style={inputStyle} /></Field>
        <Field label=" " span><label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13 }}><input type="checkbox" checked={f.is_confidential} onChange={e => set('is_confidential', e.target.checked)} /> Confidential</label></Field>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(200px,1fr))', gap: 10, fontSize: 12, color: '#374151', marginTop: 14, padding: 12, background: '#f9fafb', borderRadius: 8 }}>
        <div><span style={{ color: '#9ca3af' }}>Signature: </span>{SIGNED_META[doc.signed_status] || doc.signed_status || '—'}{doc.signing_status ? <> · <StatusBadge status={doc.signing_status} /></> : null}</div>
        <div><span style={{ color: '#9ca3af' }}>Stored: </span>{doc.drive_file_id ? 'Google Drive' : doc.local_file_path ? 'Pulse server' : 'Not kept'}</div>
        {doc.approved_at && <div><span style={{ color: '#9ca3af' }}>Approved: </span>{doc.approved_by_name || '—'} · {fmtDateTime(doc.approved_at)}</div>}
        {doc.checksum_sha256 && <div title={doc.checksum_sha256}><span style={{ color: '#9ca3af' }}>SHA-256: </span><code style={{ fontSize: 10 }}>{doc.checksum_sha256.slice(0, 20)}…</code></div>}
      </div>
      <div style={{ textAlign: 'right', marginTop: 12 }}><button disabled={busy} onClick={save} style={btn('primary')}>Save changes</button></div>
    </Dialog>
  );
}

/* ══════════════════════════════════════════════════════════════════════════ */
export default function DocumentMaster({ setPage }) {
  const meta = useEsignMeta();
  const [notify, toastNode] = useToast();
  const [docs, setDocs] = useState([]);
  const [loading, setLoading] = useState(false);
  const [driveStatus, setDriveStatus] = useState(null);
  const [q, setQ] = useState('');
  const [mod, setMod] = useState('');
  const [entity, setEntity] = useState('');
  const [approval, setApproval] = useState('');
  const [signed, setSigned] = useState('');
  const [expiry, setExpiry] = useState('');
  const [openDoc, setOpenDoc] = useState(null);
  const [uploading, setUploading] = useState(null);   // null | {} | base doc
  const [sending, setSending] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    const [d, s] = await Promise.allSettled([api.get('/document-master', { params: { limit: 1000 } }), api.get('/document-master/drive-status')]);
    if (d.status === 'fulfilled') setDocs(d.value.data?.data || []);
    if (s.status === 'fulfilled') setDriveStatus(s.value.data);
    setLoading(false);
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (openDoc) setOpenDoc(docs.find(x => x.id === openDoc.id) || null); /* refresh open row */ // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docs]);

  const shown = docs.filter(d => (!mod || d.module_type === mod) && (!entity || d.linked_entity_type === entity)
    && (!approval || d.approval_status === approval) && (!signed || d.signed_status === signed)
    && (!expiry || (() => { const e = expiryInfo(d.expiry_date); return expiry === 'overdue' ? e?.overdue : expiry === 'soon' ? e?.soon : !!e; })())
    && matchesSearch(q, d.title, d.file_name, d.original_file_name, d.uploaded_by_name, d.revision_label));
  const clear = () => { setQ(''); setMod(''); setEntity(''); setApproval(''); setSigned(''); setExpiry(''); };
  const linkLabel = v => meta.link_types.find(t => t.value === v)?.label || v;

  return (
    <PageShell dock={
      <PageHero icon={FileText} eyebrow="e-Signatures" title="Document Vault"
        subtitle="Company documents · revisions · approval · signed copies filed automatically"
        actions={<>
          <button className="plh-cta plh-cta--ghost" onClick={load} disabled={loading}>{loading ? '…' : '↻ Refresh'}</button>
          <button className="plh-cta plh-cta--ghost" onClick={() => setPage?.('DocumentSigning')}>Sign &amp; Send</button>
          <button className="plh-cta" onClick={() => setUploading({})}><Upload size={14} /> Upload</button>
        </>} />
    }>
      {toastNode}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 16px', background: driveStatus?.ok ? '#dcfce7' : '#f5f3ff', border: `1px solid ${driveStatus?.ok ? '#bbf7d0' : '#ddd6fe'}`, borderRadius: 10, marginBottom: 16, fontSize: 13, color: driveStatus?.ok ? '#15803d' : '#5b21b6' }}>
        <FolderOpen size={16} />
        {driveStatus === null ? 'Checking storage…' : driveStatus?.ok ? 'Google Drive connected — files are stored in Drive.' : 'Google Drive is not connected — files are kept safely on the Pulse server.'}
      </div>
      <StatBand cols={5}>
        <Stat label="Documents" value={docs.length} onClick={() => { setApproval(''); setSigned(''); }} />
        <Stat label="Pending approval" value={docs.filter(d => d.approval_status === 'pending_approval').length} onClick={() => setApproval('pending_approval')} index={1} />
        <Stat label="Approved" value={docs.filter(d => d.approval_status === 'approved').length} tone="success" onClick={() => setApproval('approved')} index={2} />
        <Stat label="Signed" value={docs.filter(d => d.signed_status === 'signed').length} tone="success" onClick={() => setSigned('signed')} index={3} />
        <Stat label="Expired / expiring" value={docs.filter(d => { const e = expiryInfo(d.expiry_date); return e && (e.overdue || e.soon); }).length} tone="danger" onClick={() => setExpiry('soon')} index={4} />
      </StatBand>
      <div style={{ height: 14 }} />
      <ListFilters search={q} onSearch={setQ} placeholder="Search title, file, uploader…" noun="document" shown={shown.length} total={docs.length} onClear={clear}
        selects={[
          { key: 'mod', label: 'Module', value: mod, onChange: setMod, options: MODULE_TYPES },
          { key: 'ent', label: 'Linked to', value: entity, onChange: setEntity, allLabel: 'Any record', options: meta.link_types.map(t => ({ value: t.value, label: t.label })) },
          { key: 'app', label: 'Approval', value: approval, onChange: setApproval, options: Object.entries(APPROVAL_META).map(([v, m]) => ({ value: v, label: m.label })) },
          { key: 'sig', label: 'Signature', value: signed, onChange: setSigned, options: Object.entries(SIGNED_META).map(([v, l]) => ({ value: v, label: l })) },
          { key: 'exp', label: 'Expiry', value: expiry, onChange: setExpiry, allLabel: 'Any expiry', options: [{ value: 'has', label: 'Has an expiry date' }, { value: 'soon', label: 'Expiring in 30 days' }, { value: 'overdue', label: 'Expired' }] },
        ]} />
      <div style={{ background: '#fff', border: `1px solid ${BORDER}`, borderRadius: 12, overflow: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
          <thead><tr style={{ background: '#f9fafb' }}>
            {['Document', 'Module / record', 'Rev', 'Size', 'Approval', 'Signature', 'Expiry', 'Uploaded'].map(h => <th key={h} style={{ padding: '10px 14px', textAlign: 'left', fontWeight: 600, color: '#374151', whiteSpace: 'nowrap' }}>{h}</th>)}
          </tr></thead>
          <tbody>
            {loading && !docs.length ? <tr><td colSpan={8} style={{ padding: 40, textAlign: 'center', color: '#9ca3af' }}>Loading…</td></tr>
              : shown.length === 0 ? <tr><td colSpan={8} style={{ padding: 40, textAlign: 'center', color: '#9ca3af' }}>{docs.length ? 'No documents match these filters.' : 'No documents yet — click Upload.'}</td></tr>
              : shown.map(d => {
                const e = expiryInfo(d.expiry_date);
                return (
                  <tr key={d.id} {...rowOpen(() => setOpenDoc(d))} style={{ borderTop: '1px solid #f3f4f6', cursor: 'pointer' }}>
                    <td style={{ padding: '10px 14px' }}><div style={{ fontWeight: 600, color: '#111827' }}>{d.title || d.original_file_name || d.file_name}</div><div style={{ fontSize: 11, color: '#9ca3af' }}>{d.original_file_name || d.file_name}{d.is_confidential ? ' · confidential' : ''}</div></td>
                    <td style={{ padding: '10px 14px', color: '#6b7280' }}><div>{moduleLabel(d.module_type)}</div>{d.linked_entity_type && <div style={{ fontSize: 11, color: '#9ca3af' }}>{linkLabel(d.linked_entity_type)} #{d.linked_entity_id}</div>}</td>
                    <td style={{ padding: '10px 14px' }}><span style={{ background: '#f5f3ff', color: PURPLE, padding: '2px 8px', borderRadius: 6, fontSize: 11, fontWeight: 600 }}>{d.revision_label || `Rev ${d.revision}`}</span></td>
                    <td style={{ padding: '10px 14px', color: '#9ca3af', fontSize: 12 }}>{formatBytes(d.file_size_bytes)}</td>
                    <td style={{ padding: '10px 14px' }}><ApprovalBadge status={d.approval_status} /></td>
                    <td style={{ padding: '10px 14px', fontSize: 12 }}>{d.signing_status ? <StatusBadge status={d.signing_status} /> : <span style={{ color: '#9ca3af' }}>{SIGNED_META[d.signed_status] || '—'}</span>}</td>
                    <td style={{ padding: '10px 14px', fontSize: 12, whiteSpace: 'nowrap', color: e?.overdue ? '#b91c1c' : e?.soon ? '#5b21b6' : '#6b7280' }}>{d.expiry_date ? `${fmtDate(d.expiry_date)}${e?.overdue ? ' (expired)' : e?.soon ? ` (${e.days}d)` : ''}` : '—'}</td>
                    <td style={{ padding: '10px 14px', color: '#9ca3af', fontSize: 11 }}>{fmtDate(d.uploaded_at)}<div>{d.uploaded_by_name}</div></td>
                  </tr>
                );
              })}
          </tbody>
        </table>
      </div>
      {openDoc && <DocDialog doc={openDoc} notify={notify} setPage={setPage} onClose={() => setOpenDoc(null)} onChanged={load}
        onRevision={d => { setOpenDoc(null); setUploading(d); }} onSendSign={d => { setOpenDoc(null); setSending(d); }} />}
      {uploading && <UploadDialog base={uploading.id ? uploading : null} notify={notify} onClose={() => setUploading(null)} onUploaded={() => { setUploading(null); load(); }} />}
      {sending && <SendForSignDialog doc={sending} notify={notify} onClose={() => setSending(null)} onDone={r => { setSending(null); load(); setPage?.('DocumentSigning', { open: String(r.id) }); }} />}
    </PageShell>
  );
}
