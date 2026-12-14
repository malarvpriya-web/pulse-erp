import { useState, useEffect } from 'react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { ChevronLeft, ChevronRight, Plus, X, Calendar, Clock, ShoppingCart } from 'lucide-react';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import { PageHero, PageShell } from '@/components/pulse-ui';

const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const DAYS   = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

// The calendar draws the one activity log (crm_activities, 7 Dec 26), so it
// also shows what was logged in CRM → Activities; types outside this list are
// grouped under "Other" and keep their own label.
const EVENT_TYPES = ['follow_up','demo','meeting','call','proposal'];
const TYPE_LABEL  = { follow_up:'Follow-up', demo:'Demo', meeting:'Meeting', call:'Call', proposal:'Proposal' };
const TYPE_COLOR  = {
  follow_up: '#6366f1',
  demo:      '#10b981',
  meeting:   '#7c5cf0',
  call:      '#3b82f6',
  proposal:  '#ef4444',
};

const VIEWS = ['Month','Week','Day'];

const EMPTY_FORM = { title:'', type:'meeting', start_date:'', start_time:'09:00', end_time:'10:00', all_day:false, notes:'', account_id:'', opportunity_id:'' };
const asList = (d) => (Array.isArray(d) ? d : Array.isArray(d?.data) ? d.data : Array.isArray(d?.accounts) ? d.accounts : Array.isArray(d?.opportunities) ? d.opportunities : Array.isArray(d?.rows) ? d.rows : []);

function fmtTime(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleTimeString('en-IN', { hour:'2-digit', minute:'2-digit', hour12:true });
}

