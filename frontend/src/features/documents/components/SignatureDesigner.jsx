/**
 * SignatureDesigner.jsx — place signature / text fields on the PDF.
 *
 * Two modes (rebuild 26 Nov 26):
 *   · signing  — a request's own signers (real ids); Save, or Save & Send.
 *   · template — "Signer 1…N" slots; the layout is stored on the template and
 *                copied onto every request made from it (it used to be lost:
 *                templates always saved an empty layout).
 * Click the page to drop a field; drag to move; corner to resize; the panel
 * on the right edits the selected field (label, required, who fills it).
 */
import { useState, useEffect, useCallback, useRef } from 'react';
import api from '@/services/api/client';
import PdfCanvas from './PdfCanvas';
import { PURPLE, BORDER, errText } from './esignShared';

const FIELD_TYPES = [
  { k: 'signature', l: 'Signature', w: 0.26, h: 0.05 },
  { k: 'initials',  l: 'Initials',  w: 0.10, h: 0.04 },
  { k: 'date',      l: 'Date',      w: 0.16, h: 0.03 },
  { k: 'name',      l: 'Name',      w: 0.22, h: 0.03 },
  { k: 'email',     l: 'Email',     w: 0.24, h: 0.03 },
  { k: 'text',      l: 'Text',      w: 0.22, h: 0.03 },
  { k: 'company',   l: 'Company',   w: 0.22, h: 0.03 },
  { k: 'title',     l: 'Job Title', w: 0.22, h: 0.03 },
  { k: 'checkbox',  l: 'Checkbox',  w: 0.03, h: 0.02 },
];
const SIGNER_COLORS = ['#6B3FDB', '#0891b2', '#16a34a', '#db2777', '#b45309', '#4b5563'];

