import { useCallback, useEffect, useState } from 'react';
import { FileText, Eye, Send, ExternalLink, RefreshCw, PenTool } from 'lucide-react';
import api from '@/services/api/client';
import { fmtDate } from '@/utils/dateFormatter';
import { openEmployeeFile } from '@/features/employees/shared/employeeFiles';

/**
 * Joining letters for one hire (owner 18 Nov 26).
 *
 * HR sends each letter (offer, appointment, confidentiality) one of two ways
 * (owner 26 Nov 26 — "change from email to e-sign"):
 *   · Send for e-sign (default) — the employee signs online; the SIGNED copy is
 *     filed on the employee record automatically (esignCore.onSigningCompleted);
 *   · Issue (file only) — the unsigned PDF is filed on the record, as before.
 * Slots are the same as Add / Edit Employee → Upload Documents. Backend:
 * /onboarding/letters (HR only — the letters show the salary) and
 * /signatures/from-record (entity_type joining_letter).
 */
export default function JoiningLetters({ employeeId, onToast }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(null);
  const [signs, setSigns] = useState({}); // letter type → newest signing request
  const toast = onToast || (() => {});

  const load = useCallback(async () => {
    setError('');
    try {
      const res = await api.get(`/onboarding/letters/${employeeId}`);
      // Anything without a letters list is treated as a failed load, so an
      // odd response cannot take down the page this card sits on.
      if (!Array.isArray(res?.data?.letters)) throw new Error('bad response');
      setData(res.data);
      const sr = await api.get('/signatures', { params: { linked_entity_type: 'joining_letter', linked_entity_id: employeeId } }).catch(() => null);
      const by = {};
      for (const r of sr?.data?.data || []) if (r.letter_type && !by[r.letter_type]) by[r.letter_type] = r;
      setSigns(by);
    } catch (e) {
      setData(null);
      setError(e?.response?.status === 403
        ? 'HR issues the joining letters. You can see the checklist below.'
        : (e?.response?.data?.message || 'The joining letters could not be loaded.'));
    }
  }, [employeeId]);
  useEffect(() => { load(); }, [load]);

  const preview = async (l) => {
    setBusy(`p${l.type}`);
    try {
      const res = await api.get(`/onboarding/letters/${employeeId}/${l.type}/preview`, { responseType: 'blob' });
      const url = URL.createObjectURL(res.data);
      window.open(url, '_blank', 'noopener,noreferrer');
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (e) {
      toast(await blobMessage(e) || 'Could not build the letter', 'error');
    } finally { setBusy(null); }
  };

  const issue = async (l) => {
    if (l.file_url && !window.confirm(
      `${l.label} is already on ${data?.name}'s record${l.source === 'uploaded' ? ' (uploaded — possibly the signed copy)' : ''}. ` +
      'Issuing again replaces it on the record (earlier issued copies are kept in the history). Continue?')) return;
    setBusy(`i${l.type}`);
    try {
      await api.post(`/onboarding/letters/${employeeId}/${l.type}`);
      toast(`${l.label} issued and saved to ${data?.name}'s documents`);
      load();
    } catch (e) {
      toast(e?.response?.data?.message || 'Could not issue the letter', 'error');
    } finally { setBusy(null); }
  };

  const esign = async (l) => {
    setBusy(`e${l.type}`);
    try {
      const r = await api.post('/signatures/from-record', { entity_type: 'joining_letter', entity_id: employeeId, letter_type: l.type });
      const mailed = (r.data?.sent || []).some(x => x.sent);
      toast(mailed ? `${l.label} sent to ${data?.name} for e-signature` : `${l.label} sent for e-signature — e-mail is not set up, copy the signing link from Sign & Send`);
      load();
    } catch (e) {
      toast(e?.response?.data?.error || e?.response?.data?.message || 'Could not send for e-signature', 'error');
    } finally { setBusy(null); }
  };
  const openSign = (r) => window.dispatchEvent(new CustomEvent('pulse:navigate', { detail: { page: 'DocumentSigning', params: { open: String(r.id) } } }));
  const SIGN_LABEL = { pending: 'E-sign draft', sent: 'Awaiting signature', signed: 'Signed', declined: 'Declined to sign', revoked: 'E-sign revoked', expired: 'E-sign expired' };

  const view = async (l) => {
    const msg = await openEmployeeFile(l.file_url);
    if (msg) toast(msg, 'error');
  };

  return (
    <section data-testid="joining-letters" style={{ border: '1px solid #eef0f4', borderRadius: 10, padding: 14, marginBottom: 16, background: '#fcfcfe' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 4 }}>
        <strong style={{ fontSize: 14, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <FileText size={15} color="var(--color-primary, #6B3FDB)" /> Joining letters
        </strong>
        <button type="button" className="pulse-btn-secondary" onClick={load} style={{ fontSize: 12 }}><RefreshCw size={12} /> Refresh</button>
      </div>
      <p style={{ fontSize: 12, color: '#6b7280', margin: '0 0 10px' }}>
        Send each letter for e-signature — the signed copy is saved to the employee&apos;s documents automatically.
        Or issue it without signature (file only). Both land in Edit Employee → Upload Documents.
      </p>
      {error ? <p style={{ fontSize: 13, color: '#6b7280', margin: 0 }}>{error}</p>
        : !data ? <p style={{ fontSize: 13, color: '#9ca3af', margin: 0 }}>Loading…</p>
        : data.letters.map(l => (
          <div key={l.type} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0', borderTop: '1px solid #f3f4f6', flexWrap: 'wrap' }}>
            <div style={{ flex: '1 1 220px', minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: '#111827' }}>{l.label}</div>
              <div style={{ fontSize: 12, color: l.file_url ? 'var(--color-success, #16a34a)' : '#9ca3af' }}>
                {l.source === 'issued' ? `Issued ${fmtDate(l.last_issued_at)}${l.last_issued_by ? ` by ${l.last_issued_by}` : ''}${l.times_issued > 1 ? ` · issued ${l.times_issued} times` : ''}`
                  : l.source === 'uploaded' ? 'On file (uploaded on the employee record)'
                  : l.blocked_reason || 'Not issued yet'}
              </div>
              {signs[l.type] && (
                <button type="button" onClick={() => openSign(signs[l.type])} title="Open the signing request"
                  style={{ marginTop: 2, padding: 0, border: 'none', background: 'none', cursor: 'pointer', fontSize: 11, fontWeight: 700, display: 'inline-flex', gap: 4, alignItems: 'center',
                    color: signs[l.type].status === 'signed' ? '#15803d' : ['declined', 'revoked', 'expired'].includes(signs[l.type].status) ? '#b91c1c' : '#5b21b6' }}>
                  <PenTool size={11} /> {SIGN_LABEL[signs[l.type].status] || signs[l.type].status} · {fmtDate(signs[l.type].sent_date || signs[l.type].created_at)}
                </button>
              )}
            </div>
            {l.file_url && (
              <button type="button" className="pulse-btn-secondary" style={{ fontSize: 12 }} onClick={() => view(l)}>
                <ExternalLink size={12} /> View on file
              </button>
            )}
            <button type="button" className="pulse-btn-secondary" style={{ fontSize: 12 }} disabled={!l.can_issue || busy === `p${l.type}`} onClick={() => preview(l)}>
              <Eye size={12} /> Preview
            </button>
            <button type="button" className="pulse-btn-secondary" style={{ fontSize: 12 }} disabled={!l.can_issue || busy === `i${l.type}`}
                    title={l.blocked_reason || 'File the unsigned letter on the record'} onClick={() => issue(l)}>
              <Send size={12} /> {busy === `i${l.type}` ? 'Issuing…' : l.file_url ? 'Issue again (file only)' : 'Issue (file only)'}
            </button>
            <button type="button" className="pulse-btn-primary" style={{ fontSize: 12 }}
                    disabled={!l.can_issue || busy === `e${l.type}` || ['pending', 'sent'].includes(signs[l.type]?.status)}
                    title={['pending', 'sent'].includes(signs[l.type]?.status) ? 'Already out for signature' : (l.blocked_reason || 'The employee signs online; the signed copy is filed automatically')}
                    onClick={() => esign(l)}>
              <PenTool size={12} /> {busy === `e${l.type}` ? 'Sending…' : 'Send for e-sign'}
            </button>
          </div>
        ))}
    </section>
  );
}

// An error on a blob request arrives as a Blob; read the JSON message out of it.
async function blobMessage(e) {
  try {
    const d = e?.response?.data;
    if (d instanceof Blob) return JSON.parse(await d.text())?.message;
    return d?.message;
  } catch { return null; }
}