// start_at is a TIMESTAMPTZ, so it reaches the browser as UTC: an event saved
// for 5 Apr 00:00 IST arrives as "2027-04-04T18:30:00.000Z". Slicing that
// string filed every all-day event — and anything before 05:30 IST — under the
// PREVIOUS day's cell. The grid's day numbers are local, so the key must be too.
function dayKey(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

// An all-day event carries a midnight start it was never given; printing
// "12:00 am" beside it states a time the user did not pick.
function fmtWhen(ev) {
  if (!ev) return '';
  if (ev.all_day) return 'All day';
  return fmtTime(ev.start_at) + (ev.end_at ? ` — ${fmtTime(ev.end_at)}` : '');
}

export default function SalesCalendar() {
  const toast  = useToast();
  const now    = new Date();
  const [year,    setYear]    = useState(now.getFullYear());
  const [month,   setMonth]   = useState(now.getMonth());
  const [view,    setView]    = useState('Month');
  const [typeFilter, setTypeFilter] = useState('all');
  const [events,  setEvents]  = useState([]);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState(null);   // { day, events }
  const [detail,  setDetail]  = useState(null);     // single event for edit/delete
  const [showAdd, setShowAdd] = useState(false);
  const [form,    setForm]    = useState(EMPTY_FORM);
  // Customer / deal the event is about (9 Dec 26) — the same activity then
  // shows on the customer's and the deal's history.
  const [accounts, setAccounts] = useState([]);
  const [opps,     setOpps]     = useState([]);
  useEffect(() => {
    Promise.allSettled([api.get('/crm/accounts'), api.get('/crm/opportunities')]).then(([a, o]) => {
      if (a.status === 'fulfilled') setAccounts(asList(a.value.data));
      if (o.status === 'fulfilled') setOpps(asList(o.value.data));
    });
  }, []);
  const [saving,  setSaving]  = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [pendingHandleDelete, setPendingHandleDelete] = useState(null);
  const [editId, setEditId] = useState(null);   // event being edited (PATCH); null = new
  // Local date / time of a stored instant — start_at is TIMESTAMPTZ (see dayKey).
  const localDate = v => new Date(v).toLocaleDateString('en-CA');
  const localTime = v => { const d = new Date(v); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const openEdit = (ev) => {
    setForm({ ...EMPTY_FORM, title: ev.title || '', type: ev.type || 'meeting', all_day: !!ev.all_day,
      start_date: localDate(ev.start_at), start_time: ev.all_day ? EMPTY_FORM.start_time : localTime(ev.start_at),
      end_time: ev.end_at ? localTime(ev.end_at) : EMPTY_FORM.end_time, notes: ev.notes || '',
      account_id: ev.account_id ? String(ev.account_id) : '', opportunity_id: ev.opportunity_id ? String(ev.opportunity_id) : '' });
    setEditId(ev.id); setDetail(null); setShowAdd(true);
  };

  function load() {
    setLoading(true);
    api.get('/sales/calendar/events', { params: { month: month + 1, year } })
      .then(r => setEvents(Array.isArray(r.data) ? r.data : []))
      .catch(() => setEvents([]))
      .finally(() => setLoading(false));
  }

  useEffect(() => { load(); }, [year, month]); // eslint-disable-line react-hooks/exhaustive-deps

  const prev = () => { if (month === 0) { setMonth(11); setYear(y => y - 1); } else setMonth(m => m - 1); };
  const next = () => { if (month === 11) { setMonth(0); setYear(y => y + 1); } else setMonth(m => m + 1); };

  // The month itself is the period filter (prev/next); this narrows by type.
  const visibleEvents = typeFilter === 'all'
    ? events
    : typeFilter === 'other'
      ? events.filter(e => !EVENT_TYPES.includes(e.type || 'meeting'))
      : events.filter(e => (e.type || 'meeting') === typeFilter);

  const eventsOnDay = day => {
    const d = `${year}-${String(month + 1).padStart(2,'0')}-${String(day).padStart(2,'0')}`;
    return visibleEvents.filter(e => dayKey(e.start_at) === d);
  };

  async function handleSave(e) {
    e.preventDefault();
    if (!form.title.trim() || !form.start_date) return;
    setSaving(true);
    try {
      const start_at = form.all_day
        ? `${form.start_date}T00:00:00`
        : `${form.start_date}T${form.start_time}:00`;
      const end_at = form.all_day
        ? null
        : `${form.start_date}T${form.end_time}:00`;
      const body = { title: form.title, type: form.type, start_at, end_at, all_day: form.all_day, notes: form.notes || null,
        account_id: form.account_id || null, opportunity_id: form.opportunity_id || null };
      if (editId) await api.patch(`/sales/calendar/events/${editId}`, body);
      else await api.post('/sales/calendar/events', body);
      toast.success(editId ? 'Event updated' : 'Event added');
      setShowAdd(false);
      setEditId(null);
      setForm(EMPTY_FORM);
      load();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to save event');
    } finally { setSaving(false); }
  }

  async function handleDelete() {
    if (!pendingHandleDelete) return;
    const id = pendingHandleDelete;
    setPendingHandleDelete(null);
    setDeleting(true);
    try {
      await api.delete(`/sales/calendar/events/${id}`);
      toast.success('Event deleted');
      setDetail(null);
      setSelected(null);
      load();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to delete event');
    } finally { setDeleting(false); }
  }

  const firstDay    = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const cells = [];
  for (let i = 0; i < firstDay; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(d);

  return (
    <PageShell dock={
      <PageHero
        icon={ShoppingCart}
        eyebrow="Sales"
        title="Sales Calendar"
        // The month label was lost when this page moved to the hero kit, leaving
        // prev/next arrows with nothing to say which month they were moving
        // through. It is the one piece of state a calendar header must show.
        subtitle={`${MONTHS[month]} ${year}`}
        actions={<>
          {VIEWS.map(v => (
              <button className="plh-cta plh-cta--ghost" key={v} onClick={() => setView(v)}>
                {v}
              </button>
            ))}
          <button className="plh-cta plh-cta--ghost" onClick={prev}><ChevronLeft size={16}/></button>
          <button className="plh-cta plh-cta--ghost" onClick={next}><ChevronRight size={16}/></button>
          <button className="plh-cta" onClick={() => { setEditId(null); setForm(EMPTY_FORM); setShowAdd(true); }}>
            <Plus size={14}/> Add Event
          </button>
        </>}
      />
    }>

      <ConfirmDialog
        open={!!pendingHandleDelete}
        title="Delete Event"
        message="Delete this event?"
        confirmLabel="Delete"
        variant="danger"
        onConfirm={handleDelete}
        onCancel={() => setPendingHandleDelete(null)}
      />


      <div style={{ fontSize:12, color:'#6b7280', marginBottom:8 }}>
        Shows everything logged in CRM → Activities too — one activity log, two views.
      </div>
      {/* Type filter — doubles as the colour legend */}
      <div style={{ display:'flex', gap:8, marginBottom:14, flexWrap:'wrap' }}>
        {[{ key:'all', label:'All' }, ...EVENT_TYPES.map(t => ({ key:t, label:TYPE_LABEL[t] })),
          ...(events.some(e => !EVENT_TYPES.includes(e.type || 'meeting')) ? [{ key:'other', label:'Other' }] : [])].map(({ key, label }) => {
          const on    = typeFilter === key;
          const count = key === 'all' ? events.length
            : key === 'other' ? events.filter(e => !EVENT_TYPES.includes(e.type || 'meeting')).length
            : events.filter(e => (e.type || 'meeting') === key).length;
          return (
            <button key={key} onClick={() => setTypeFilter(key)}
              style={{
                display:'inline-flex', alignItems:'center', gap:6, padding:'6px 13px',
                border:'none', borderRadius:20, fontSize:12, fontWeight:600, cursor:'pointer',
                background: on ? '#6B3FDB' : '#f3f4f6',
                color:      on ? '#fff'    : '#374151',
              }}>
              {key !== 'all' && (
                <span style={{ width:9, height:9, borderRadius:2, background:TYPE_COLOR[key], flexShrink:0 }}/>
              )}
              {label}<span style={{ fontWeight:700, opacity:0.75 }}>{count}</span>
            </button>
          );
        })}
      </div>

      {loading ? (
        <div style={{ textAlign:'center', padding:60, color:'#9ca3af' }}>Loading...</div>
      ) : view === 'Month' ? (
        <div style={{ background:'#fff', borderRadius:12, border:'1px solid #f0f0f4', overflow:'hidden' }}>
          <div style={{ display:'grid', gridTemplateColumns:'repeat(7,1fr)' }}>
            {DAYS.map(d => (
              <div key={d} style={{ padding:'10px 8px', textAlign:'center', fontWeight:600, color:'#9ca3af', fontSize:12, borderBottom:'1px solid #f0f0f4', background:'#f9fafb' }}>{d}</div>
            ))}
            {cells.map((day, i) => {
              const dayEvents = day ? eventsOnDay(day) : [];
              const isToday   = day && year === now.getFullYear() && month === now.getMonth() && day === now.getDate();
              return (
                <div key={i}
                  style={{ minHeight:90, padding:6, border:'1px solid #f0f0f4', background: isToday ? '#f5f3ff' : '#fff', cursor: day ? 'pointer' : 'default' }}
                  onClick={() => day && dayEvents.length > 0 && setSelected({ day, events: dayEvents })}>
                  {day && (
                    <>
                      <span style={{ fontSize:12, fontWeight: isToday ? 700 : 400, color: isToday ? '#6B3FDB' : '#374151', display:'block', marginBottom:3 }}>{day}</span>
                      {dayEvents.slice(0, 3).map((ev, ei) => {
                        const c = TYPE_COLOR[ev.type] || '#6366f1';
                        return (
                          <div key={ei}
                            style={{ background: c + '20', color: c, fontSize:10, fontWeight:600, padding:'2px 5px', borderRadius:3, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap', marginBottom:2 }}
                            onClick={e => { e.stopPropagation(); setDetail(ev); }}>
                            {ev.title}
                          </div>
                        );
                      })}
                      {dayEvents.length > 3 && <div style={{ fontSize:9, color:'#9ca3af', marginTop:1 }}>+{dayEvents.length - 3} more</div>}
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        /* Week / Day view — simplified event list */
        <div style={{ background:'#fff', borderRadius:12, border:'1px solid #f0f0f4', padding:24 }}>
          <p style={{ color:'#6b7280', fontSize:13, margin:'0 0 16px' }}>{view} view — {visibleEvents.length} events this month</p>
          {visibleEvents.length === 0 ? (
            <div style={{ textAlign:'center', padding:40, color:'#9ca3af' }}>
              <Calendar size={36} color="#d1d5db" style={{ marginBottom:12 }}/>
              <p>No events for {MONTHS[month]} {year}. Click "+ Add Event" to create one.</p>
            </div>
          ) : (
            <div style={{ display:'flex', flexDirection:'column', gap:8 }}>
              {visibleEvents.map(ev => {
                const c = TYPE_COLOR[ev.type] || '#6366f1';
                return (
                  <div key={ev.id}
                    style={{ display:'flex', alignItems:'center', gap:12, padding:'10px 14px', borderRadius:8, border:`1px solid ${c}30`, background: c + '08', cursor:'pointer' }}
                    onClick={() => setDetail(ev)}>
                    <div style={{ width:4, height:36, borderRadius:2, background:c, flexShrink:0 }}/>
                    <div style={{ flex:1, minWidth:0 }}>
                      <p style={{ fontSize:13, fontWeight:600, color:'#1f2937', margin:0 }}>{ev.title}</p>
                      <p style={{ fontSize:11, color:'#6b7280', margin:'2px 0 0' }}>
                        <Clock size={10} style={{ marginRight:3 }}/>{fmtWhen(ev)}
                      </p>
                    </div>
                    <span style={{ background: c + '20', color:c, padding:'2px 8px', borderRadius:20, fontSize:10, fontWeight:700 }}>{TYPE_LABEL[ev.type] || ev.type}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Day events popover */}
      {selected && (
        <div style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.4)', zIndex:1000, display:'flex', alignItems:'center', justifyContent:'center' }}
          onClick={() => setSelected(null)}>
          <div style={{ background:'#fff', borderRadius:12, padding:24, width:380, maxHeight:'80vh', overflowY:'auto', boxShadow:'0 20px 60px rgba(0,0,0,.2)' }}
            onClick={e => e.stopPropagation()}>
            <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:16 }}>
              <h3 style={{ fontSize:15, fontWeight:700, color:'#1f2937', margin:0 }}>{MONTHS[month]} {selected.day} — {selected.events.length} event{selected.events.length > 1 ? 's' : ''}</h3>
              <button onClick={() => setSelected(null)} style={{ background:'none', border:'none', cursor:'pointer', color:'#9ca3af' }}><X size={18}/></button>
            </div>
            {selected.events.map((ev, i) => {
              const c = TYPE_COLOR[ev.type] || '#6366f1';
              return (
                <div key={i} style={{ padding:'10px 0', borderBottom:'1px solid #f0f0f4', cursor:'pointer' }}
                  onClick={() => { setDetail(ev); setSelected(null); }}>
                  <div style={{ display:'flex', justifyContent:'space-between', alignItems:'flex-start' }}>
                    <p style={{ fontSize:13, fontWeight:600, color:'#1f2937', margin:0 }}>{ev.title}</p>
                    <span style={{ background: c + '20', color:c, padding:'2px 7px', borderRadius:20, fontSize:10, fontWeight:700 }}>{TYPE_LABEL[ev.type] || ev.type}</span>
                  </div>
                  {ev.start_at && <p style={{ fontSize:11, color:'#9ca3af', margin:'3px 0 0' }}>{fmtWhen(ev)}</p>}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Event detail / edit / delete */}
      {detail && (
        <div style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.4)', zIndex:1001, display:'flex', alignItems:'center', justifyContent:'center' }}
          onClick={() => setDetail(null)}>
          <div style={{ background:'#fff', borderRadius:12, padding:24, width:400, boxShadow:'0 20px 60px rgba(0,0,0,.2)' }}
            onClick={e => e.stopPropagation()}>
            <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:16 }}>
              <h3 style={{ fontSize:15, fontWeight:700, color:'#1f2937', margin:0 }}>Event Detail</h3>
              <button onClick={() => setDetail(null)} style={{ background:'none', border:'none', cursor:'pointer', color:'#9ca3af' }}><X size={18}/></button>
            </div>
            {(() => {
              const c = TYPE_COLOR[detail.type] || '#6366f1';
              return (
                <>
                  <div style={{ display:'flex', alignItems:'center', gap:10, marginBottom:14 }}>
                    <div style={{ width:8, height:8, borderRadius:50, background:c }}/>
                    <p style={{ fontSize:15, fontWeight:700, color:'#1f2937', margin:0 }}>{detail.title}</p>
                    <span style={{ background: c + '20', color:c, padding:'2px 8px', borderRadius:20, fontSize:11, fontWeight:700, marginLeft:'auto' }}>{TYPE_LABEL[detail.type] || detail.type}</span>
                  </div>
                  <p style={{ fontSize:12, color:'#6b7280', margin:'0 0 6px' }}>
                    <strong>{detail.all_day ? 'When:' : 'Start:'}</strong> {detail.all_day
                      ? `${new Date(detail.start_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' })} — All day`
                      : new Date(detail.start_at).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit' })}
                  </p>
                  {!detail.all_day && detail.end_at && <p style={{ fontSize:12, color:'#6b7280', margin:'0 0 6px' }}>
                    <strong>End:</strong> {new Date(detail.end_at).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit' })}
                  </p>}
                  {(detail.account_name || detail.opportunity_name) && <p style={{ fontSize:12, color:'#6b7280', margin:'0 0 6px' }}>
                    {detail.account_name && <><strong>Customer:</strong> {detail.account_name}{detail.opportunity_name ? ' · ' : ''}</>}
                    {detail.opportunity_name && <><strong>Deal:</strong> {[detail.opportunity_number, detail.opportunity_name].filter(Boolean).join(' ')}</>}
                  </p>}
                  {detail.notes && <p style={{ fontSize:12, color:'#374151', margin:'10px 0 0', padding:'10px', background:'#f9fafb', borderRadius:8 }}>{detail.notes}</p>}
                  <div style={{ display:'flex', gap:10, justifyContent:'flex-end', marginTop:20 }}>
                    <button onClick={() => setDetail(null)} style={{ padding:'8px 16px', border:'1px solid #e5e7eb', borderRadius:8, background:'#fff', cursor:'pointer', fontSize:13 }}>Close</button>
                    <button onClick={() => openEdit(detail)} style={{ padding:'8px 16px', border:'1px solid #e5e7eb', borderRadius:8, background:'#fff', cursor:'pointer', fontSize:13, color:'#6B3FDB', fontWeight:600 }}>Edit</button>
                    <button onClick={() => setPendingHandleDelete(detail.id)} disabled={deleting}
                      style={{ padding:'8px 16px', background:'#ef4444', color:'#fff', border:'none', borderRadius:8, cursor:'pointer', fontSize:13, fontWeight:600, opacity: deleting ? 0.6 : 1 }}>
                      {deleting ? 'Deleting...' : 'Delete'}
                    </button>
                  </div>
                </>
              );
            })()}
          </div>
        </div>
      )}

      {/* Add Event modal */}
      {showAdd && (
        <div style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.45)', zIndex:1002, display:'flex', alignItems:'center', justifyContent:'center' }}>
          <div style={{ background:'#fff', borderRadius:16, padding:28, width:440, boxShadow:'0 8px 32px rgba(0,0,0,.18)' }}>
            <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:20 }}>
              <h3 style={{ margin:0, fontSize:16, fontWeight:700, color:'#1f2937' }}>{editId ? 'Edit Event' : 'New Event'}</h3>
              <button onClick={() => { setShowAdd(false); setEditId(null); }} style={{ background:'none', border:'none', cursor:'pointer', color:'#6b7280' }}><X size={18}/></button>
            </div>
            <form onSubmit={handleSave} style={{ display:'flex', flexDirection:'column', gap:14 }}>
              <div>
                <label style={{ fontSize:12, fontWeight:600, color:'#374151', display:'block', marginBottom:4 }}>Title *</label>
                <input required value={form.title} onChange={e => setForm(f => ({...f, title: e.target.value}))}
                  placeholder="e.g. Demo call with Acme Corp"
                  style={{ width:'100%', padding:'8px 12px', border:'1px solid #e5e7eb', borderRadius:8, fontSize:13, outline:'none', boxSizing:'border-box' }}/>
              </div>
              <div>
                <label style={{ fontSize:12, fontWeight:600, color:'#374151', display:'block', marginBottom:4 }}>Type</label>
                <select value={form.type} onChange={e => setForm(f => ({...f, type: e.target.value}))}
                  style={{ width:'100%', padding:'8px 12px', border:'1px solid #e5e7eb', borderRadius:8, fontSize:13, outline:'none', background:'#fff', boxSizing:'border-box' }}>
                  {EVENT_TYPES.map(t => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
                  {form.type && !EVENT_TYPES.includes(form.type) && <option value={form.type}>{form.type}</option>}
                </select>
              </div>
              <div>
                <label style={{ fontSize:12, fontWeight:600, color:'#374151', display:'block', marginBottom:4 }}>Date *</label>
                <input required type="date" value={form.start_date} onChange={e => setForm(f => ({...f, start_date: e.target.value}))}
                  style={{ width:'100%', padding:'8px 12px', border:'1px solid #e5e7eb', borderRadius:8, fontSize:13, outline:'none', boxSizing:'border-box' }}/>
              </div>
              <div style={{ display:'flex', alignItems:'center', gap:8 }}>
                <input type="checkbox" id="allday" checked={form.all_day} onChange={e => setForm(f => ({...f, all_day: e.target.checked}))}/>
                <label htmlFor="allday" style={{ fontSize:13, color:'#374151', cursor:'pointer' }}>All day</label>
              </div>
              {!form.all_day && (
                <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:10 }}>
                  <div>
                    <label style={{ fontSize:12, fontWeight:600, color:'#374151', display:'block', marginBottom:4 }}>Start time</label>
                    <input type="time" value={form.start_time} onChange={e => setForm(f => ({...f, start_time: e.target.value}))}
                      style={{ width:'100%', padding:'8px 12px', border:'1px solid #e5e7eb', borderRadius:8, fontSize:13, outline:'none', boxSizing:'border-box' }}/>
                  </div>
                  <div>
                    <label style={{ fontSize:12, fontWeight:600, color:'#374151', display:'block', marginBottom:4 }}>End time</label>
                    <input type="time" value={form.end_time} onChange={e => setForm(f => ({...f, end_time: e.target.value}))}
                      style={{ width:'100%', padding:'8px 12px', border:'1px solid #e5e7eb', borderRadius:8, fontSize:13, outline:'none', boxSizing:'border-box' }}/>
                  </div>
                </div>
              )}
              <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:10 }}>
                <div>
                  <label style={{ fontSize:12, fontWeight:600, color:'#374151', display:'block', marginBottom:4 }}>Customer</label>
                  <select value={form.account_id} onChange={e => setForm(f => ({...f, account_id: e.target.value}))}
                    style={{ width:'100%', padding:'8px 10px', border:'1px solid #e5e7eb', borderRadius:8, fontSize:13, background:'#fff', boxSizing:'border-box' }}>
                    <option value="">— None —</option>
                    {accounts.map(a => <option key={a.id} value={a.id}>{a.name || a.account_name}</option>)}
                  </select>
                </div>
                <div>
                  <label style={{ fontSize:12, fontWeight:600, color:'#374151', display:'block', marginBottom:4 }}>Deal</label>
                  <select value={form.opportunity_id} onChange={e => setForm(f => ({...f, opportunity_id: e.target.value}))}
                    style={{ width:'100%', padding:'8px 10px', border:'1px solid #e5e7eb', borderRadius:8, fontSize:13, background:'#fff', boxSizing:'border-box' }}>
                    <option value="">— None —</option>
                    {opps.map(o => <option key={o.id} value={o.id}>{[o.opportunity_number, o.opportunity_name].filter(Boolean).join(' · ')}</option>)}
                  </select>
                  <div style={{ fontSize:10, color:'#9ca3af', marginTop:2 }}>With only a deal picked, its customer is filled in.</div>
                </div>
              </div>
              <div>
                <label style={{ fontSize:12, fontWeight:600, color:'#374151', display:'block', marginBottom:4 }}>Notes</label>
                <textarea value={form.notes} onChange={e => setForm(f => ({...f, notes: e.target.value}))} rows={3}
                  placeholder="Optional notes..."
                  style={{ width:'100%', padding:'8px 12px', border:'1px solid #e5e7eb', borderRadius:8, fontSize:13, outline:'none', resize:'vertical', boxSizing:'border-box' }}/>
              </div>
              <div style={{ display:'flex', gap:10, justifyContent:'flex-end', marginTop:4 }}>
                <button type="button" onClick={() => setShowAdd(false)}
                  style={{ padding:'8px 18px', background:'#f5f5f5', border:'1px solid #e0e0e0', borderRadius:8, cursor:'pointer', fontSize:13 }}>Cancel</button>
                <button type="submit" disabled={saving}
                  style={{ padding:'8px 20px', background:'#6B3FDB', color:'#fff', border:'none', borderRadius:8, cursor: saving ? 'not-allowed' : 'pointer', fontWeight:600, fontSize:13, opacity: saving ? 0.7 : 1 }}>
                  {saving ? 'Saving...' : 'Save Event'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </PageShell>
  );
}
