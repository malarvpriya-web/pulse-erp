/**
 * SignAsMe — sign a document inside Pulse with your SAVED signature
 * (owner 27 Nov 26: "open the file, check it, click insert, send").
 *
 * Opens the PDF with your boxes highlighted. Click a signature / initials box
 * (or "Insert all") to place your saved signature, fill any text boxes, then
 * Finish & Sign — Pulse asks for your login password to confirm it is you.
 * The server always stamps the SAVED signature, never anything sent from here.
 */
import { useCallback, useEffect, useState } from 'react';
import api from '@/services/api/client';
import PdfCanvas from './PdfCanvas';
import { SignaturePreview } from './SignatureInput';
import { PURPLE, BORDER, errText, inputStyle, btn } from './esignShared';

const TEXT_TYPES = ['date', 'name', 'email', 'text', 'company', 'title'];
const today = () => new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' });

export default function SignAsMe({ signingId, mySignature, onClose, onDone, onNeedSignature, notify }) {
  const [ctx, setCtx] = useState(null);
  const [fileData, setFileData] = useState(null);
  const [values, setValues] = useState({});
  const [inserted, setInserted] = useState({});
  const [ask, setAsk] = useState(null);          // 'password' | 'decline'
  const [password, setPassword] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [done, setDone] = useState(null);

  const load = useCallback(async () => {
    try {
      const r = await api.get(`/signatures/${signingId}/my-signing`);
      const c = r.data.data;
      setCtx(c);
      const init = {};
      for (const f of c.fields) {
        if (f.field_type === 'date') init[f.id] = today();
        if (f.field_type === 'name') init[f.id] = c.signer.name || '';
        if (f.field_type === 'email') init[f.id] = c.signer.email || '';
      }
      setValues(init);
      if (c.has_source) {
        const src = await api.get(`/signatures/${signingId}/source`, { responseType: 'arraybuffer' });
        setFileData(src.data);
      }
    } catch (e) { setErr(errText(e, 'Could not open the document')); }
  }, [signingId]);
  useEffect(() => { load(); }, [load]);

  const sigBoxes = (ctx?.fields || []).filter(f => ['signature', 'initials'].includes(f.field_type));
  const remaining = (ctx?.fields || []).filter(f => f.required && f.field_type !== 'checkbox' && (
    ['signature', 'initials'].includes(f.field_type) ? !inserted[f.id] : !String(values[f.id] ?? '').trim())).length;
  const insert = (f) => {
    if (!mySignature) { onNeedSignature?.(); return; }
    setInserted(m => ({ ...m, [f.id]: !m[f.id] }));
  };
  const insertAll = () => {
    if (!mySignature) { onNeedSignature?.(); return; }
    setInserted(Object.fromEntries(sigBoxes.map(f => [f.id, true])));
    // Show where it went — boxes usually sit at the foot of the last page.
    setTimeout(() => document.querySelector('[data-sigbox]')?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 50);
  };
  const viaLink = async () => {
    const tab = window.open('', '_blank');
    try { const r = await api.get(`/signatures/${signingId}/my-link`); if (tab) tab.location.href = r.data.link; else window.open(r.data.link, '_blank', 'noopener'); }
    catch (e) { tab?.close(); setErr(errText(e)); }
  };

  const finish = async () => {
    setBusy(true); setErr(null);
    try {
      const fields = (ctx.fields || []).map(f => ({ id: f.id, inserted: !!inserted[f.id], value: values[f.id] ?? (f.field_type === 'checkbox' ? 'false' : '') }));
      const r = await api.post(`/signatures/${signingId}/sign-as-me`, { password, fields });
      setAsk(null); setPassword('');
      setDone(r.data.all_signed ? 'all' : 'mine');
      onDone?.();
    } catch (e) { setErr(errText(e, 'Could not sign')); }
    finally { setBusy(false); }
  };
  const decline = async () => {
    setBusy(true); setErr(null);
    try { await api.post(`/signatures/${signingId}/decline-as-me`, { reason }); setAsk(null); notify?.('You declined the document — the sender has been told.'); onDone?.(); onClose(); }
    catch (e) { setErr(errText(e)); }
    finally { setBusy(false); }
  };

  const sigFor = (f) => (f.field_type === 'initials' && mySignature?.initials)
    ? { type: mySignature.initials_type, value: mySignature.initials }
    : { type: mySignature?.signature_type, value: mySignature?.signature };

  if (done) {
    return (
      <Overlay>
        <div style={{ background: '#fff', borderRadius: 14, padding: '36px 44px', textAlign: 'center', maxWidth: 440 }}>
          <div style={{ fontSize: 44, color: '#15803d' }}>✓</div>
          <h3 style={{ margin: '6px 0' }}>Signed</h3>
          <p style={{ color: '#6b7280', fontSize: 13 }}>{done === 'all' ? 'Everyone has signed. The signed PDF and certificate are ready, and a copy is filed in the Document Vault.' : 'Your signature is recorded. The document completes when the other signers have signed.'}</p>
          <button onClick={onClose} style={btn('primary')}>Close</button>
        </div>
      </Overlay>
    );
  }

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(17,17,26,.72)', zIndex: 9998, display: 'flex', flexDirection: 'column' }}>
      <div style={{ background: '#fff', borderBottom: `1px solid ${BORDER}`, padding: '10px 18px', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 700, fontSize: 15, color: '#1f2937' }}>{ctx?.title || 'Loading…'}</div>
          {ctx && <div style={{ fontSize: 12, color: '#6b7280' }}>Signing as {ctx.signer.name} · {ctx.signer.email}</div>}
        </div>
        {ctx?.can_sign && (
          <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12, color: remaining ? '#b45309' : '#15803d', fontWeight: 600 }}>{remaining ? `${remaining} box${remaining > 1 ? 'es' : ''} left` : 'Ready to sign'}</span>
            {sigBoxes.length > 0 && <button onClick={insertAll} style={btn()}>Insert my signature{sigBoxes.length > 1 ? ' everywhere' : ''}</button>}
            <button onClick={viaLink} style={btn()} title="Draw a new signature on the signing page instead">Sign via link</button>
            <button onClick={() => { setReason(''); setAsk('decline'); }} style={btn('danger')}>Decline</button>
            <button onClick={() => { if (!mySignature) { onNeedSignature?.(); return; } setErr(null); setAsk('password'); }}
              disabled={remaining > 0 || (ctx.payment_required && ctx.payment_status !== 'paid')} style={btn('primary')}>Finish &amp; Sign</button>
          </div>
        )}
        <button onClick={onClose} style={{ ...btn(), marginLeft: ctx?.can_sign ? 0 : 'auto' }}>Close</button>
      </div>

      {((err && !ask) || (ctx && !ctx.can_sign) || (ctx?.payment_required && ctx.payment_status !== 'paid') || (ctx && !mySignature)) && (
        <div style={{ background: '#fff', padding: '8px 18px', borderBottom: `1px solid ${BORDER}`, fontSize: 13, display: 'grid', gap: 4 }}>
          {err && !ask && <div style={{ color: '#b91c1c' }}>{err}</div>}
          {ctx && !ctx.can_sign && <div style={{ color: '#92400e' }}>{ctx.blocked_reason}</div>}
          {ctx?.payment_required && ctx.payment_status !== 'paid' && <div style={{ color: '#92400e' }}>This document needs a payment before signing — use <b>Sign via link</b>.</div>}
          {ctx && !mySignature && ctx.can_sign && <div style={{ color: '#5b21b6' }}>You have no saved signature yet. <button onClick={onNeedSignature} style={{ border: 'none', background: 'none', color: PURPLE, fontWeight: 700, cursor: 'pointer', padding: 0 }}>Create it now</button> — it takes a few seconds and is reused every time.</div>}
        </div>
      )}

      <div style={{ flex: 1, overflow: 'auto', padding: '16px 0' }}>
        {!ctx ? <div style={{ textAlign: 'center', color: '#ddd6fe', marginTop: 40 }}>{err || 'Loading…'}</div>
          : ctx.has_source ? (
            <PdfCanvas fileData={fileData} width={800}
              renderOverlay={pageNum => (
                <div style={{ position: 'absolute', inset: 0 }}>
                  {ctx.fields.filter(f => f.page === pageNum).map(f => {
                    const style = { position: 'absolute', left: `${f.x_ratio * 100}%`, top: `${f.y_ratio * 100}%`, width: `${f.w_ratio * 100}%`, height: `${f.h_ratio * 100}%` };
                    if (['signature', 'initials'].includes(f.field_type)) {
                      const s = sigFor(f);
                      return (
                        <button key={f.id} type="button" data-sigbox onClick={() => ctx.can_sign && insert(f)} title={inserted[f.id] ? 'Click to remove' : 'Click to insert your saved signature'}
                          style={{ ...style, border: `2px ${inserted[f.id] ? 'solid' : 'dashed'} ${PURPLE}`, background: inserted[f.id] ? 'rgba(255,255,255,.9)' : 'rgba(245,243,255,.92)', borderRadius: 4,
                            cursor: ctx.can_sign ? 'pointer' : 'default', display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', padding: 0 }}>
                          {inserted[f.id] ? <SignaturePreview type={s.type} value={s.value} height={36} />
                            : <span style={{ fontSize: 10, color: PURPLE, fontWeight: 700 }}>{f.field_type === 'initials' ? 'Insert initials' : 'Insert signature'}{f.required ? ' *' : ''}</span>}
                        </button>
                      );
                    }
                    if (f.field_type === 'checkbox') {
                      return <input key={f.id} type="checkbox" disabled={!ctx.can_sign} checked={values[f.id] === 'true'} onChange={e => setValues(v => ({ ...v, [f.id]: e.target.checked ? 'true' : 'false' }))} style={style} />;
                    }
                    return (
                      <input key={f.id} disabled={!ctx.can_sign} value={values[f.id] || ''} placeholder={f.label || f.field_type}
                        onChange={e => setValues(v => ({ ...v, [f.id]: e.target.value }))}
                        style={{ ...style, border: `2px solid ${TEXT_TYPES.includes(f.field_type) && f.required && !values[f.id] ? '#f59e0b' : '#ddd6fe'}`, borderRadius: 4, padding: '0 4px', fontSize: 11, background: '#fff' }} />
                    );
                  })}
                </div>
              )} />
          ) : (
            <div style={{ maxWidth: 560, margin: '0 auto', background: '#fff', borderRadius: 14, padding: 28 }}>
              <p style={{ fontSize: 14, color: '#374151', marginTop: 0 }}>This request has no PDF attached. Signing records your agreement to <b>{ctx.title}</b>{ctx.message ? ` — “${ctx.message}”` : ''}.</p>
              {mySignature && <div style={{ padding: 12, border: `1px dashed ${PURPLE}`, borderRadius: 8, textAlign: 'center' }}><SignaturePreview type={mySignature.signature_type} value={mySignature.signature} /></div>}
            </div>
          )}
      </div>

      {ask === 'password' && (
        <Overlay>
          <div style={{ background: '#fff', borderRadius: 12, padding: 22, width: 420, maxWidth: '95vw' }}>
            <h3 style={{ margin: '0 0 6px', fontSize: 16 }}>Confirm it is you</h3>
            <p style={{ margin: '0 0 12px', fontSize: 13, color: '#6b7280' }}>Enter your Pulse login password to sign <b>{ctx.title}</b> with your saved signature. This is recorded on the certificate.</p>
            <input type="password" autoFocus value={password} onChange={e => setPassword(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && password) finish(); }}
              placeholder="Your login password" autoComplete="current-password" style={inputStyle} />
            {err && <div style={{ color: '#b91c1c', fontSize: 12, marginTop: 8 }}>{err}</div>}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
              <button onClick={() => { setAsk(null); setPassword(''); }} style={btn()}>Cancel</button>
              <button onClick={finish} disabled={busy || !password} style={btn('primary')}>{busy ? 'Signing…' : 'Sign'}</button>
            </div>
          </div>
        </Overlay>
      )}
      {ask === 'decline' && (
        <Overlay>
          <div style={{ background: '#fff', borderRadius: 12, padding: 22, width: 420, maxWidth: '95vw' }}>
            <h3 style={{ margin: '0 0 6px', fontSize: 16 }}>Decline to sign</h3>
            <p style={{ margin: '0 0 12px', fontSize: 13, color: '#6b7280' }}>The sender will be told. This cannot be undone.</p>
            <textarea rows={3} value={reason} onChange={e => setReason(e.target.value)} placeholder="Reason (optional)" style={inputStyle} />
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
              <button onClick={() => setAsk(null)} style={btn()}>Cancel</button>
              <button onClick={decline} disabled={busy} style={btn('danger')}>{busy ? 'Declining…' : 'Decline'}</button>
            </div>
          </div>
        </Overlay>
      )}
    </div>
  );
}

function Overlay({ children }) {
  return <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.5)', zIndex: 10001, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>{children}</div>;
}
