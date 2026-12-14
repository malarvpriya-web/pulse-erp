import { useState, useEffect } from 'react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { FileText, Download, Search, Upload, Trash2, X, ShoppingCart, Pencil } from 'lucide-react';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import { PageHero, PageShell } from '@/components/pulse-ui';

const DOC_TYPES  = ['Proposal','Contract','Brochure','Presentation','Other'];
const ALL_TABS   = ['All', ...DOC_TYPES];
const TYPE_COLOR = { Proposal:'#6366f1', Contract:'#10b981', Brochure:'#7c5cf0', Presentation:'#ef4444', Other:'#6b7280' };

export default function SalesDocuments() {
  const toast = useToast();
  const [docs,       setDocs]       = useState([]);
  const [loading,    setLoading]    = useState(true);
  const [search,     setSearch]     = useState('');
  const [activeTab,  setActiveTab]  = useState('All');
  const [showUpload, setShowUpload] = useState(false);
  const [form,       setForm]       = useState({ name:'', type:'Other', customer_name:'', file_url:'' });
  const [saving,     setSaving]     = useState(false);
  const [pendingHandleDelete, setPendingHandleDelete] = useState(null);
  const [editId, setEditId] = useState(null);
  // A real file now (9 Dec 26 — only a typed link before), and the customer
  // picked from the customer list.
  const [file, setFile] = useState(null);
  const [customers, setCustomers] = useState([]);
  useEffect(() => {
    api.get('/finance/parties', { params: { type: 'customer' } })
      .then(r => setCustomers(Array.isArray(r.data) ? r.data : (r.data?.data || [])))
      .catch(() => {});
  }, []);
  const BLANK_DOC = { name:'', type:'Other', customer_name:'', file_url:'' };
  const openNew = () => { setEditId(null); setForm(BLANK_DOC); setFile(null); setShowUpload(true); };
  const openEdit = (d) => { setEditId(d.id); setForm({ name: d.name || '', type: d.type || 'Other', customer_name: d.customer_name || '', file_url: d.file_url || '' }); setFile(null); setShowUpload(true); };
  const isStored = (url) => String(url || '').startsWith('/api/files/');
  // Stored files need the login (GET /api/files/:name checks it), so they are
  // fetched with the token and opened from memory; an outside link opens as is.
  async function download(d) {
    if (!isStored(d.file_url)) { window.open(d.file_url, '_blank', 'noopener,noreferrer'); return; }
    try {
      const name = d.file_url.slice('/api/files/'.length);
      const res = await api.get(`/files/${encodeURIComponent(name)}`, { responseType: 'blob' });
      const url = URL.createObjectURL(res.data);
      const a = document.createElement('a'); a.href = url; a.download = name.replace(/^\d+[-_]/, '') || d.name; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (err) {
      toast.error(err.response?.status === 403 ? 'You do not have access to this file' : 'Could not download the file');
    }
  }

  function load() {
    setLoading(true);
    api.get('/sales/documents', { params:{ limit:200 } })
      .then(r => setDocs(Array.isArray(r.data) ? r.data : []))
      .catch(() => setDocs([]))
      .finally(() => setLoading(false));
  }
  useEffect(() => { load(); }, []);

  const filtered = docs.filter(d => {
    const matchType = activeTab === 'All' || (d.type || 'Other') === activeTab;
    const matchSearch = !search || [d.name, d.type, d.customer_name].some(v => (v||'').toLowerCase().includes(search.toLowerCase()));
    return matchType && matchSearch;
  });

  async function handleUpload(e) {
    e.preventDefault();
    if (!form.name.trim()) return;
    setSaving(true);
    try {
      const body = { ...form };
      if (isStored(body.file_url)) delete body.file_url;   // only an upload changes a stored file
      let saved;
      if (editId) {
        saved = (await api.put(`/sales/documents/${editId}`, body)).data;
      } else {
        saved = (await api.post('/sales/documents', body)).data;
      }
      if (file && saved?.id) {
        const fd = new FormData();
        fd.append('file', file);
        saved = (await api.post(`/sales/documents/${saved.id}/file`, fd, { headers: { 'Content-Type': 'multipart/form-data' } })).data;
      }
      if (editId) setDocs(prev => prev.map(d => (d.id === editId ? { ...d, ...saved } : d)));
      else setDocs(prev => [saved, ...prev]);
      setFile(null);
      setShowUpload(false);
      toast.success(editId ? 'Document updated' : 'Document added');
      setEditId(null);
      setForm(BLANK_DOC);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to save document');
    } finally { setSaving(false); }
  }

  async function handleDelete() {
    if (!pendingHandleDelete) return;
    const id = pendingHandleDelete;
    setPendingHandleDelete(null);
    try {
      await api.delete(`/sales/documents/${id}`);
      setDocs(prev => prev.filter(d => d.id !== id));
      toast.success('Document deleted');
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to delete document');
    }
  }

  return (
    <PageShell dock={
      <PageHero
        icon={ShoppingCart}
        eyebrow="Sales"
        title="Sales Documents"
        actions={<button className="plh-cta" onClick={openNew}>
          <Upload size={14}/> Upload Document
        </button>}
      />
    }>

      <ConfirmDialog
        open={!!pendingHandleDelete}
        title="Delete Document"
        message="Delete this document?"
        confirmLabel="Delete"
        variant="danger"
        onConfirm={handleDelete}
        onCancel={() => setPendingHandleDelete(null)}
      />


      {/* Type filter tabs */}
      <div style={{ display:'flex', gap:6, marginBottom:14, flexWrap:'wrap' }}>
        {ALL_TABS.map(tab => (
          <button key={tab} onClick={() => setActiveTab(tab)}
            style={{ padding:'5px 14px', borderRadius:20, fontSize:12, fontWeight:600, cursor:'pointer', border:'none',
              background: activeTab === tab ? '#6B3FDB' : '#f3f4f6',
              color:      activeTab === tab ? '#fff'    : '#374151' }}>
            {tab}
          </button>
        ))}
      </div>

      {/* Search */}
      <div style={{ position:'relative', marginBottom:14, maxWidth:320 }}>
        <Search size={14} style={{ position:'absolute', left:10, top:'50%', transform:'translateY(-50%)', color:'#9ca3af' }}/>
        <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search documents..."
          style={{ width:'100%', paddingLeft:32, paddingRight:12, paddingTop:8, paddingBottom:8, border:'1px solid #e5e7eb', borderRadius:8, fontSize:13, outline:'none', boxSizing:'border-box' }}/>
      </div>

      {loading ? (
        <div style={{ textAlign:'center', padding:40, color:'#9ca3af' }}>Loading...</div>
      ) : filtered.length === 0 ? (
        <div style={{ background:'#fff', borderRadius:12, padding:60, textAlign:'center', border:'1px solid #f0f0f4' }}>
          <FileText size={40} color="#d1d5db" style={{ marginBottom:12 }}/>
          <p style={{ color:'#9ca3af' }}>No documents found. Upload proposals, contracts, and more here.</p>
        </div>
      ) : (
        <div style={{ background:'#fff', borderRadius:12, border:'1px solid #f0f0f4', overflow:'hidden' }}>
          <table style={{ width:'100%', borderCollapse:'collapse', fontSize:13 }}>
            <thead>
              <tr style={{ background:'#f9fafb' }}>
                {['Document Name','Type','Customer','Size','Uploaded','Actions'].map(h => (
                  <th key={h} style={{ padding:'10px 16px', textAlign:'left', fontWeight:600, color:'#374151', borderBottom:'1px solid #f0f0f4' }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {filtered.map((d, i) => {
                const tc = TYPE_COLOR[d.type] || '#6b7280';
                return (
                  <tr key={d.id || i} style={{ borderBottom:'1px solid #f9fafb', background: i % 2 === 0 ? '#fff' : '#fafafa' }}>
                    <td style={{ padding:'10px 16px' }}>
                      <div style={{ display:'flex', alignItems:'center', gap:8 }}>
                        <FileText size={16} color={tc}/>
                        <span style={{ fontWeight:500, color:'#1f2937' }}>{d.name || '—'}</span>
                      </div>
                    </td>
                    <td style={{ padding:'10px 16px' }}>
                      <span style={{ background: tc + '18', color:tc, padding:'2px 8px', borderRadius:20, fontSize:11, fontWeight:600 }}>{d.type || 'Other'}</span>
                    </td>
                    <td style={{ padding:'10px 16px', color:'#6b7280' }}>{d.customer_name || '—'}</td>
                    <td style={{ padding:'10px 16px', color:'#9ca3af', fontSize:12 }}>{d.file_size ? `${(d.file_size / 1024).toFixed(0)} KB` : '—'}</td>
                    <td style={{ padding:'10px 16px', color:'#374151' }}>{(d.created_at || '').slice(0, 10)}</td>
                    <td style={{ padding:'10px 16px' }}>
                      <div style={{ display:'flex', alignItems:'center', gap:8 }}>
                        {d.file_url ? (
                          <button type="button" onClick={() => download(d)}
                            style={{ display:'flex', alignItems:'center', gap:4, padding:'5px 10px', background:'#ede9fe', color:'#6B3FDB', border:'none', borderRadius:6, cursor:'pointer', fontSize:12, fontWeight:600 }}>
                            <Download size={11}/> {isStored(d.file_url) ? 'Download' : 'Open link'}
                          </button>
                        ) : <span style={{ fontSize:11, color:'#9ca3af' }}>No file</span>}
                        <button onClick={() => openEdit(d)} title="Edit"
                          style={{ background:'#ede9fe', color:'#6B3FDB', border:'none', borderRadius:6, padding:'5px 8px', cursor:'pointer', display:'flex', alignItems:'center' }}>
                          <Pencil size={12}/>
                        </button>
                        <button onClick={() => setPendingHandleDelete(d.id)}
                          style={{ background:'#fee2e2', color:'#ef4444', border:'none', borderRadius:6, padding:'5px 8px', cursor:'pointer', display:'flex', alignItems:'center' }}>
                          <Trash2 size={12}/>
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {showUpload && (
        <div style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.45)', zIndex:1000, display:'flex', alignItems:'center', justifyContent:'center' }}>
          <div style={{ background:'#fff', borderRadius:16, padding:28, width:420, boxShadow:'0 8px 32px rgba(0,0,0,.18)' }}>
            <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:20 }}>
              <h3 style={{ margin:0, fontSize:16, fontWeight:700, color:'#1f2937' }}>{editId ? 'Edit Document' : 'Add Document'}</h3>
              <button onClick={() => setShowUpload(false)} style={{ background:'none', border:'none', cursor:'pointer', color:'#6b7280' }}><X size={18}/></button>
            </div>
            <form onSubmit={handleUpload} style={{ display:'flex', flexDirection:'column', gap:14 }}>
              <div>
                <label style={{ fontSize:12, fontWeight:600, color:'#374151', display:'block', marginBottom:4 }}>Document Name *</label>
                <input required value={form.name} onChange={e => setForm(f => ({...f, name: e.target.value}))}
                  placeholder="e.g. Client Proposal Q2"
                  style={{ width:'100%', padding:'8px 12px', border:'1px solid #e5e7eb', borderRadius:8, fontSize:13, outline:'none', boxSizing:'border-box' }}/>
              </div>
              <div>
                <label style={{ fontSize:12, fontWeight:600, color:'#374151', display:'block', marginBottom:4 }}>Type</label>
                <select value={form.type} onChange={e => setForm(f => ({...f, type: e.target.value}))}
                  style={{ width:'100%', padding:'8px 12px', border:'1px solid #e5e7eb', borderRadius:8, fontSize:13, outline:'none', background:'#fff', boxSizing:'border-box' }}>
                  {['Proposal','Contract','Brochure','Presentation','Other'].map(t => <option key={t} value={t}>{t}</option>)}
                </select>
              </div>
              <div>
                <label style={{ fontSize:12, fontWeight:600, color:'#374151', display:'block', marginBottom:4 }}>Customer</label>
                <select value={form.customer_name} onChange={e => setForm(f => ({...f, customer_name: e.target.value}))}
                  style={{ width:'100%', padding:'8px 12px', border:'1px solid #e5e7eb', borderRadius:8, fontSize:13, outline:'none', background:'#fff', boxSizing:'border-box' }}>
                  <option value="">— Not for one customer —</option>
                  {form.customer_name && !customers.some(c => c.name === form.customer_name) && <option value={form.customer_name}>{form.customer_name}</option>}
                  {customers.map(c => <option key={c.id} value={c.name}>{c.name}</option>)}
                </select>
              </div>
              <div>
                <label style={{ fontSize:12, fontWeight:600, color:'#374151', display:'block', marginBottom:4 }}>File</label>
                <input type="file" accept=".pdf,.png,.jpg,.jpeg,.webp,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.csv"
                  onChange={e => setFile(e.target.files?.[0] || null)} style={{ fontSize:12 }}/>
                <div style={{ fontSize:11, color:'#9ca3af', marginTop:4 }}>
                  PDF, image, Word, Excel, PowerPoint or CSV, up to 15 MB.
                  {editId && isStored(form.file_url) && !file ? ' A file is attached — choose another to replace it.' : ''}
                </div>
                {!isStored(form.file_url) && (
                  <input value={form.file_url} onChange={e => setForm(f => ({...f, file_url: e.target.value}))}
                    placeholder="…or a link (https://)"
                    style={{ width:'100%', marginTop:8, padding:'8px 12px', border:'1px solid #e5e7eb', borderRadius:8, fontSize:13, outline:'none', boxSizing:'border-box' }}/>
                )}
              </div>
              <div style={{ display:'flex', gap:10, justifyContent:'flex-end', marginTop:4 }}>
                <button type="button" onClick={() => setShowUpload(false)}
                  style={{ padding:'8px 18px', background:'#f5f5f5', border:'1px solid #e0e0e0', borderRadius:8, cursor:'pointer', fontSize:13 }}>Cancel</button>
                <button type="submit" disabled={saving}
                  style={{ padding:'8px 20px', background:'#6B3FDB', color:'#fff', border:'none', borderRadius:8, cursor: saving ? 'not-allowed' : 'pointer', fontWeight:600, fontSize:13, opacity: saving ? 0.7 : 1 }}>
                  {saving ? 'Saving...' : 'Save'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </PageShell>
  );
}
