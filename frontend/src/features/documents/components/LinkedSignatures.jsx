/**
 * LinkedSignatures — the e-signature panel shown ON a record (offer, employee
 * joining letters, PO, AMC contract, FAT / SAT, commissioning, ECN, BOM …).
 *
 * Owner 26 Nov 26: documents go out for e-signature from their own page.
 *   · Pulse-built documents (offer letter, joining letters, PO) are sent in
 *     one click: the PDF is generated, a signature box placed, the signer
 *     e-mailed (POST /signatures/from-record).
 *   · Anything else opens Sign & Send with the record already linked and the
 *     recipient filled in; you attach the PDF there.
 * Every request linked to the record is listed with its status; click one to
 * open it in Sign & Send.
 *
 *   <LinkedSignatures entityType="purchase_order" entityId={po.id} recordLabel={po.po_number}
 *     recipientName={po.supplier_name} recipientEmail={po.supplier_email} />
 */
import { useCallback, useEffect, useState } from 'react';
import { PenTool } from 'lucide-react';
import api from '@/services/api/client';
import { StatusBadge, fmtDate, smallBtn, errText, downloadAuthed, BORDER, PURPLE } from './esignShared';

const GENERATED = ['offer', 'joining_letter', 'purchase_order'];
const JOINING_LETTERS = [
  { value: 'appointment', label: 'Appointment letter' },
  { value: 'confidentiality', label: 'Confidentiality letter' },
  { value: 'offer', label: 'Offer letter' },
];

const go = (page, params) => window.dispatchEvent(new CustomEvent('pulse:navigate', { detail: { page, params } }));

export default function LinkedSignatures({
  entityType, entityId, recordLabel, recipientName, recipientEmail, docType,
  title = 'e-Signatures', canSend = true, onChanged, compact = false,
}) {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const [letter, setLetter] = useState('appointment');
  const generated = GENERATED.includes(entityType);
  const types = entityType === 'joining_letter' ? JOINING_LETTERS : null;

  const load = useCallback(async () => {
    if (!entityType || entityId == null || entityId === '') return;
    setLoading(true);
    try {
      const r = await api.get(`/signatures/workflow/${entityType}/${encodeURIComponent(entityId)}`);
      setRows(r.data?.data || []);
    } catch { setRows([]); }
    finally { setLoading(false); }
  }, [entityType, entityId]);
  useEffect(() => { load(); }, [load]);

  const sendGenerated = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await api.post('/signatures/from-record', {
        entity_type: entityType, entity_id: entityId, letter_type: types ? letter : undefined,
      });
      const mailed = (r.data?.sent || []).some(s => s.sent);
      setMsg({ ok: true, text: mailed ? 'Sent for e-signature — the signer has been e-mailed.' : 'Request created and sent. E-mail is not set up, so open it in Sign & Send and copy the signing link to share.' });
      load(); onChanged?.();
    } catch (e) { setMsg({ ok: false, text: errText(e, 'Could not send for e-signature') }); }
    finally { setBusy(false); }
  };

  const openUpload = () => go('DocumentSigning', {
    new: '1', link_type: entityType, link_id: String(entityId),
    ...(recordLabel ? { link_label: recordLabel } : {}),
    ...(recipientName ? { rname: recipientName } : {}),
    ...(recipientEmail ? { remail: recipientEmail } : {}),
    ...(docType ? { doc_type: docType } : {}),
    ...(recordLabel ? { title: recordLabel } : {}),
  });

  const open = rows.filter(r => ['pending', 'sent'].includes(r.status));
  const pickLetter = types && (
    <select value={letter} onChange={e => setLetter(e.target.value)} style={{ padding: '5px 8px', border: `1px solid ${BORDER}`, borderRadius: 6, fontSize: 12 }}>
      {types.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
    </select>
  );

  return (
    <div style={{ border: `1px solid ${BORDER}`, borderRadius: 10, padding: compact ? 10 : 14, background: '#fff' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: rows.length || msg ? 10 : 0 }}>
        <PenTool size={15} color={PURPLE} />
        <strong style={{ fontSize: 13, color: '#111827' }}>{title}</strong>
        <span style={{ fontSize: 12, color: '#6b7280' }}>{loading ? 'Loading…' : rows.length ? `${rows.length} request${rows.length > 1 ? 's' : ''}${open.length ? ` · ${open.length} open` : ''}` : 'None yet'}</span>
        {canSend && (
          <div style={{ marginLeft: 'auto', display: 'flex', gap: 6, alignItems: 'center' }}>
            {generated ? (<>{pickLetter}<button disabled={busy} onClick={sendGenerated} style={smallBtn('primary')}>{busy ? 'Sending…' : 'Send for e-sign'}</button>
              <button onClick={openUpload} style={smallBtn()} title="Upload your own PDF instead of the Pulse-generated one">Upload PDF instead</button></>)
              : <button onClick={openUpload} style={smallBtn('primary')}>Send for e-sign</button>}
          </div>
        )}
      </div>
      {msg && <div style={{ fontSize: 12, padding: '7px 10px', borderRadius: 6, marginBottom: 8, background: msg.ok ? '#dcfce7' : '#fee2e2', color: msg.ok ? '#15803d' : '#b91c1c' }}>{msg.text}</div>}
      {rows.map(r => (
        <div key={r.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 0', borderTop: '1px solid #f3f4f6', flexWrap: 'wrap' }}>
          <button onClick={() => go('DocumentSigning', { open: String(r.id) })} style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: '#111827', fontSize: 13, fontWeight: 600, textAlign: 'left' }}>
            {r.title}
          </button>
          <StatusBadge status={r.status} />
          {r.total_signers > 1 && <span style={{ fontSize: 11, color: '#6b7280' }}>{r.signed_count || 0}/{r.total_signers} signed</span>}
          <span style={{ fontSize: 11, color: '#9ca3af' }}>{fmtDate(r.sent_date || r.created_at)}</span>
          {r.status === 'signed' && (
            <button onClick={() => downloadAuthed(`/signatures/${r.id}/signed-pdf`, `signed-${r.id}.pdf`, m => setMsg({ ok: false, text: m }))}
              style={{ ...smallBtn(), marginLeft: 'auto' }}>Signed PDF</button>
          )}
        </div>
      ))}
    </div>
  );
}
