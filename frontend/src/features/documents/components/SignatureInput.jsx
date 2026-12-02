/**
 * SignatureInput — make a signature (or initials) by typing, drawing or
 * uploading. value = { type: 'typed'|'drawn'|'uploaded', value: text | dataUrl } | null
 */
import { useEffect, useRef, useState } from 'react';
import { PURPLE, BORDER, inputStyle } from './esignShared';

const MODES = [{ k: 'typed', l: 'Type' }, { k: 'drawn', l: 'Draw' }, { k: 'uploaded', l: 'Upload' }];

function Pad({ onChange, height = 140 }) {
  const ref = useRef(null);
  const drawing = useRef(false);
  const dirty = useRef(false);
  const pos = (e, c) => { const r = c.getBoundingClientRect(); const s = e.touches ? e.touches[0] : e; return { x: (s.clientX - r.left) * (c.width / r.width), y: (s.clientY - r.top) * (c.height / r.height) }; };
  const start = e => { const c = ref.current, ctx = c.getContext('2d'), { x, y } = pos(e, c); ctx.beginPath(); ctx.moveTo(x, y); drawing.current = true; };
  const move = e => {
    if (!drawing.current) return;
    e.preventDefault();
    const c = ref.current, ctx = c.getContext('2d'), { x, y } = pos(e, c);
    ctx.lineWidth = 2.4; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#111827';
    ctx.lineTo(x, y); ctx.stroke(); dirty.current = true;
  };
  const stop = () => { if (!drawing.current) return; drawing.current = false; if (dirty.current) onChange(ref.current.toDataURL('image/png')); };
  const clear = () => { const c = ref.current; c.getContext('2d').clearRect(0, 0, c.width, c.height); dirty.current = false; onChange(null); };
  return (
    <div>
      <canvas ref={ref} width={560} height={height}
        style={{ border: `1px dashed ${BORDER}`, borderRadius: 8, width: '100%', height, touchAction: 'none', background: '#fff', cursor: 'crosshair', display: 'block' }}
        onMouseDown={start} onMouseMove={move} onMouseUp={stop} onMouseLeave={stop}
        onTouchStart={start} onTouchMove={move} onTouchEnd={stop} />
      <button type="button" onClick={clear} style={{ marginTop: 4, fontSize: 11, color: '#6b7280', background: 'none', border: 'none', cursor: 'pointer' }}>Clear</button>
    </div>
  );
}

export default function SignatureInput({ value, onChange, placeholder = 'Type your full name', small = false }) {
  const [mode, setMode] = useState(value?.type || 'typed');
  useEffect(() => { if (value?.type) setMode(value.type); }, [value?.type]);
  const pick = k => { setMode(k); onChange(null); };
  const onFile = e => {
    const f = e.target.files?.[0]; if (!f) return;
    if (!/^image\/(png|jpe?g)$/.test(f.type)) { onChange(null); return; }
    const rd = new FileReader();
    rd.onload = ev => onChange({ type: 'uploaded', value: ev.target.result });
    rd.readAsDataURL(f);
  };
  return (
    <div>
      <div style={{ display: 'inline-flex', gap: 2, marginBottom: 10, background: '#f3f4f6', borderRadius: 8, padding: 3 }}>
        {MODES.map(m => (
          <button type="button" key={m.k} onClick={() => pick(m.k)} style={{ padding: '6px 14px', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 12, fontWeight: 600,
            background: mode === m.k ? '#fff' : 'transparent', color: mode === m.k ? PURPLE : '#6b7280', boxShadow: mode === m.k ? '0 1px 3px rgba(0,0,0,.1)' : 'none' }}>{m.l}</button>
        ))}
      </div>
      {mode === 'typed' && (
        <input value={value?.type === 'typed' ? value.value : ''} maxLength={80} placeholder={placeholder}
          onChange={e => onChange(e.target.value.trim() ? { type: 'typed', value: e.target.value } : null)}
          style={{ ...inputStyle, fontSize: small ? 20 : 26, fontFamily: '"Brush Script MT", "Segoe Script", cursive', padding: '10px 14px' }} />
      )}
      {mode === 'drawn' && <Pad height={small ? 90 : 140} onChange={v => onChange(v ? { type: 'drawn', value: v } : null)} />}
      {mode === 'uploaded' && (
        <div>
          <input type="file" accept="image/png,image/jpeg" onChange={onFile} style={{ fontSize: 13 }} />
          <div style={{ fontSize: 11, color: '#9ca3af', marginTop: 4 }}>PNG or JPG, under 500 KB. A signature on white or transparent background works best.</div>
        </div>
      )}
    </div>
  );
}

/** Show a saved signature / initials (typed text in a script font, or the image). */
export function SignaturePreview({ type, value, height = 56 }) {
  if (!value) return <span style={{ color: '#9ca3af', fontSize: 12 }}>—</span>;
  return type === 'typed'
    ? <span style={{ fontFamily: '"Brush Script MT", "Segoe Script", cursive', fontSize: Math.round(height * 0.5), color: '#111827', lineHeight: 1 }}>{value}</span>
    : <img src={value} alt="signature" style={{ maxHeight: height, maxWidth: '100%' }} />;
}
