import { useState, useEffect } from 'react';
import { Plus, CheckCircle, X, AlertCircle, RefreshCw, IndianRupee, TrendingUp, Upload, Edit2, Trash2 } from 'lucide-react';
import { useAuth } from '@/context/AuthContext';
import api from '@/services/api/client';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import { PageHero, PageShell, RecordDialog, rowOpen } from '@/components/pulse-ui';
import ListFilters, { matchesSearch, optionsFrom, fmtDate, apiError, humanize } from '../components/ListFilters';

const STATUS_LABEL = { draft: 'Draft', submitted: 'Waiting for approval', approved: 'Approved — with Finance', rejected: 'Rejected / withdrawn', processed: 'In payroll' };
const BLANK_BAND = { band_name: '', rating_from: '', rating_to: '', increment_pct_min: '', increment_pct_max: '', increment_pct_default: '' };

const STATUS_COLOR = {
  draft:     { bg: '#6b728018', text: '#6b7280' },
  submitted: { bg: '#7c5cf018', text: '#7c5cf0' },
  approved:  { bg: '#10b98118', text: '#10b981' },
  rejected:  { bg: '#ef444418', text: '#ef4444' },
  processed: { bg: '#3b82f618', text: '#3b82f6' },
};

const inp = { background: 'var(--color-background)', border: '1px solid var(--color-border-tertiary)', borderRadius: 8, padding: '8px 12px', fontSize: 13, width: '100%', color: 'var(--color-text-primary)' };

