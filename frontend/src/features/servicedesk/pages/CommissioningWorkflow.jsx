import { useState, useEffect, useCallback, useRef } from 'react';
import api from '@/services/api/client';
import { getPosition } from '@/mobile/native';
import { useToast } from '@/context/ToastContext';
import { PageHero, PageShell, StatBand, Stat, rowOpen } from '@/components/pulse-ui';
import ListFilters, { fmtDate } from '@/features/performance/components/ListFilters';
import { usePickLists, PickSelect } from '@/features/operations/components/OpsPickers';
import { usePageAccess } from '@/hooks/usePageAccess';
import { RdInputsPanel } from '@/features/rd/components/RdInputs';
import {
  Plus, MapPin, CheckCircle, Circle, Camera, Zap, FileText, X,
  ChevronDown, ChevronUp, Award, Shield, CheckSquare, Pencil, Ban, ListChecks, Link2,
} from 'lucide-react';

const CARD  = { background:'#fff', borderRadius:12, border:'1px solid #f0f0f4', padding:'20px', marginBottom:16 };
const BTN   = (bg='#6B3FDB') => ({ background:bg, color:'#fff', border:'none', borderRadius:8, padding:'8px 16px', fontSize:13, fontWeight:600, cursor:'pointer', display:'flex', alignItems:'center', gap:6 });
const INP   = { width:'100%', padding:'8px 12px', border:'1px solid #e5e7eb', borderRadius:8, fontSize:13, outline:'none', boxSizing:'border-box' };
const LBL   = { display:'block', marginBottom:5, fontSize:11, fontWeight:700, color:'#374151', textTransform:'uppercase', letterSpacing:'.04em' };

