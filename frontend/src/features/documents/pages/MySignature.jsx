/**
 * MySignature.jsx — every login's own signature + "documents waiting for me"
 * (owner 27 Nov 26: "create a signature once, store it; when someone asks me
 * to sign, open the file, check it, click insert and send").
 *
 * Open to every role (PERSONAL_PAGES) — also from the profile menu and from
 * the "Signature requested" notification. The signature is stored encrypted
 * and only you can see it; signing with it always asks for your password.
 */
import { useCallback, useEffect, useState } from 'react';
import { PenTool } from 'lucide-react';
import api from '@/services/api/client';
import { PageHero, PageShell } from '@/components/pulse-ui';
import SignatureInput, { SignaturePreview } from '../components/SignatureInput';
import SignAsMe from '../components/SignAsMe';
import { PURPLE, BORDER, LIGHT, StatusBadge, fmtDate, fmtDateTime, errText, btn, smallBtn, downloadAuthed } from '../components/esignShared';

function useToast() {
  const [t, setT] = useState(null);
  const notify = useCallback((msg, type = 'success') => { setT({ msg, type }); setTimeout(() => setT(null), 4000); }, []);
  const node = t && <div role="status" style={{ position: 'fixed', top: 20, right: 24, zIndex: 100000, padding: '12px 18px', borderRadius: 10, fontWeight: 600, fontSize: 13, maxWidth: 420, background: t.type === 'success' ? '#dcfce7' : '#fee2e2', color: t.type === 'success' ? '#15803d' : '#b91c1c', boxShadow: '0 4px 16px rgba(0,0,0,.12)' }}>{t.msg}</div>;
  return [notify, node];
}

function SignatureEditor({ current, onSaved, onCancel, notify }) {
  const [sig, setSig] = useState(current ? { type: current.signature_type, value: current.signature } : null);
  const [ini, setIni] = useState(current?.initials ? { type: current.initials_type, value: current.initials } : null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!sig) return notify('Make your signature first', 'error');
    setBusy(true);
    try {
      const r = await api.put('/signatures/my-signature', {
        signature_type: sig.type, signature: sig.value,
        ...(ini ? { initials_type: ini.type, initials: ini.value } : {}),
      });
      notify('Signature saved');
      onSaved(r.data.data);
    } catch (e) { notify(errText(e, 'Could not save'), 'error'); }
    finally { setBusy(false); }
  };
  return (
    <div style={{ display: 'grid', gap: 18 }}>
      <div>
        <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 8 }}>Signature</div>
        <SignatureInput value={sig} onChange={setSig} />
      </div>
      <div>
        <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 8 }}>Initials <span style={{ fontWeight: 400, color: '#9ca3af' }}>(optional — used for “initials” boxes; your signature is used if blank)</span></div>
        <SignatureInput value={ini} onChange={setIni} placeholder="e.g. AK" small />
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <button onClick={save} disabled={busy || !sig} style={btn('primary')}>{busy ? 'Saving…' : 'Save signature'}</button>
        {onCancel && <button onClick={onCancel} style={btn()}>Cancel</button>}
      </div>
    </div>
  );
}