export default function IncrementPlanning() {
  const [openRow, setOpenRow] = useState(null);
  // Each action follows the permission its API checks (PC-01): bands and
  // approve / reject are performance:approve, the budget the company-wide read, the push
  // payroll:edit. A line manager (increment_team) sees and recommends for their
  // direct reports only — the server filters the list.
  const { hasPermission } = useAuth();
  const may = (m, a) => typeof hasPermission === 'function' && hasPermission(m, a);
  const canDecide = may('performance', 'approve');
  const canBudget = may('performance', 'approve') || may('payroll', 'edit');   // company-wide increment read (closure decision 2)
  const canPush   = may('payroll', 'edit');

  const [tab, setTab]         = useState('recommendations');
  const [recs, setRecs]       = useState([]);
  const [bands, setBands]     = useState([]);
  const [budget, setBudget]   = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState(null);
  const [processing, setProcessing] = useState(null);
  const [pendingPushPayroll, setPendingPushPayroll] = useState(null);
  const [rejectModal, setRejectModal] = useState({ open: false, id: null, reason: '' });
  // Filters (2026-11-26)
  const [q, setQ] = useState('');
  const [fStatus, setFStatus] = useState('');
  const [fDept, setFDept] = useState('');
  const [bq, setBq] = useState('');
  // Band editor: null = closed, else { id?, ...fields }
  const [band, setBand] = useState(null);
  const [bandSaving, setBandSaving] = useState(false);
  const [pendingBandDelete, setPendingBandDelete] = useState(null);

  const shownRecs = recs.filter(r => matchesSearch(q, r.employee_name, r.employee_code, r.department)
    && (!fStatus || r.status === fStatus) && (!fDept || r.department === fDept));
  const shownBudget = budget.filter(b => matchesSearch(bq, b.department));

  async function saveBand() {
    const b = band;
    if (!b.band_name.trim()) { setError('Give the band a name'); return; }
    setBandSaving(true);
    try {
      const body = { band_name: b.band_name.trim(), rating_from: Number(b.rating_from), rating_to: Number(b.rating_to),
        increment_pct_min: Number(b.increment_pct_min || 0), increment_pct_max: Number(b.increment_pct_max || 0),
        increment_pct_default: Number(b.increment_pct_default || 0) };
      if (b.id) await api.patch(`/performance/increments/bands/${b.id}`, body);
      else await api.post('/performance/increments/bands', body);
      setBand(null);
      load();
    } catch (e) { setError(apiError(e, 'Could not save the band')); }
    finally { setBandSaving(false); }
  }
  async function deleteBand() {
    const id = pendingBandDelete;
    setPendingBandDelete(null);
    try { await api.delete(`/performance/increments/bands/${id}`); load(); }
    catch (e) { setError(apiError(e, 'Could not remove the band')); }
  }

  async function load() {
    setLoading(true);
    try {
      const [recsRes, bandsRes] = await Promise.allSettled([
        api.get('/performance/increments/recommendations'),
        canDecide ? api.get('/performance/increments/bands') : Promise.resolve({ data: [] }),
      ]);
      if (recsRes.status === 'fulfilled') setRecs(recsRes.value.data || []);
      if (bandsRes.status === 'fulfilled') setBands(bandsRes.value.data || []);
      if (canBudget) {
        const budRes = await api.get('/performance/increments/budget-summary').catch(() => ({ data: [] }));
        setBudget(budRes.data || []);
      }
    } catch (e) { setError(apiError(e)); }
    finally { setLoading(false); }
  }

  useEffect(() => { load(); }, []);

  async function approve(id) {
    setProcessing(id);
    try { await api.patch(`/performance/increments/recommendations/${id}/approve`); load(); }
    catch (e) { setError(apiError(e)); }
    finally { setProcessing(null); }
  }

  async function reject(id) {
    setRejectModal({ open: true, id, reason: '' });
  }

  async function confirmReject() {
    const { id, reason } = rejectModal;
    if (!reason.trim()) { setError('Give the reason for rejecting'); return; }
    setRejectModal({ open: false, id: null, reason: '' });
    if (!id) return;
    setProcessing(id);
    try { await api.patch(`/performance/increments/recommendations/${id}/reject`, { rejection_reason: reason }); load(); }
    catch (e) { setError(apiError(e)); }
    finally { setProcessing(null); }
  }

  async function pushPayroll() {
    if (!pendingPushPayroll) return;
    const id = pendingPushPayroll;
    setPendingPushPayroll(null);
    setProcessing(id);
    try { await api.post(`/performance/increments/recommendations/${id}/push-payroll`); load(); }
    catch (e) { setError(apiError(e)); }
    finally { setProcessing(null); }
  }

  const tabs = [
    { key: 'recommendations', label: 'Recommendations' },
    ...(canDecide ? [{ key: 'bands', label: 'Increment Bands' }] : []),
    ...(canBudget ? [{ key: 'budget', label: 'Budget Summary' }] : []),
  ];

  return (
    <PageShell dock={
      <PageHero
        icon={TrendingUp}
        eyebrow="Performance"
        title="Increment Planning"
      />
    }>

      <ConfirmDialog
        open={!!pendingPushPayroll}
        title="Push to Payroll"
        message="Prepare the salary proposal for this approved increment? Finance approves the proposal in Payroll → Salary Structure; the salary changes only then."
        confirmLabel="Prepare proposal"
        variant="warning"
        onConfirm={pushPayroll}
        onCancel={() => setPendingPushPayroll(null)}
      />

      <ConfirmDialog
        open={!!pendingBandDelete}
        title="Remove band"
        message="Remove this increment band? Hikes already decided keep their %."
        confirmLabel="Remove"
        variant="warning"
        onConfirm={deleteBand}
        onCancel={() => setPendingBandDelete(null)}
      />

      {rejectModal.open && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', zIndex: 9999, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ background: 'var(--color-background)', borderRadius: 12, padding: 24, width: 400, boxShadow: '0 8px 32px rgba(0,0,0,0.2)' }}>
            <h3 style={{ margin: '0 0 12px', fontSize: 16, fontWeight: 700 }}>Rejection Reason</h3>
            <textarea
              autoFocus
              rows={3}
              style={{ width: '100%', borderRadius: 8, border: '1px solid var(--color-border-tertiary)', padding: '8px 12px', fontSize: 13, resize: 'vertical' }}
              placeholder="Enter reason for rejection..."
              value={rejectModal.reason}
              onChange={e => setRejectModal(m => ({ ...m, reason: e.target.value }))}
            />
            <div style={{ display: 'flex', gap: 8, marginTop: 16, justifyContent: 'flex-end' }}>
              <button onClick={() => setRejectModal({ open: false, id: null, reason: '' })} style={{ padding: '8px 16px', borderRadius: 8, border: '1px solid var(--color-border-tertiary)', background: 'transparent', cursor: 'pointer' }}>Cancel</button>
              <button onClick={confirmReject} style={{ padding: '8px 16px', borderRadius: 8, border: 'none', background: '#ef4444', color: '#fff', fontWeight: 600, cursor: 'pointer' }}>Reject</button>
            </div>
          </div>
        </div>
      )}


      <div style={{ display: 'flex', gap: 0, marginBottom: 24, borderBottom: '1px solid var(--color-border-tertiary)' }}>
        {tabs.map(t => (
          <button key={t.key} onClick={() => setTab(t.key)} style={{
            padding: '8px 20px', border: 'none', background: 'none', cursor: 'pointer', fontSize: 13,
            fontWeight: tab === t.key ? 600 : 400,
            color: tab === t.key ? 'var(--color-primary)' : 'var(--color-text-secondary)',
            borderBottom: tab === t.key ? '2px solid var(--color-primary)' : '2px solid transparent',
            marginBottom: -1,
          }}>{t.label}</button>
        ))}
      </div>

      {error && (
        <div style={{ background: '#ef444418', color: '#ef4444', padding: '10px 14px', borderRadius: 8, marginBottom: 16, fontSize: 13, display: 'flex', alignItems: 'center', gap: 8 }}>
          <AlertCircle size={15} /> {error}
          <button onClick={() => setError(null)} style={{ marginLeft: 'auto', background: 'none', border: 'none', cursor: 'pointer', color: '#ef4444' }}><X size={14} /></button>
        </div>
      )}

      {loading ? (
        <div style={{ textAlign: 'center', padding: 48 }}><RefreshCw size={18} style={{ animation: 'spin 1s linear infinite', color: 'var(--color-primary)' }} /></div>
      ) : tab === 'recommendations' ? (
        recs.length === 0 ? (
          <div style={{ textAlign: 'center', padding: 48, background: 'var(--color-background-secondary)', borderRadius: 12, border: '0.5px solid var(--color-border-tertiary)', color: 'var(--color-text-secondary)' }}>
            <IndianRupee size={36} style={{ marginBottom: 12, opacity: 0.4 }} />
            <p style={{ margin: 0, fontWeight: 500 }}>No increment recommendations yet</p>
            <p style={{ margin: '4px 0 0', fontSize: 13 }}>They are made when the super admin approves an appraisal with a hike (Talent Decisions → Final Approval).</p>
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <ListFilters search={q} onSearch={setQ} placeholder="Search employee or department…" noun="recommendation"
              selects={[
                { key: 'status', label: 'Status', value: fStatus, onChange: setFStatus, allLabel: 'All statuses',
                  options: optionsFrom(recs, r => r.status, s => STATUS_LABEL[s] || humanize(s)) },
                { key: 'dept', label: 'Department', value: fDept, onChange: setFDept, allLabel: 'All departments', options: optionsFrom(recs, r => r.department) },
              ]}
              shown={shownRecs.length} total={recs.length} onClear={() => { setQ(''); setFStatus(''); setFDept(''); }} />
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr style={{ borderBottom: '1px solid var(--color-border-tertiary)' }}>
                  {['Employee', 'Department', 'Current CTC', 'Increment %', 'New CTC', 'Effective Date', 'Status', 'Actions'].map(h => (
                    <th key={h} style={{ padding: '10px 12px', textAlign: 'left', fontWeight: 600, color: 'var(--color-text-secondary)', fontSize: 12, whiteSpace: 'nowrap' }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shownRecs.length === 0 && (
                  <tr><td colSpan={8} style={{ padding: 24, textAlign: 'center', color: 'var(--color-text-secondary)' }}>No recommendation matches these filters.</td></tr>
                )}
                {shownRecs.map(r => {
                  const sc = STATUS_COLOR[r.status] || STATUS_COLOR.draft;
                  const incPct = r.final_increment_pct || r.recommended_increment_pct;
                  const newCTC = r.final_new_ctc || r.recommended_new_ctc;
                  return (
                    <tr key={r.id} {...rowOpen(() => setOpenRow({ title: `Increment · ${r.employee_name}`, rec: r }), { borderBottom: '0.5px solid var(--color-border-tertiary)' })}>
                      <td style={{ padding: '10px 12px', fontWeight: 500 }}>{r.employee_name}
                        {r.rejection_reason && r.status === 'rejected' && <div style={{ fontSize: 11, color: '#ef4444', fontWeight: 400 }}>{r.rejection_reason}</div>}
                      </td>
                      <td style={{ padding: '10px 12px', color: 'var(--color-text-secondary)' }}>{r.department}</td>
                      <td style={{ padding: '10px 12px' }}>{r.current_ctc ? `₹${Number(r.current_ctc).toLocaleString('en-IN')}` : '—'}</td>
                      <td style={{ padding: '10px 12px' }}>
                        <span style={{ background: '#10b98118', color: '#10b981', padding: '2px 8px', borderRadius: 12, fontWeight: 600, fontSize: 12 }}>
                          {incPct ? `${incPct}%` : '—'}
                        </span>
                      </td>
                      <td style={{ padding: '10px 12px', fontWeight: 500 }}>{newCTC ? `₹${Number(newCTC).toLocaleString('en-IN')}` : '—'}</td>
                      <td style={{ padding: '10px 12px', color: 'var(--color-text-secondary)' }}>{fmtDate(r.effective_date)}</td>
                      <td style={{ padding: '10px 12px' }}>
                        <span style={{ background: sc.bg, color: sc.text, padding: '2px 8px', borderRadius: 12, fontSize: 11, fontWeight: 600, whiteSpace: 'nowrap' }}>{STATUS_LABEL[r.status] || r.status}</span>
                      </td>
                      <td style={{ padding: '10px 12px' }}>
                        <div style={{ display: 'flex', gap: 6 }}>
                          {canDecide && r.status === 'submitted' && (
                            <>
                              <button onClick={() => approve(r.id)} disabled={processing === r.id} style={{ padding: '4px 10px', background: '#10b98118', color: '#10b981', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 11, fontWeight: 600 }}>
                                Approve
                              </button>
                              <button onClick={() => reject(r.id)} disabled={processing === r.id} style={{ padding: '4px 10px', background: '#ef444418', color: '#ef4444', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 11 }}>
                                Reject
                              </button>
                            </>
                          )}
                          {canPush && r.status === 'approved' && !r.payroll_synced && (
                            <button onClick={() => setPendingPushPayroll(r.id)} disabled={processing === r.id} style={{ padding: '4px 10px', background: '#3b82f618', color: '#3b82f6', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 11, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 4 }}>
                              <Upload size={11} /> Prepare proposal
                            </button>
                          )}
                          {r.status === 'processed' && (
                            <span style={{ fontSize: 11, color: '#10b981', display: 'flex', alignItems: 'center', gap: 4 }}>
                              <CheckCircle size={11} /> In Payroll
                            </span>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )
      ) : tab === 'bands' ? (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12, flexWrap: 'wrap' }}>
            <p style={{ margin: 0, fontSize: 13, color: 'var(--color-text-secondary)', flex: '1 1 300px' }}>
              The hike suggested for each final rating. The super admin sees the band for the rating when deciding the hike in Final Approval.
            </p>
            <button className="pulse-btn-primary" onClick={() => setBand({ ...BLANK_BAND })} style={{ display: 'flex', alignItems: 'center', gap: 6 }}><Plus size={14} /> Add band</button>
          </div>
          {band && (
            <div style={{ background: 'var(--color-background-secondary)', border: '0.5px solid var(--color-border-tertiary)', borderRadius: 12, padding: 16, marginBottom: 14 }}>
              <p style={{ margin: '0 0 10px', fontWeight: 600, fontSize: 14 }}>{band.id ? 'Edit band' : 'New band'}</p>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: 10 }}>
                {[['band_name', 'Band name *', 'text', 'e.g. Outstanding'], ['rating_from', 'Rating from *', 'number', '4.5'], ['rating_to', 'Rating to *', 'number', '5'],
                  ['increment_pct_min', 'Min %', 'number', '10'], ['increment_pct_default', 'Default %', 'number', '12'], ['increment_pct_max', 'Max %', 'number', '15']].map(([k, l, t, ph]) => (
                  <label key={k} style={{ fontSize: 12, fontWeight: 600, color: 'var(--color-text-secondary)' }}>{l}
                    <input type={t} step={t === 'number' ? '0.1' : undefined} min={t === 'number' ? 0 : undefined} style={{ ...inp, marginTop: 4 }} placeholder={ph}
                      value={band[k]} onChange={e => setBand(b => ({ ...b, [k]: e.target.value }))} />
                  </label>
                ))}
              </div>
              <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
                <button className="pulse-btn-primary" onClick={saveBand} disabled={bandSaving}>{bandSaving ? 'Saving…' : band.id ? 'Save band' : 'Add band'}</button>
                <button className="pulse-btn-secondary" onClick={() => setBand(null)}>Cancel</button>
              </div>
            </div>
          )}
        {bands.length === 0 ? (
          <div style={{ textAlign: 'center', padding: 48, background: 'var(--color-background-secondary)', borderRadius: 12, border: '0.5px solid var(--color-border-tertiary)', color: 'var(--color-text-secondary)' }}>
            <p style={{ margin: 0 }}>No increment bands yet — add one for each rating range</p>
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr style={{ borderBottom: '1px solid var(--color-border-tertiary)' }}>
                  {['Band Name', 'Rating From', 'Rating To', 'Min Increment %', 'Max Increment %', 'Default %', ''].map(h => (
                    <th key={h} style={{ padding: '10px 12px', textAlign: 'left', fontWeight: 600, color: 'var(--color-text-secondary)', fontSize: 12 }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {bands.map(b => (
                  <tr key={b.id} style={{ borderBottom: '0.5px solid var(--color-border-tertiary)' }}>
                    <td style={{ padding: '10px 12px', fontWeight: 500 }}>{b.band_name}</td>
                    <td style={{ padding: '10px 12px' }}>{b.rating_from}</td>
                    <td style={{ padding: '10px 12px' }}>{b.rating_to}</td>
                    <td style={{ padding: '10px 12px' }}>{b.increment_pct_min}%</td>
                    <td style={{ padding: '10px 12px' }}>{b.increment_pct_max}%</td>
                    <td style={{ padding: '10px 12px' }}>
                      <span style={{ background: '#3b82f618', color: '#3b82f6', padding: '2px 8px', borderRadius: 12, fontWeight: 600, fontSize: 12 }}>{b.increment_pct_default}%</span>
                    </td>
                    <td style={{ padding: '10px 12px', whiteSpace: 'nowrap', textAlign: 'right' }}>
                      <button aria-label={`Edit ${b.band_name}`} title="Edit" onClick={() => setBand({ id: b.id, band_name: b.band_name || '',
                        rating_from: String(Number(b.rating_from)), rating_to: String(Number(b.rating_to)), increment_pct_min: String(Number(b.increment_pct_min)),
                        increment_pct_max: String(Number(b.increment_pct_max)), increment_pct_default: String(Number(b.increment_pct_default)) })}
                        style={{ padding: 6, background: 'none', border: 'none', cursor: 'pointer', color: 'var(--color-text-secondary)' }}><Edit2 size={14} /></button>
                      <button aria-label={`Remove ${b.band_name}`} title="Remove" onClick={() => setPendingBandDelete(b.id)}
                        style={{ padding: 6, background: 'none', border: 'none', cursor: 'pointer', color: '#ef4444' }}><Trash2 size={14} /></button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        </>
      ) : (
        /* Budget Summary */
        budget.length === 0 ? (
          <div style={{ textAlign: 'center', padding: 48, background: 'var(--color-background-secondary)', borderRadius: 12, border: '0.5px solid var(--color-border-tertiary)', color: 'var(--color-text-secondary)' }}>
            <p style={{ margin: 0 }}>No budget data yet</p>
          </div>
        ) : (
          <>
            <ListFilters search={bq} onSearch={setBq} placeholder="Search department…" noun="department"
              shown={shownBudget.length} total={budget.length} onClear={() => setBq('')} />
            <div style={{ overflowX: 'auto', marginBottom: 16 }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid var(--color-border-tertiary)' }}>
                    {['Department', 'Headcount', 'Avg Increment %', 'Total Current CTC', 'Total New CTC', 'Increment Cost'].map(h => (
                      <th key={h} style={{ padding: '10px 12px', textAlign: 'left', fontWeight: 600, color: 'var(--color-text-secondary)', fontSize: 12 }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {shownBudget.map((b, i) => (
                    <tr key={i} {...rowOpen(() => setOpenRow({ title: `Budget · ${b.department || 'No department'}`, rec: b }), { borderBottom: '0.5px solid var(--color-border-tertiary)' })}>
                      <td style={{ padding: '10px 12px', fontWeight: 500 }}>{b.department || '—'}</td>
                      <td style={{ padding: '10px 12px' }}>{b.headcount}</td>
                      <td style={{ padding: '10px 12px' }}>
                        <span style={{ background: '#10b98118', color: '#10b981', padding: '2px 8px', borderRadius: 12, fontWeight: 600, fontSize: 12 }}>{b.avg_increment_pct}%</span>
                      </td>
                      <td style={{ padding: '10px 12px' }}>{b.total_current_ctc ? `₹${Number(b.total_current_ctc).toLocaleString('en-IN')}` : '—'}</td>
                      <td style={{ padding: '10px 12px' }}>{b.total_new_ctc ? `₹${Number(b.total_new_ctc).toLocaleString('en-IN')}` : '—'}</td>
                      <td style={{ padding: '10px 12px', fontWeight: 600, color: '#ef4444' }}>
                        {b.total_increment_cost ? `₹${Number(b.total_increment_cost).toLocaleString('en-IN')}` : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div style={{ background: 'var(--color-background-secondary)', border: '0.5px solid var(--color-border-tertiary)', borderRadius: 10, padding: '12px 20px', display: 'flex', gap: 32 }}>
              <span style={{ fontSize: 13, color: 'var(--color-text-secondary)' }}>
                Total Increment Cost: <strong style={{ color: '#ef4444', fontSize: 15 }}>
                  ₹{Number(shownBudget.reduce((s, b) => s + parseFloat(b.total_increment_cost || 0), 0)).toLocaleString('en-IN')}
                </strong>
              </span>
              <span style={{ fontSize: 13, color: 'var(--color-text-secondary)' }}>
                Total Employees: <strong style={{ color: 'var(--color-text-primary)', fontSize: 15 }}>
                  {shownBudget.reduce((s, b) => s + Number(b.headcount || 0), 0)}
                </strong>
              </span>
            </div>
          </>
        )
      )}
      {openRow && <RecordDialog title={openRow.title} record={openRow.rec} onClose={() => setOpenRow(null)} />}
    </PageShell>
  );
}
