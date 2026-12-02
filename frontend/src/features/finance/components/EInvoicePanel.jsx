// Invoice → e-Invoice / e-Way bill (27 Nov 26).
// Without GSP credentials Pulse cannot call the IRP itself, but it can check the
// invoice, hand over the exact JSON the IRP portal's bulk upload takes, and
// record what the portal returns (IRN, acknowledgement; e-way bill number).
// When a GSP is configured, "Check and generate" files it directly instead.
import { useState } from 'react';
import api from '@/services/api/client';

const box = { border: '1px solid #ece8fb', borderRadius: 10, padding: 14, marginTop: 12 };
const inp = { width: '100%', boxSizing: 'border-box', padding: '7px 9px', border: '1px solid #e5e7eb', borderRadius: 6, fontSize: 13 };
const lbl = { fontSize: 12, color: '#374151', display: 'block' };

function download(name, obj) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a'); a.href = url; a.download = name; a.click(); URL.revokeObjectURL(url);
}

export default function EInvoicePanel({ invoice, onClose, onSaved }) {
  const [mode] = useState(invoice.irn ? 'ewb' : 'einv');
  const [check, setCheck] = useState(null);   // { ok, problems, payload, configured }
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [irn, setIrn] = useState({ irn: '', ack_no: '', ack_date: '' });
  const [ewb, setEwb] = useState({ ewb_no: '', ewb_date: '', valid_until: '' });

  const runCheck = async () => {
    setBusy(true); setMsg(''); setCheck(null);
    try {
      const r = await api.post('/gst/e-invoice/generate', { invoice_id: invoice.id });
      onSaved?.(`IRN generated: ${r.data.irn}`);
    } catch (e) {
      const d = e.response?.data || {};
      if (d.code === 'IRP_NOT_CONFIGURED') setCheck({ ok: true, payload: d.irp_payload });
      else if (d.code === 'EINVOICE_VALIDATION_FAILED') setCheck({ ok: false, problems: d.problems || [] });
      else setMsg(d.error || 'Could not check the invoice.');
    } finally { setBusy(false); }
  };

  const save = async (path, body, done) => {
    setBusy(true); setMsg('');
    try { await api.post(path, { invoice_id: invoice.id, ...body }); onSaved?.(done); }
    catch (e) { setMsg(e.response?.data?.error || 'Could not save.'); }
    finally { setBusy(false); }
  };

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', zIndex: 1100, display: 'flex', alignItems: 'center', justifyContent: 'center' }} onClick={onClose}>
      <div style={{ background: '#fff', borderRadius: 14, width: 620, maxWidth: 'calc(100vw - 32px)', maxHeight: 'calc(100vh - 48px)', overflowY: 'auto', padding: 22 }} onClick={e => e.stopPropagation()}>
        <h3 style={{ margin: '0 0 4px', color: '#1e1b4b' }}>{mode === 'einv' ? 'e-Invoice' : 'e-Way bill'} — {invoice.invoice_number}</h3>

        {mode === 'einv' && (
          <>
            <p style={{ fontSize: 13, color: '#6b7280', margin: '0 0 10px' }}>
              1. Check the invoice. 2. Download the JSON and upload it on the IRP portal (einvoice1.gst.gov.in → e-Invoice → Bulk Upload).
              3. Enter the IRN and acknowledgement the portal gives back.
            </p>
            <button className="pulse-btn-primary" onClick={runCheck} disabled={busy}>{busy ? 'Checking…' : '1. Check invoice'}</button>
            {check && !check.ok && (
              <div style={{ ...box, background: '#fef2f2', color: '#991b1b', fontSize: 13 }}>
                <strong>Fix these on the invoice or customer first:</strong>
                <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>{check.problems.map(p => <li key={p}>{p}</li>)}</ul>
              </div>
            )}
            {check?.ok && (
              <div style={box}>
                <div style={{ fontSize: 13, color: '#166534', marginBottom: 8 }}>✓ The invoice passes every IRP check.</div>
                <button className="pulse-btn-secondary" onClick={() => download(`einvoice-${invoice.invoice_number}.json`, [check.payload])}>2. Download JSON for the portal</button>
              </div>
            )}
            <div style={box}>
              <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>3. What the portal returned</div>
              <label style={lbl}>IRN (64 characters)<input style={inp} value={irn.irn} onChange={e => setIrn(v => ({ ...v, irn: e.target.value }))} /></label>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginTop: 8 }}>
                <label style={lbl}>Ack. number<input style={inp} value={irn.ack_no} onChange={e => setIrn(v => ({ ...v, ack_no: e.target.value }))} /></label>
                <label style={lbl}>Ack. date<input type="date" style={inp} value={irn.ack_date} onChange={e => setIrn(v => ({ ...v, ack_date: e.target.value }))} /></label>
              </div>
              <button className="pulse-btn-primary" style={{ marginTop: 10 }} disabled={busy} onClick={() => save('/gst/e-invoice/record', irn, 'IRN saved on the invoice')}>Save IRN</button>
            </div>
          </>
        )}

        {mode === 'ewb' && (
          <>
            <p style={{ fontSize: 13, color: '#6b7280', margin: '0 0 10px' }}>
              The invoice has its IRN ({String(invoice.irn).slice(0, 12)}…). Generate the e-way bill on ewaybillgst.gov.in (or from the IRN on the e-invoice portal), then record it here.
              Needed when the consignment is worth more than ₹50,000.
            </p>
            <div style={box}>
              <label style={lbl}>E-way bill number (12 digits)<input style={inp} value={ewb.ewb_no} onChange={e => setEwb(v => ({ ...v, ewb_no: e.target.value }))} /></label>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginTop: 8 }}>
                <label style={lbl}>Generated on<input type="date" style={inp} value={ewb.ewb_date} onChange={e => setEwb(v => ({ ...v, ewb_date: e.target.value }))} /></label>
                <label style={lbl}>Valid until<input type="date" style={inp} value={ewb.valid_until} onChange={e => setEwb(v => ({ ...v, valid_until: e.target.value }))} /></label>
              </div>
              <button className="pulse-btn-primary" style={{ marginTop: 10 }} disabled={busy} onClick={() => save('/gst/e-way-bill/record', ewb, 'E-way bill saved on the invoice')}>Save e-way bill</button>
            </div>
          </>
        )}

        {msg && <p style={{ color: '#dc2626', fontSize: 13 }}>{msg}</p>}
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 14 }}>
          <button className="pulse-btn-secondary" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}