export default function SignatureDesigner({ signing, template, onClose, onSent, onSaved, notify }) {
  const isTemplate = !!template;
  const [fileData, setFileData] = useState(null);
  const [signers, setSigners] = useState([]);     // { key, label, id?, order }
  const [fields, setFields] = useState([]);
  const [activeSigner, setActiveSigner] = useState(null);
  const [activeType, setActiveType] = useState('signature');
  const [selected, setSelected] = useState(null);
  const [busy, setBusy] = useState(false);
  const [loadErr, setLoadErr] = useState(null);
  const dragRef = useRef(null);

  const load = useCallback(async () => {
    setLoadErr(null);
    try {
      if (isTemplate) {
        const src = await api.get(`/signatures/templates/${template.id}/source`, { responseType: 'arraybuffer' });
        setFileData(src.data);
        const existing = Array.isArray(template.fields_json) ? template.fields_json : [];
        const n = Math.max(1, ...existing.map(f => f.signer_order || 1));
        const list = Array.from({ length: n }, (_, i) => ({ key: `o${i + 1}`, order: i + 1, label: `Signer ${i + 1}` }));
        setSigners(list); setActiveSigner(list[0]);
        setFields(existing.map((f, i) => ({ ...f, tmpId: `t-${i}`, signerKey: `o${f.signer_order || 1}` })));
      } else {
        const [src, sRes, fRes] = await Promise.all([
          api.get(`/signatures/${signing.id}/source`, { responseType: 'arraybuffer' }),
          api.get(`/signatures/${signing.id}/signers`),
          api.get(`/signatures/${signing.id}/fields`),
        ]);
        setFileData(src.data);
        const list = (sRes.data?.data || []).filter(s => s.role !== 'cc')
          .map(s => ({ key: `s${s.id}`, id: s.id, order: s.signing_order, label: `#${s.signing_order} ${s.signer_name}` }));
        setSigners(list); setActiveSigner(list[0] || null);
        setFields((fRes.data?.data || []).map(f => ({ ...f, tmpId: `db-${f.id}`, signerKey: f.signer_id ? `s${f.signer_id}` : list[0]?.key })));
      }
    } catch (e) {
      setLoadErr(errText(e, 'Could not load the document. Attach a PDF first.'));
    }
  }, [isTemplate, template, signing]);
  useEffect(() => { load(); }, [load]);

  const colorFor = key => SIGNER_COLORS[Math.max(0, signers.findIndex(s => s.key === key)) % SIGNER_COLORS.length];
  const sel = fields.find(f => f.tmpId === selected) || null;

  const placeField = (page, xRatio, yRatio) => {
    if (!activeSigner) { notify?.('Add a signer first', 'error'); return; }
    const def = FIELD_TYPES.find(t => t.k === activeType);
    const nf = {
      tmpId: `new-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      signerKey: activeSigner.key, field_type: activeType, page,
      x_ratio: Math.max(0, Math.min(xRatio - def.w / 2, 1 - def.w)),
      y_ratio: Math.max(0, Math.min(yRatio - def.h / 2, 1 - def.h)),
      w_ratio: def.w, h_ratio: def.h, required: activeType !== 'checkbox', font_size: 12, label: '',
    };
    setFields(f => [...f, nf]);
    setSelected(nf.tmpId);
  };
  const updateField = (tmpId, patch) => setFields(f => f.map(x => x.tmpId === tmpId ? { ...x, ...patch } : x));
  const removeField = tmpId => { setFields(f => f.filter(x => x.tmpId !== tmpId)); if (selected === tmpId) setSelected(null); };

  const onFieldPointerDown = (e, field, mode) => {
    e.stopPropagation(); e.preventDefault();
    setSelected(field.tmpId);
    const pageEl = e.currentTarget.closest('[data-page]');
    if (!pageEl) return;
    const rect = pageEl.getBoundingClientRect();
    dragRef.current = { tmpId: field.tmpId, mode, rect, startX: e.clientX, startY: e.clientY, orig: { ...field } };
    const move = ev => {
      const d = dragRef.current; if (!d) return;
      const dx = (ev.clientX - d.startX) / d.rect.width, dy = (ev.clientY - d.startY) / d.rect.height;
      if (d.mode === 'move') {
        updateField(d.tmpId, {
          x_ratio: Math.max(0, Math.min(Number(d.orig.x_ratio) + dx, 1 - Number(d.orig.w_ratio))),
          y_ratio: Math.max(0, Math.min(Number(d.orig.y_ratio) + dy, 1 - Number(d.orig.h_ratio))),
        });
      } else {
        updateField(d.tmpId, {
          w_ratio: Math.max(0.03, Math.min(Number(d.orig.w_ratio) + dx, 1 - Number(d.orig.x_ratio))),
          h_ratio: Math.max(0.015, Math.min(Number(d.orig.h_ratio) + dy, 1 - Number(d.orig.y_ratio))),
        });
      }
    };
    const up = () => { dragRef.current = null; window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };

  const payload = () => fields.map(f => {
    const s = signers.find(x => x.key === f.signerKey) || signers[0];
    return {
      ...(isTemplate ? { signer_order: s?.order || 1 } : { signer_id: s?.id ?? null }),
      field_type: f.field_type, page: f.page,
      x_ratio: Number(f.x_ratio), y_ratio: Number(f.y_ratio), w_ratio: Number(f.w_ratio), h_ratio: Number(f.h_ratio),
      required: f.required !== false, label: f.label || null, font_size: f.font_size || 12,
    };
  });

  const save = async () => {
    setBusy(true);
    try {
      if (isTemplate) await api.put(`/signatures/templates/${template.id}`, { fields: payload() });
      else await api.post(`/signatures/${signing.id}/fields`, { fields: payload() });
      notify?.('Field layout saved');
      onSaved?.();
      return true;
    } catch (e) { notify?.(errText(e, 'Failed to save fields'), 'error'); return false; }
    finally { setBusy(false); }
  };

  const saveAndSend = async () => {
    if (!fields.some(f => f.field_type === 'signature')) {
      if (!window.confirm('No signature box is placed. Pulse will add one for each signer at the bottom of the last page. Continue?')) return;
    }
    if (!(await save())) return;
    setBusy(true);
    try {
      const res = await api.post(`/signatures/${signing.id}/send`);
      const anyReal = (res.data.sent || []).some(s => s.sent);
      notify?.(anyReal ? 'Invitations e-mailed to signers' : 'Sent. E-mail is not set up — open the request and copy each signer’s link to share.');
      onSent?.();
    } catch (e) { notify?.(errText(e, 'Failed to send'), 'error'); }
    finally { setBusy(false); }
  };

  const addTemplateSlot = () => {
    const n = signers.length + 1;
    const s = { key: `o${n}`, order: n, label: `Signer ${n}` };
    setSigners(l => [...l, s]); setActiveSigner(s);
  };

  const pageFields = pageNum => fields.filter(f => f.page === pageNum);
  const tbtn = (on, c = PURPLE) => ({
    padding: '5px 9px', borderRadius: 6, fontSize: 11, fontWeight: 600, cursor: 'pointer',
    border: `1px solid ${on ? c : BORDER}`, background: on ? c : '#fff', color: on ? '#fff' : '#4b5563',
  });

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(17,17,26,.72)', zIndex: 9998, display: 'flex', flexDirection: 'column' }}>
      <div style={{ background: '#fff', borderBottom: `1px solid ${BORDER}`, padding: '10px 18px', display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
        <div style={{ fontWeight: 700, fontSize: 15, color: '#1f2937' }}>{isTemplate ? `Template layout: ${template.name}` : `Prepare: ${signing.title}`}</div>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, color: '#6b7280', fontWeight: 600 }}>Who fills:</span>
          {signers.map(s => (
            <button key={s.key} onClick={() => setActiveSigner(s)} style={tbtn(activeSigner?.key === s.key, colorFor(s.key))}>{s.label}</button>
          ))}
          {isTemplate && <button onClick={addTemplateSlot} style={tbtn(false)}>+ Signer slot</button>}
        </div>
        <div style={{ display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, color: '#6b7280', fontWeight: 600 }}>Field:</span>
          {FIELD_TYPES.map(t => <button key={t.k} onClick={() => setActiveType(t.k)} style={tbtn(activeType === t.k)}>{t.l}</button>)}
        </div>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
          <button onClick={onClose} style={{ padding: '8px 14px', borderRadius: 8, border: `1px solid ${BORDER}`, background: '#fff', fontSize: 13, cursor: 'pointer' }}>Close</button>
          <button onClick={save} disabled={busy} style={{ padding: '8px 14px', borderRadius: 8, border: `1px solid ${PURPLE}`, background: '#fff', color: PURPLE, fontWeight: 700, fontSize: 13, cursor: 'pointer' }}>Save layout</button>
          {!isTemplate && <button onClick={saveAndSend} disabled={busy} style={{ padding: '8px 16px', borderRadius: 8, border: 'none', background: busy ? '#a78bfa' : PURPLE, color: '#fff', fontWeight: 700, fontSize: 13, cursor: 'pointer' }}>{busy ? 'Working…' : 'Save & Send'}</button>}
        </div>
      </div>

      <div style={{ fontSize: 12, color: '#ddd6fe', textAlign: 'center', padding: '6px 0' }}>
        Click the page to drop a <strong>{FIELD_TYPES.find(t => t.k === activeType)?.l}</strong> field for <strong>{activeSigner?.label || '—'}</strong>. Drag to move · corner to resize · ✕ to delete.
      </div>

      <div style={{ flex: 1, display: 'flex', minHeight: 0 }}>
        <div style={{ flex: 1, overflow: 'auto', padding: '16px 0' }}>
          {loadErr ? <div style={{ textAlign: 'center', color: '#fecaca', fontSize: 14, marginTop: 40 }}>{loadErr}</div> : (
            <PdfCanvas fileData={fileData} width={780} onPageClick={placeField}
              renderOverlay={pageNum => (
                <div data-page={pageNum} style={{ position: 'absolute', inset: 0 }}>
                  {pageFields(pageNum).map(f => {
                    const c = colorFor(f.signerKey), isSel = selected === f.tmpId;
                    return (
                      <div key={f.tmpId} onMouseDown={e => onFieldPointerDown(e, f, 'move')}
                        style={{ position: 'absolute', left: `${f.x_ratio * 100}%`, top: `${f.y_ratio * 100}%`, width: `${f.w_ratio * 100}%`, height: `${f.h_ratio * 100}%`,
                          border: `2px ${isSel ? 'solid' : 'dashed'} ${c}`, background: `${c}22`, borderRadius: 3, cursor: 'move',
                          display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 9, color: c, fontWeight: 700, overflow: 'hidden', userSelect: 'none' }}>
                        {f.label || FIELD_TYPES.find(t => t.k === f.field_type)?.l}{f.required === false ? '' : ' *'}
                        <button onClick={e => { e.stopPropagation(); removeField(f.tmpId); }} aria-label="Delete field"
                          style={{ position: 'absolute', top: -9, right: -9, width: 16, height: 16, borderRadius: '50%', border: 'none', background: '#dc2626', color: '#fff', fontSize: 10, lineHeight: '16px', cursor: 'pointer', padding: 0 }}>✕</button>
                        <div onMouseDown={e => onFieldPointerDown(e, f, 'resize')} style={{ position: 'absolute', bottom: -5, right: -5, width: 12, height: 12, borderRadius: 3, background: c, cursor: 'nwse-resize' }} />
                      </div>
                    );
                  })}
                </div>
              )} />
          )}
        </div>
        <div style={{ width: 250, background: '#fff', borderLeft: `1px solid ${BORDER}`, padding: 14, overflow: 'auto', fontSize: 13 }}>
          <div style={{ fontWeight: 700, marginBottom: 8 }}>Selected field</div>
          {!sel ? <div style={{ color: '#9ca3af', fontSize: 12 }}>Click a field to edit it. {fields.length} field{fields.length === 1 ? '' : 's'} placed.</div> : (
            <div style={{ display: 'grid', gap: 10 }}>
              <label style={{ fontSize: 12 }}>Type
                <select value={sel.field_type} onChange={e => updateField(sel.tmpId, { field_type: e.target.value })} style={{ width: '100%', padding: 6, border: `1px solid ${BORDER}`, borderRadius: 6, marginTop: 3 }}>
                  {FIELD_TYPES.map(t => <option key={t.k} value={t.k}>{t.l}</option>)}
                </select>
              </label>
              <label style={{ fontSize: 12 }}>Who fills it
                <select value={sel.signerKey} onChange={e => updateField(sel.tmpId, { signerKey: e.target.value })} style={{ width: '100%', padding: 6, border: `1px solid ${BORDER}`, borderRadius: 6, marginTop: 3 }}>
                  {signers.map(s => <option key={s.key} value={s.key}>{s.label}</option>)}
                </select>
              </label>
              <label style={{ fontSize: 12 }}>Label / hint
                <input value={sel.label || ''} onChange={e => updateField(sel.tmpId, { label: e.target.value })} placeholder="e.g. Place of signing" style={{ width: '100%', padding: 6, border: `1px solid ${BORDER}`, borderRadius: 6, marginTop: 3, boxSizing: 'border-box' }} />
              </label>
              <label style={{ fontSize: 12, display: 'flex', gap: 6, alignItems: 'center' }}>
                <input type="checkbox" checked={sel.required !== false} onChange={e => updateField(sel.tmpId, { required: e.target.checked })} /> Required
              </label>
              <label style={{ fontSize: 12 }}>Font size
                <input type="number" min="6" max="36" value={sel.font_size || 12} onChange={e => updateField(sel.tmpId, { font_size: parseInt(e.target.value, 10) || 12 })} style={{ width: 70, padding: 6, border: `1px solid ${BORDER}`, borderRadius: 6, marginLeft: 6 }} />
              </label>
              <div style={{ fontSize: 11, color: '#9ca3af' }}>Page {sel.page}</div>
              <button onClick={() => removeField(sel.tmpId)} style={{ padding: '6px 10px', border: '1px solid #fecaca', background: '#fff', color: '#b91c1c', borderRadius: 6, cursor: 'pointer', fontSize: 12 }}>Delete field</button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