const STATUS_COLOR = { pending:'#ede9fe', in_progress:'#dbeafe', signed_off:'#fce7f3', completed:'#d1fae5', cancelled:'#f3f4f6' };
const STATUS_TEXT  = { pending:'#5b21b6', in_progress:'#1e40af', signed_off:'#9d174d', completed:'#065f46', cancelled:'#6b7280' };
const STATUSES = [['pending','Pending'],['in_progress','In progress'],['signed_off','Signed off'],['completed','Completed'],['cancelled','Cancelled']];
const money = v => v == null || v === '' ? '—' : `₹${Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

// Links are picked, not typed (15 Dec 26): sales order → fills project and
// customer; project → fills customer. The server fills the same way.
const EMPTY_FORM = {
  sales_order_id:'', project_id:'', account_id:'', customer_name:'', site_name:'', site_address:'',
  engineer_id:'', fat_reference:'', sat_reference:'', scheduled_date:'', notes:'',
  commissioning_cost:'', travel_cost:'',
};
const FORM_KEYS = Object.keys(EMPTY_FORM);
const PICKS = 'projects,sales_orders,customers,engineers';

export default function CommissioningWorkflow({ embedded = false }) {
  // useToast() returns the toast FUNCTION itself (with .success/.error/…
  // attached), not an object — `const { showToast } = useToast()` bound
  // undefined, so the first toast this page tried to raise threw
  // "showToast is not a function" and the ErrorBoundary took the page.
  // Shimmed rather than rewritten so every call site below keeps its
  // existing (message, type) signature.
  const toast = useToast();
  const { readOnly } = usePageAccess();
  const showToast = (message, type = 'success') => toast({ message, type });
  const [workflows, setWorkflows] = useState([]);
  const [selected, setSelected] = useState(null);
  const [detail, setDetail] = useState(null);
  const [loading, setLoading] = useState(false);
  const [showCreate, setShowCreate] = useState(false);   // 'new' | 'edit' | false
  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const lists = usePickLists(PICKS);
  const [q, setQ] = useState('');
  const [fStatus, setFStatus] = useState('');
  const [fAccount, setFAccount] = useState('');
  const [fFrom, setFFrom] = useState('');
  const [fTo, setFTo] = useState('');
  const [newPunch, setNewPunch] = useState('');
  const [activeSection, setActiveSection] = useState('checklist');
  const [signoffForm, setSignoffForm] = useState({ customer_sign_name:'', customer_feedback:'', customer_rating:5 });
  const [showSignoff, setShowSignoff] = useState(false);
  // Sign-off previously only ever collected a typed name + star rating —
  // customer_sign_data (the column the backend already accepts and stores)
  // was never populated by any frontend path. Real canvas capture instead.
  const sigCanvasRef = useRef(null);
  const sigDrawing = useRef(false);
  const [hasSignature, setHasSignature] = useState(false);

  const getSigPos = (e, canvas) => {
    const rect = canvas.getBoundingClientRect();
    const touch = e.touches?.[0];
    return { x: (touch ? touch.clientX : e.clientX) - rect.left, y: (touch ? touch.clientY : e.clientY) - rect.top };
  };
  const sigStart = (e) => {
    e.preventDefault();
    const canvas = sigCanvasRef.current;
    if (!canvas) return;
    const { x, y } = getSigPos(e, canvas);
    const ctx = canvas.getContext('2d');
    ctx.beginPath();
    ctx.moveTo(x, y);
    sigDrawing.current = true;
  };
  const sigMove = (e) => {
    if (!sigDrawing.current) return;
    e.preventDefault();
    const canvas = sigCanvasRef.current;
    if (!canvas) return;
    const { x, y } = getSigPos(e, canvas);
    const ctx = canvas.getContext('2d');
    ctx.strokeStyle = '#1f2937';
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    ctx.lineTo(x, y);
    ctx.stroke();
    setHasSignature(true);
  };
  const sigEnd = () => { sigDrawing.current = false; };
  const clearSignature = () => {
    const canvas = sigCanvasRef.current;
    if (canvas) canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
    setHasSignature(false);
  };
  const openSignoff = () => {
    setSignoffForm({ customer_sign_name:'', customer_feedback:'', customer_rating:5 });
    setHasSignature(false);
    setShowSignoff(true);
    // Canvas isn't mounted yet on this same tick — clear on next paint.
    requestAnimationFrame(clearSignature);
  };

  // Filters run on the server (search covers number, customer, site, engineer, order, project).
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = {};
      if (q.trim()) params.q = q.trim();
      if (fStatus) params.status = fStatus;
      if (fAccount) params.account_id = fAccount;
      if (fFrom) params.from = fFrom;
      if (fTo) params.to = fTo;
      const { data } = await api.get('/commissioning', { params });
      setWorkflows(Array.isArray(data) ? data : []);
    } catch { showToast('Failed to load workflows', 'error'); }
    finally { setLoading(false); }
  }, [q, fStatus, fAccount, fFrom, fTo]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { const t = setTimeout(load, 250); return () => clearTimeout(t); }, [load]);
  const clearFilters = () => { setQ(''); setFStatus(''); setFAccount(''); setFFrom(''); setFTo(''); };

  const loadDetail = async (id) => {
    try {
      const { data } = await api.get(`/commissioning/${id}`);
      setDetail(data);
      setSelected(id);
    } catch { showToast('Failed to load details', 'error'); }
  };

  const openCreate = () => { setForm(EMPTY_FORM); setShowCreate('new'); };
  const openEdit = () => {
    const f = {};
    for (const k of FORM_KEYS) f[k] = detail?.[k] == null ? '' : String(detail[k]).slice(0, k === 'scheduled_date' ? 10 : undefined);
    setForm(f); setShowCreate('edit');
  };
  // Picking an order fills its project and customer; picking a project fills its customer.
  const pickOrder = (v, row) => setForm(p => ({ ...p, sales_order_id: v,
    project_id: row?.project_id ? String(row.project_id) : p.project_id,
    account_id: row?.account_id ? String(row.account_id) : p.account_id }));
  const pickProject = (v, row) => setForm(p => ({ ...p, project_id: v,
    account_id: row?.account_id ? String(row.account_id) : p.account_id,
    customer_name: row?.customer_name && !p.account_id ? row.customer_name : p.customer_name }));

  const saveWorkflow = async () => {
    const certified = showCreate === 'edit' && detail?.certificate_issued;
    if (!certified) {
      if (!form.scheduled_date) return showToast('Scheduled date is required', 'error');
      if (!form.account_id && !form.project_id && !form.sales_order_id && !form.customer_name.trim()) {
        return showToast('Choose a customer, project or sales order', 'error');
      }
    }
    const body = {};
    for (const k of certified ? ['commissioning_cost', 'travel_cost'] : FORM_KEYS) body[k] = form[k] === '' ? null : form[k];
    if (!certified) {
      body.engineer_name = lists.engineers?.find(e => String(e.id) === String(form.engineer_id))?.name ?? null;
      if (body.account_id) body.customer_name = null;    // the server names it from the customer
    }
    setSaving(true);
    try {
      if (showCreate === 'edit') {
        await api.put(`/commissioning/${selected}`, body);
        showToast('Commissioning job updated');
        setShowCreate(false); loadDetail(selected); load();
      } else {
        const { data } = await api.post('/commissioning', body);
        showToast('Commissioning job created');
        setShowCreate(false); setForm(EMPTY_FORM); load(); loadDetail(data.id);
      }
    } catch (err) { showToast(err.response?.data?.error || 'Could not save', 'error'); }
    finally { setSaving(false); }
  };

  const cancelJob = async () => {
    if (!window.confirm(`Cancel ${detail.workflow_number}? It stays on record as cancelled.`)) return;
    try {
      await api.put(`/commissioning/${selected}`, { status: 'cancelled' });
      showToast('Commissioning job cancelled'); loadDetail(selected); load();
    } catch (err) { showToast(err.response?.data?.error || 'Could not cancel', 'error'); }
  };

  const savePunch = async (points) => {
    try {
      await api.put(`/commissioning/${selected}`, { punch_points: points });
      loadDetail(selected);
    } catch (err) { showToast(err.response?.data?.error || 'Could not save punch points', 'error'); }
  };

  const handleCheckin = async () => {
    let pos;
    try { pos = await getPosition(); }             // native GPS on device, browser geo on web
    catch { return showToast('Could not get GPS location', 'error'); }
    try {
      await api.post(`/commissioning/${selected}/checkin`, {
        lat: pos.latitude, lng: pos.longitude,
        address: `GPS: ${pos.latitude.toFixed(5)}, ${pos.longitude.toFixed(5)}`
      });
      showToast('Checked in with GPS location');
      loadDetail(selected);
    } catch (err) { showToast(err.response?.data?.error || 'Check-in failed', 'error'); }
  };

  const toggleChecklistItem = async (itemId, current) => {
    try {
      await api.put(`/commissioning/${selected}/checklist/${itemId}`, { is_completed: !current });
      loadDetail(selected);
    } catch { showToast('Failed to update checklist', 'error'); }
  };

  const updateReading = async (readingId, measured_value, status) => {
    try {
      await api.put(`/commissioning/${selected}/readings/${readingId}`, { measured_value, status });
      loadDetail(selected);
    } catch { showToast('Failed to update reading', 'error'); }
  };

  const doSignoff = async () => {
    if (!signoffForm.customer_sign_name) return showToast('Customer name required', 'error');
    if (!hasSignature) return showToast('Customer signature is required', 'error');
    const customer_sign_data = sigCanvasRef.current?.toDataURL('image/png') || null;
    try {
      await api.post(`/commissioning/${selected}/signoff`, { ...signoffForm, customer_sign_data });
      showToast('Customer sign-off recorded');
      setShowSignoff(false);
      loadDetail(selected);
    } catch (err) { showToast(err.response?.data?.error || 'Sign-off failed', 'error'); }
  };

  const issueCertificate = async () => {
    try {
      await api.post(`/commissioning/${selected}/issue-certificate`);
      showToast('Commissioning certificate issued!');
      loadDetail(selected);
    } catch (err) { showToast(err.response?.data?.error || 'Failed', 'error'); }
  };

  const activateWarranty = async () => {
    try {
      await api.post(`/commissioning/${selected}/activate-warranty`, { warranty_months: 12 });
      showToast('Warranty activated for 12 months!');
      loadDetail(selected);
    } catch (err) { showToast(err.response?.data?.error || 'Failed', 'error'); }
  };

  const Section = ({ id, title, icon, children }) => {
    const open = activeSection === id;
    return (
      <div style={{ border:'1px solid #f0f0f4', borderRadius:10, marginBottom:10, overflow:'hidden' }}>
        <button onClick={() => setActiveSection(open ? null : id)} style={{ width:'100%', padding:'12px 16px', background:open?'#f5f3ff':'#f9fafb', border:'none', cursor:'pointer', display:'flex', justifyContent:'space-between', alignItems:'center', fontSize:14, fontWeight:700, color:open?'#6B3FDB':'#374151' }}>
          <span style={{ display:'flex', alignItems:'center', gap:8 }}>{icon} {title}</span>
          {open ? <ChevronUp size={16}/> : <ChevronDown size={16}/>}
        </button>
        {open && <div style={{ padding:16 }}>{children}</div>}
      </div>
    );
  };

  const formDialog = showCreate ? FormDialog() : null;

  if (selected && detail) {
    const pct = detail.progress?.pct || 0;
    const mandDone = detail.progress?.mandatory_done || 0;
    const mandTotal = detail.progress?.mandatory_total || 0;
    const byCategory = {};
    (detail.checklist || []).forEach(item => {
      if (!byCategory[item.category]) byCategory[item.category] = [];
      byCategory[item.category].push(item);
    });

    return (
      <div style={{ padding:'24px', margin:'0 auto' }}>
        <button onClick={() => { setSelected(null); setDetail(null); }} style={{ background:'none', border:'none', cursor:'pointer', color:'#6B3FDB', fontSize:13, marginBottom:16, display:'flex', alignItems:'center', gap:4 }}>
          ← Back to commissioning list
        </button>

        {/* Header */}
        <div style={{ ...CARD, background:'linear-gradient(135deg,#f5f3ff,#ede9fe)' }}>
          <div style={{ display:'flex', justifyContent:'space-between', alignItems:'flex-start' }}>
            <div>
              <div style={{ fontSize:12, fontWeight:700, color:'#6B3FDB', textTransform:'uppercase', letterSpacing:'.06em', marginBottom:4 }}>{detail.workflow_number}</div>
              <h2 style={{ fontSize:20, fontWeight:800, margin:'0 0 4px' }}>{detail.customer_name}</h2>
              <div style={{ fontSize:13, color:'#374151' }}>{detail.site_name} {detail.site_address ? `• ${detail.site_address}` : ''}</div>
              <div style={{ fontSize:12, color:'#6b7280', marginTop:4 }}>Engineer: <strong>{detail.engineer_name || '—'}</strong> • Scheduled: {fmtDate(detail.scheduled_date)}</div>
              <div style={{ fontSize:12, color:'#6b7280', marginTop:4, display:'flex', gap:10, flexWrap:'wrap', alignItems:'center' }}>
                <Link2 size={12}/>
                <span>Order: <strong>{detail.order_number || '—'}</strong></span>
                <span>Project: <strong>{detail.project_code ? `${detail.project_code} — ${detail.project_name || ''}` : '—'}</strong></span>
                <span>Lifecycle: <strong>{detail.lifecycle_number || '—'}</strong></span>
              </div>
              <div style={{ fontSize:12, color:'#6b7280', marginTop:4 }}>
                Commissioning cost: <strong>{money(detail.commissioning_cost)}</strong> • Travel cost: <strong>{money(detail.travel_cost)}</strong>
                {(detail.fat_reference || detail.sat_reference) && <> • FAT {detail.fat_reference || '—'} / SAT {detail.sat_reference || '—'}</>}
              </div>
            </div>
            <div style={{ textAlign:'right' }}>
              <span style={{ background:STATUS_COLOR[detail.status]||'#f3f4f6', color:STATUS_TEXT[detail.status]||'#374151', padding:'5px 14px', borderRadius:9999, fontSize:12, fontWeight:700, textTransform:'capitalize', display:'inline-block', marginBottom:8 }}>
                {detail.status?.replace('_',' ')}
              </span>
              <div style={{ display:'flex', gap:6, justifyContent:'flex-end', flexWrap:'wrap' }}>
                {!readOnly && detail.status !== 'cancelled' && (
                  <button onClick={openEdit} style={BTN('#4b5563')}><Pencil size={14}/>{detail.certificate_issued ? 'Edit costs' : 'Edit'}</button>
                )}
                {!readOnly && ['pending','in_progress'].includes(detail.status) && (
                  <button onClick={cancelJob} style={BTN('#9ca3af')}><Ban size={14}/>Cancel job</button>
                )}
                {detail.status === 'pending' && (
                  <button onClick={handleCheckin} style={BTN('#059669')}><MapPin size={14}/>GPS Check-In</button>
                )}
                {detail.status === 'in_progress' && (
                  <button onClick={openSignoff} style={BTN('#6d28d9')}><FileText size={14}/>Customer Sign-Off</button>
                )}
                {detail.status === 'signed_off' && !detail.certificate_issued && (
                  <button onClick={issueCertificate} style={BTN('#6B3FDB')}><Award size={14}/>Issue Certificate</button>
                )}
                {detail.certificate_issued && !detail.warranty_activated && (
                  <button onClick={activateWarranty} style={BTN('#059669')}><Shield size={14}/>Activate Warranty</button>
                )}
              </div>
            </div>
          </div>

          {/* Progress Bar */}
          <div style={{ marginTop:16 }}>
            <div style={{ display:'flex', justifyContent:'space-between', fontSize:12, color:'#374151', marginBottom:6, fontWeight:600 }}>
              <span>Checklist Progress</span>
              <span>{pct}% ({mandDone}/{mandTotal} mandatory)</span>
            </div>
            <div style={{ height:8, background:'#e9e4ff', borderRadius:9999, overflow:'hidden' }}>
              <div style={{ height:'100%', width:`${pct}%`, background:'linear-gradient(90deg,#6B3FDB,#a855f7)', borderRadius:9999, transition:'width .4s' }} />
            </div>
          </div>

          {/* GPS check-in info */}
          {detail.checkin_time && (
            <div style={{ marginTop:10, fontSize:12, color:'#059669', fontWeight:600 }}>
              ✓ Checked in at {new Date(detail.checkin_time).toLocaleTimeString('en-IN')} — {detail.checkin_address}
            </div>
          )}
          {detail.certificate_issued && (
            <div style={{ marginTop:6, fontSize:12, color:'#6B3FDB', fontWeight:600 }}>
              🏆 Certificate: {detail.certificate_number}
            </div>
          )}
          {detail.warranty_activated && (
            <div style={{ fontSize:12, color:'#059669', fontWeight:600 }}>
              🛡 Warranty activated {new Date(detail.warranty_activated_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' })}
            </div>
          )}
        </div>

        {/* Collapsible Sections */}

        {/* Checklist */}
        <Section id="checklist" title={`Checklist (${detail.progress?.done||0}/${detail.progress?.total||0})`} icon={<CheckCircle size={16}/>}>
          {Object.entries(byCategory).map(([cat, items]) => (
            <div key={cat} style={{ marginBottom:16 }}>
              <div style={{ fontSize:12, fontWeight:700, color:'#6b7280', textTransform:'uppercase', letterSpacing:'.06em', marginBottom:8, paddingBottom:6, borderBottom:'1px solid #f0f0f4' }}>{cat}</div>
              {items.map(item => (
                <div key={item.id} onClick={() => { if (!readOnly && !['signed_off','completed','cancelled'].includes(detail.status)) toggleChecklistItem(item.id, item.is_completed); }}
                  style={{ display:'flex', alignItems:'flex-start', gap:12, padding:'10px 8px', borderRadius:8, cursor:'pointer', background:item.is_completed?'#f0fdf4':'transparent', marginBottom:4, transition:'background .15s' }}>
                  <div style={{ color:item.is_completed?'#059669':'#d1d5db', flexShrink:0, marginTop:1 }}>
                    {item.is_completed ? <CheckCircle size={18}/> : <Circle size={18}/>}
                  </div>
                  <div style={{ flex:1 }}>
                    <div style={{ fontSize:13, color:item.is_completed?'#059669':'#374151', fontWeight:item.is_mandatory?600:400, textDecoration:item.is_completed?'line-through':'none' }}>
                      {item.item_text} {item.is_mandatory && <span style={{ fontSize:10, color:'#dc2626', marginLeft:4 }}>*</span>}
                    </div>
                    {item.completed_by && <div style={{ fontSize:11, color:'#9ca3af', marginTop:2 }}>✓ by {item.completed_by}</div>}
                  </div>
                </div>
              ))}
            </div>
          ))}
        </Section>

        {/* Readings */}
        <Section id="readings" title="Parameter Readings" icon={<Zap size={16}/>}>
          <table style={{ width:'100%', borderCollapse:'collapse', fontSize:13 }}>
            <thead>
              <tr style={{ background:'#f9fafb' }}>
                {['Parameter','Unit','Set Value','Measured Value','Status'].map(h => (
                  <th key={h} style={{ padding:'8px 10px', textAlign:'left', fontSize:11, fontWeight:700, color:'#6b7280', textTransform:'uppercase' }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(detail.readings || []).map(r => (
                <tr key={r.id} style={{ borderTop:'1px solid #f3f4f6' }}>
                  <td style={{ padding:'8px 10px', fontWeight:600, color:'#374151' }}>{r.parameter}</td>
                  <td style={{ padding:'8px 10px', color:'#6b7280' }}>{r.unit || '—'}</td>
                  <td style={{ padding:'8px 10px', color:'#374151' }}>{r.set_value || '—'}</td>
                  <td style={{ padding:'8px 10px' }}>
                    <input type="text" defaultValue={r.measured_value || ''} onBlur={e => { if (e.target.value !== r.measured_value) updateReading(r.id, e.target.value, r.status); }}
                      style={{ ...INP, width:100, padding:'4px 8px', fontSize:12 }} placeholder="Enter reading" />
                  </td>
                  <td style={{ padding:'8px 10px' }}>
                    <select value={r.status} onChange={e => updateReading(r.id, r.measured_value, e.target.value)}
                      style={{ padding:'4px 8px', border:'1px solid #e5e7eb', borderRadius:6, fontSize:12, cursor:'pointer' }}>
                      {['ok','warning','fail','na'].map(s => <option key={s} value={s}>{s.toUpperCase()}</option>)}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>

        {/* Photos */}
        <Section id="photos" title={`Photos (${(detail.photos||[]).length})`} icon={<Camera size={16}/>}>
          <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fill,minmax(150px,1fr))', gap:10, marginBottom:14 }}>
            {(detail.photos || []).map(p => (
              <div key={p.id} style={{ position:'relative' }}>
                <div style={{ aspectRatio:'4/3', background:'#f3f4f6', borderRadius:8, display:'flex', alignItems:'center', justifyContent:'center', border:'1px solid #e5e7eb' }}>
                  <img src={p.file_path} alt={p.caption} style={{ width:'100%', height:'100%', objectFit:'cover', borderRadius:8 }} onError={e => { e.target.style.display='none'; }} />
                  <Camera size={24} color="#9ca3af" style={{ position:'absolute' }}/>
                </div>
                {p.caption && <div style={{ fontSize:11, color:'#6b7280', marginTop:4, textAlign:'center' }}>{p.caption}</div>}
                <div style={{ fontSize:10, color:'#9ca3af', textAlign:'center' }}>{p.phase}</div>
              </div>
            ))}
          </div>
          <div style={{ fontSize:12, color:'#9ca3af', fontStyle:'italic' }}>
            Photos are uploaded via the mobile commissioning app or through file upload.
          </div>
        </Section>

        {/* Punch points — snags found on site; can be closed after the certificate too. */}
        <Section id="punch" title={`Punch points (${(detail.punch_points||[]).filter(p => !p.resolved).length} open)`} icon={<ListChecks size={16}/>}>
          {(detail.punch_points || []).length === 0 && <div style={{ color:'#9ca3af', fontSize:13, marginBottom:10 }}>No punch points recorded.</div>}
          {(detail.punch_points || []).map((p, i) => (
            <div key={i} style={{ display:'flex', alignItems:'center', gap:10, padding:'6px 4px', borderBottom:'1px solid #f6f6f9' }}>
              <input type="checkbox" checked={!!p.resolved} disabled={readOnly} aria-label={`Resolved: ${p.point}`}
                onChange={() => savePunch(detail.punch_points.map((x, j) => j === i ? { ...x, resolved: !x.resolved } : x))} />
              <span style={{ flex:1, fontSize:13, color:p.resolved?'#059669':'#374151', textDecoration:p.resolved?'line-through':'none' }}>{p.point}</span>
              {!readOnly && <button type="button" aria-label="Remove punch point" onClick={() => savePunch(detail.punch_points.filter((_, j) => j !== i))}
                style={{ background:'none', border:'none', cursor:'pointer', color:'#9ca3af' }}><X size={14}/></button>}
            </div>
          ))}
          {!readOnly && detail.status !== 'cancelled' && (
            <div style={{ display:'flex', gap:8, marginTop:10 }}>
              <input value={newPunch} onChange={e => setNewPunch(e.target.value)} placeholder="Add a punch point…" style={INP}
                onKeyDown={e => { if (e.key === 'Enter' && newPunch.trim()) { savePunch([...(detail.punch_points||[]), { point: newPunch.trim(), resolved: false }]); setNewPunch(''); } }} />
              <button type="button" style={BTN()} disabled={!newPunch.trim()}
                onClick={() => { savePunch([...(detail.punch_points||[]), { point: newPunch.trim(), resolved: false }]); setNewPunch(''); }}><Plus size={14}/>Add</button>
            </div>
          )}
        </Section>

        {/* Customer Sign-off */}
        {(detail.customer_sign_name || detail.status === 'signed_off' || detail.status === 'completed') && (
          <Section id="signoff" title="Customer Sign-Off" icon={<FileText size={16}/>}>
            {detail.customer_sign_name ? (
              <div style={{ display:'grid', gridTemplateColumns:'repeat(3,1fr)', gap:12, background:'#f0fdf4', padding:16, borderRadius:10 }}>
                {[['Customer Name', detail.customer_sign_name],['Rating', detail.customer_rating ? '⭐'.repeat(detail.customer_rating) : '—'],['Signed At', detail.customer_sign_time ? new Date(detail.customer_sign_time).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—']].map(([k,v]) => (
                  <div key={k}><div style={{ fontSize:11, fontWeight:700, color:'#6b7280', textTransform:'uppercase' }}>{k}</div><div style={{ fontSize:13, fontWeight:600, color:'#111', marginTop:2 }}>{v}</div></div>
                ))}
                {detail.customer_feedback && (
                  <div style={{ gridColumn:'1/-1', marginTop:8 }}>
                    <div style={{ fontSize:11, fontWeight:700, color:'#6b7280', textTransform:'uppercase' }}>Feedback</div>
                    <div style={{ fontSize:13, color:'#374151', marginTop:4 }}>{detail.customer_feedback}</div>
                  </div>
                )}
                {detail.customer_sign_data && (
                  <div style={{ gridColumn:'1/-1', marginTop:8 }}>
                    <div style={{ fontSize:11, fontWeight:700, color:'#6b7280', textTransform:'uppercase' }}>Signature</div>
                    <img src={detail.customer_sign_data} alt="Customer signature" style={{ height:80, marginTop:4, border:'1px solid #d1fae5', borderRadius:8, background:'#fff' }} />
                  </div>
                )}
              </div>
            ) : <div style={{ color:'#9ca3af', fontSize:13 }}>No sign-off recorded yet</div>}
          </Section>
        )}

        {/* §277 — what the site taught us, for R&D's continuous-improvement register. */}
        <div style={CARD}>
          <RdInputsPanel
            commissioningId={detail.id}
            canAdd={!readOnly}
            hint="Points from commissioning for R&D: site problems, design or installation difficulties, what the customer asked for. R&D reviews each one."
          />
        </div>

        {showCreate && formDialog}

        {/* Sign-off Modal */}
        {showSignoff && (
          <>
            <div onClick={() => setShowSignoff(false)} style={{ position:'fixed', inset:0, background:'rgba(0,0,0,.4)', zIndex:900 }} />
            <div style={{ position:'fixed', top:'50%', left:'50%', transform:'translate(-50%,-50%)', background:'#fff', borderRadius:16, padding:28, width:440, zIndex:901 }}>
              <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:20 }}>
                <h2 style={{ fontSize:17, fontWeight:700, margin:0 }}>Customer Sign-Off</h2>
                <button onClick={() => setShowSignoff(false)} style={{ background:'none', border:'none', cursor:'pointer' }}><X size={18}/></button>
              </div>
              <div style={{ marginBottom:14 }}>
                <label style={LBL}>Customer Representative Name *</label>
                <input type="text" value={signoffForm.customer_sign_name} onChange={e => setSignoffForm(p=>({...p,customer_sign_name:e.target.value}))} style={INP} placeholder="Full name of authorized representative" />
              </div>
              <div style={{ marginBottom:14 }}>
                <label style={LBL}>Customer Rating (1-5)</label>
                <div style={{ display:'flex', gap:8 }}>
                  {[1,2,3,4,5].map(n => (
                    <button key={n} onClick={() => setSignoffForm(p=>({...p,customer_rating:n}))}
                      style={{ width:40, height:40, borderRadius:9999, border:`2px solid ${signoffForm.customer_rating>=n?'#6d28d9':'#e5e7eb'}`, background:signoffForm.customer_rating>=n?'#ede9fe':'#fff', fontSize:18, cursor:'pointer' }}>⭐</button>
                  ))}
                </div>
              </div>
              <div style={{ marginBottom:14 }}>
                <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                  <label style={LBL}>Customer Signature *</label>
                  <button type="button" onClick={clearSignature} style={{ background:'none', border:'none', color:'#6B3FDB', fontSize:11, fontWeight:700, cursor:'pointer' }}>Clear</button>
                </div>
                <canvas
                  ref={sigCanvasRef}
                  width={384} height={120}
                  style={{ width:'100%', height:120, border:'1px solid #e5e7eb', borderRadius:8, background:'#fafafa', touchAction:'none', cursor:'crosshair' }}
                  onMouseDown={sigStart} onMouseMove={sigMove} onMouseUp={sigEnd} onMouseLeave={sigEnd}
                  onTouchStart={sigStart} onTouchMove={sigMove} onTouchEnd={sigEnd}
                />
                <div style={{ fontSize:11, color:'#9ca3af', marginTop:4 }}>Sign above with mouse, stylus, or finger.</div>
              </div>
              <div style={{ marginBottom:20 }}>
                <label style={LBL}>Customer Feedback</label>
                <textarea value={signoffForm.customer_feedback} onChange={e => setSignoffForm(p=>({...p,customer_feedback:e.target.value}))} style={{ ...INP, height:80, resize:'vertical' }} placeholder="Any observations or comments..." />
              </div>
              <div style={{ background:'#ede9fe', borderRadius:8, padding:'10px 12px', fontSize:12, color:'#5b21b6', marginBottom:16 }}>
                ⚠ All mandatory checklist items must be completed before sign-off.
              </div>
              <div style={{ display:'flex', gap:8, justifyContent:'flex-end' }}>
                <button onClick={() => setShowSignoff(false)} style={{ padding:'8px 16px', border:'1px solid #e5e7eb', borderRadius:8, background:'#fff', cursor:'pointer', fontSize:13 }}>Cancel</button>
                <button onClick={doSignoff} style={BTN('#6d28d9')}>Confirm Sign-Off</button>
              </div>
            </div>
          </>
        )}
      </div>
    );
  }

  const counts = Object.fromEntries(STATUSES.map(([k]) => [k, workflows.filter(w => w.status === k).length]));
  const body = (
    <>
      {embedded && !readOnly && (
        <div style={{ display:'flex', justifyContent:'flex-end', marginBottom:12 }}>
          <button className="pulse-btn-primary" onClick={openCreate} style={{ display:'inline-flex', alignItems:'center', gap:6 }}><Plus size={14}/>New commissioning</button>
        </div>
      )}
      <StatBand>
        {STATUSES.slice(0, 4).map(([k, l], i) => (
          <Stat key={k} label={l} value={loading ? '…' : counts[k]} index={i} onClick={() => setFStatus(fStatus === k ? '' : k)} />
        ))}
      </StatBand>
      <div style={{ height: 14 }} />

      <ListFilters search={q} onSearch={setQ} placeholder="Search number, customer, site, engineer, order…" noun="job"
        shown={workflows.length} total={workflows.length} onClear={clearFilters}
        selects={[
          { key:'status', label:'Status', allLabel:'Any status', value:fStatus, onChange:setFStatus, options:STATUSES.map(([value, label]) => ({ value, label })) },
          { key:'account', label:'Customer', allLabel:'All customers', value:fAccount, onChange:setFAccount, width:180,
            options:(lists.customers || []).map(c => ({ value:String(c.id), label:c.name })) },
        ]}>
        <label style={{ fontSize:12, color:'#6b7280', display:'inline-flex', alignItems:'center', gap:4 }}>From
          <input type="date" value={fFrom} onChange={e => setFFrom(e.target.value)} style={{ ...INP, width:140, padding:'6px 8px' }} /></label>
        <label style={{ fontSize:12, color:'#6b7280', display:'inline-flex', alignItems:'center', gap:4 }}>To
          <input type="date" value={fTo} onChange={e => setFTo(e.target.value)} style={{ ...INP, width:140, padding:'6px 8px' }} /></label>
      </ListFilters>

      <div style={{ ...CARD, padding:0, overflow:'auto' }}>
        <table style={{ width:'100%', borderCollapse:'collapse', fontSize:13 }}>
          <thead>
            <tr style={{ background:'#f9fafb' }}>
              {['Job #','Customer','Order / project','Site','Engineer','Scheduled','Status','Checklist','Cost'].map(h => (
                <th key={h} style={{ padding:'10px 12px', textAlign:'left', fontSize:11, fontWeight:700, color:'#6b7280', textTransform:'uppercase', whiteSpace:'nowrap' }}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {workflows.map(w => {
              const pct = w.checklist_total ? Math.round((w.checklist_done / w.checklist_total) * 100) : 0;
              const cost = (Number(w.commissioning_cost) || 0) + (Number(w.travel_cost) || 0);
              return (
                <tr key={w.id} style={{ borderTop:'1px solid #f3f4f6' }} {...rowOpen(() => loadDetail(w.id))}>
                  <td style={{ padding:'10px 12px', fontWeight:700, color:'#6B3FDB', whiteSpace:'nowrap' }}>{w.workflow_number}</td>
                  <td style={{ padding:'10px 12px', fontWeight:600, color:'#111' }}>{w.customer_display || w.customer_name || '—'}</td>
                  <td style={{ padding:'10px 12px', color:'#374151' }}>{[w.order_number, w.project_code].filter(Boolean).join(' · ') || '—'}</td>
                  <td style={{ padding:'10px 12px', color:'#6b7280' }}>{w.site_name || '—'}</td>
                  <td style={{ padding:'10px 12px', color:'#374151' }}>{w.engineer_display || w.engineer_name || '—'}</td>
                  <td style={{ padding:'10px 12px', color:'#6b7280', whiteSpace:'nowrap' }}>{fmtDate(w.scheduled_date)}</td>
                  <td style={{ padding:'10px 12px' }}>
                    <span style={{ background:STATUS_COLOR[w.status]||'#f3f4f6', color:STATUS_TEXT[w.status]||'#374151', padding:'2px 8px', borderRadius:9999, fontSize:11, fontWeight:700, textTransform:'capitalize', whiteSpace:'nowrap' }}>
                      {w.status?.replace('_',' ')}
                    </span>
                  </td>
                  <td style={{ padding:'10px 12px' }}>
                    <div style={{ display:'flex', alignItems:'center', gap:8 }}>
                      <div style={{ flex:1, height:6, background:'#e9e4ff', borderRadius:9999, overflow:'hidden', minWidth:60 }}>
                        <div style={{ height:'100%', width:`${pct}%`, background:'#6B3FDB', borderRadius:9999 }} />
                      </div>
                      <span style={{ fontSize:11, color:'#6b7280' }}>{w.checklist_done ?? 0}/{w.checklist_total ?? 0}</span>
                      {w.certificate_issued && <Award size={14} color="#6d28d9" aria-label="Certificate issued"/>}
                      {w.warranty_activated && <Shield size={14} color="#059669" aria-label="Warranty active"/>}
                    </div>
                  </td>
                  <td style={{ padding:'10px 12px', color:'#374151', whiteSpace:'nowrap' }}>{cost ? money(cost) : '—'}</td>
                </tr>
              );
            })}
            {!workflows.length && (
              <tr><td colSpan={9} style={{ textAlign:'center', padding:60, color:'#9ca3af' }}>{loading ? 'Loading…' : (q || fStatus || fAccount || fFrom || fTo) ? 'No commissioning job matches these filters.' : 'No commissioning jobs yet.'}</td></tr>
            )}
          </tbody>
        </table>
      </div>
      {formDialog}
    </>
  );

  if (embedded) return body;
  return (
    <PageShell dock={
      <PageHero
        icon={CheckSquare}
        eyebrow="Service Desk"
        title="Commissioning"
        subtitle="GPS check-in → checklist → readings → punch points → sign-off → certificate → warranty"
        actions={!readOnly ? <button className="plh-cta" onClick={openCreate}><Plus size={14}/>New commissioning</button> : null}
      />
    }>
      {body}
    </PageShell>
  );

  function FormDialog() {
    const editing = showCreate === 'edit';
    const certified = editing && detail?.certificate_issued;
    const F = (k, l, t = 'text', span) => (
      <div key={k} style={{ gridColumn: span ? '1/-1' : 'auto' }}>
        <label style={LBL} htmlFor={`cw-${k}`}>{l}</label>
        <input id={`cw-${k}`} type={t} min={t === 'number' ? 0 : undefined} step={t === 'number' ? '0.01' : undefined}
          value={form[k]} onChange={e => setForm(p => ({ ...p, [k]: e.target.value }))} style={INP} />
      </div>
    );
    return (
      <>
        <div onClick={() => setShowCreate(false)} style={{ position:'fixed', inset:0, background:'rgba(0,0,0,.4)', zIndex:900 }} />
        <div role="dialog" aria-modal="true" aria-label={editing ? 'Edit commissioning job' : 'New commissioning job'}
          style={{ position:'fixed', top:'50%', left:'50%', transform:'translate(-50%,-50%)', background:'#fff', borderRadius:16, padding:28, width:620, maxWidth:'calc(100vw - 32px)', zIndex:901, maxHeight:'90vh', overflowY:'auto' }}>
          <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:20 }}>
            <h2 style={{ fontSize:17, fontWeight:700, margin:0 }}>{editing ? `Edit ${detail?.workflow_number}` : 'New commissioning job'}</h2>
            <button onClick={() => setShowCreate(false)} aria-label="Close" style={{ background:'none', border:'none', cursor:'pointer' }}><X size={18}/></button>
          </div>
          {certified ? (
            <div style={{ fontSize:12, color:'#6b7280', marginBottom:14 }}>The certificate is issued, so only the costs can change now.</div>
          ) : (
            <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:14 }}>
              <div><label style={LBL} htmlFor="cw-so">Sales order</label>
                <PickSelect id="cw-so" lists={lists} type="sales_orders" value={form.sales_order_id} onChange={pickOrder} style={INP} /></div>
              <div><label style={LBL} htmlFor="cw-prj">Project</label>
                <PickSelect id="cw-prj" lists={lists} type="projects" value={form.project_id} onChange={pickProject} style={INP} /></div>
              <div><label style={LBL} htmlFor="cw-acc">Customer *</label>
                <PickSelect id="cw-acc" lists={lists} type="customers" value={form.account_id} onChange={v => setForm(p => ({ ...p, account_id: v }))} style={INP} /></div>
              <div><label style={LBL} htmlFor="cw-eng">Engineer</label>
                <PickSelect id="cw-eng" lists={lists} type="engineers" value={form.engineer_id} onChange={v => setForm(p => ({ ...p, engineer_id: v }))} style={INP} /></div>
              {!form.account_id && F('customer_name', 'Customer name (not in the customer list)', 'text', true)}
              {F('site_name', 'Site name')}
              {F('scheduled_date', 'Scheduled date *', 'date')}
              {F('site_address', 'Site address', 'text', true)}
              {F('fat_reference', 'FAT reference')}
              {F('sat_reference', 'SAT reference')}
            </div>
          )}
          <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:14, marginTop:14 }}>
            {F('commissioning_cost', 'Commissioning cost (₹)', 'number')}
            {F('travel_cost', 'Travel cost (₹)', 'number')}
          </div>
          {!certified && (
            <div style={{ marginTop:14, marginBottom:16 }}>
              <label style={LBL} htmlFor="cw-notes">Notes</label>
              <textarea id="cw-notes" value={form.notes} onChange={e => setForm(p=>({...p,notes:e.target.value}))} style={{ ...INP, height:60, resize:'vertical' }} placeholder="Special instructions or notes..." />
            </div>
          )}
          {!editing && (
            <div style={{ fontSize:12, color:'#6b7280', marginBottom:16, background:'#f0fdf4', padding:'10px 12px', borderRadius:8 }}>
              ✓ The standard commissioning checklist and parameter readings are added automatically. Costs roll up into the project's cost.
            </div>
          )}
          <div style={{ display:'flex', gap:8, justifyContent:'flex-end', marginTop:16 }}>
            <button onClick={() => setShowCreate(false)} style={{ padding:'8px 16px', border:'1px solid #e5e7eb', borderRadius:8, background:'#fff', cursor:'pointer', fontSize:13 }}>Cancel</button>
            <button onClick={saveWorkflow} disabled={saving} style={{ ...BTN(), opacity: saving ? .6 : 1 }}>{saving ? 'Saving…' : editing ? 'Save changes' : 'Create job'}</button>
          </div>
        </div>
      </>
    );
  }
}