export default function MySignature({ setPage }) {
  const [notify, toastNode] = useToast();
  const [mine, setMine] = useState(undefined);   // undefined = loading, null = none
  const [editing, setEditing] = useState(false);
  const [waiting, setWaiting] = useState([]);
  const [loading, setLoading] = useState(true);
  const [signing, setSigning] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    const [s, w] = await Promise.allSettled([api.get('/signatures/my-signature'), api.get('/signatures/my-waiting')]);
    setMine(s.status === 'fulfilled' ? (s.value.data?.data || null) : null);
    setWaiting(w.status === 'fulfilled' ? (w.value.data?.data || []) : []);
    setLoading(false);
  }, []);
  useEffect(() => { load(); }, [load]);

  const remove = async () => {
    if (!window.confirm('Delete your saved signature? Documents you already signed keep their signature.')) return;
    try { await api.delete('/signatures/my-signature'); setMine(null); notify('Saved signature deleted'); } catch (e) { notify(errText(e), 'error'); }
  };
  const open = waiting.filter(w => w.my_status !== 'signed');
  const recent = waiting.filter(w => w.my_status === 'signed');

  return (
    <PageShell dock={
      <PageHero icon={PenTool} eyebrow="e-Signatures" title="My Signature"
        subtitle="Save your signature once · insert it with one click when someone asks you to sign · confirmed with your password"
        actions={setPage && <button className="plh-cta plh-cta--ghost" onClick={() => setPage('DocumentSigning')}>Sign &amp; Send</button>} />
    }>
      {toastNode}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(320px, 1fr) minmax(360px, 1.4fr)', gap: 18, alignItems: 'start' }}>
        <section style={{ background: '#fff', border: `1px solid ${BORDER}`, borderRadius: 12, padding: 18 }}>
          <h3 style={{ margin: '0 0 4px', fontSize: 15 }}>My saved signature</h3>
          <p style={{ margin: '0 0 14px', fontSize: 12, color: '#6b7280' }}>Stored encrypted. Only you can see it, and it is used only when you click insert and confirm with your password.</p>
          {mine === undefined ? <div style={{ color: '#9ca3af', fontSize: 13 }}>Loading…</div>
            : (editing || !mine) ? (
              <SignatureEditor current={mine} notify={notify} onSaved={d => { setMine(d); setEditing(false); }} onCancel={mine ? () => setEditing(false) : null} />
            ) : (
              <div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 12, alignItems: 'center', padding: 16, background: LIGHT, borderRadius: 10 }}>
                  <div>
                    <div style={{ fontSize: 11, color: '#6b7280', fontWeight: 600, textTransform: 'uppercase' }}>Signature</div>
                    <div style={{ minHeight: 60, display: 'flex', alignItems: 'center' }}><SignaturePreview type={mine.signature_type} value={mine.signature} height={60} /></div>
                  </div>
                  <div>
                    <div style={{ fontSize: 11, color: '#6b7280', fontWeight: 600, textTransform: 'uppercase' }}>Initials</div>
                    <div style={{ minHeight: 60, display: 'flex', alignItems: 'center' }}>{mine.initials ? <SignaturePreview type={mine.initials_type} value={mine.initials} height={44} /> : <span style={{ fontSize: 12, color: '#9ca3af' }}>Uses signature</span>}</div>
                  </div>
                </div>
                <div style={{ fontSize: 11, color: '#9ca3af', margin: '8px 0 12px' }}>Last changed {fmtDateTime(mine.updated_at)}</div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button onClick={() => setEditing(true)} style={btn()}>Change</button>
                  <button onClick={remove} style={btn('danger')}>Delete</button>
                </div>
              </div>
            )}
        </section>

        <section style={{ background: '#fff', border: `1px solid ${BORDER}`, borderRadius: 12, padding: 18 }}>
          <h3 style={{ margin: '0 0 12px', fontSize: 15 }}>Waiting for my signature {open.length ? <span style={{ color: PURPLE }}>({open.length})</span> : null}</h3>
          {loading ? <div style={{ color: '#9ca3af', fontSize: 13 }}>Loading…</div>
            : open.length === 0 ? <div style={{ color: '#9ca3af', fontSize: 13, padding: '12px 0' }}>Nothing is waiting for you.</div>
            : open.map(w => (
              <div key={w.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 0', borderTop: '1px solid #f3f4f6', flexWrap: 'wrap' }}>
                <div style={{ flex: 1, minWidth: 200 }}>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>{w.title}</div>
                  <div style={{ fontSize: 11, color: '#6b7280' }}>From {w.raised_by_name || '—'} · sent {fmtDate(w.sent_date)}{w.expiry_date ? ` · expires ${fmtDate(w.expiry_date)}` : ''}</div>
                </div>
                {w.my_turn
                  ? <button onClick={() => setSigning(w.id)} style={smallBtn('primary')}>Open &amp; sign</button>
                  : <span style={{ fontSize: 12, color: '#6b7280' }} title="An earlier signer has not signed yet">Your turn comes later</span>}
              </div>
            ))}
          {recent.length > 0 && (<>
            <div style={{ fontSize: 12, fontWeight: 700, color: '#6b7280', margin: '16px 0 4px' }}>Signed by me (last 30 days)</div>
            {recent.map(w => (
              <div key={w.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0', borderTop: '1px solid #f3f4f6', fontSize: 13, flexWrap: 'wrap' }}>
                <span style={{ flex: 1 }}>{w.title}</span>
                <StatusBadge status={w.status} />
                {w.status === 'signed' && <button onClick={() => downloadAuthed(`/signatures/${w.id}/signed-pdf`, `signed-${w.id}.pdf`, m => notify(m, 'error'))} style={smallBtn()}>Signed PDF</button>}
              </div>
            ))}
          </>)}
        </section>
      </div>

      {signing && <SignAsMe signingId={signing} mySignature={mine} notify={notify}
        onNeedSignature={() => { setSigning(null); setEditing(true); notify('Create your signature, then open the document again', 'error'); }}
        onClose={() => setSigning(null)} onDone={load} />}
    </PageShell>
  );
}
