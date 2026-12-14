// frontend/src/features/quality/pages/EquipmentCalibration.jsx
//
// Equipment Calibration (rebuilt 12 Dec 26). Status follows the calendar on
// the server (calibrated → due inside the alert window → overdue past the due
// date; expired after a failed calibration). The counts used to read the
// equipment `status` column (active / scrapped), so every tile showed 0.
import { useCallback, useEffect, useState } from 'react';
import { Gauge, Plus, Download, CheckCircle2, CalendarClock, AlertTriangle, XCircle } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { usePageAccess } from '@/hooks/usePageAccess';
import { PageHero, PageShell, StatBand, Stat, RecordDialog, rowOpen, SectionTitle } from '@/components/pulse-ui';
import ListFilters, { useListFilters } from '@/features/procurement/components/ListFilters';
import { S, Chip, Field, EmptyRow, PickList, STATUS_TONE, RESULT_TONE, fmtD, dateOnly, today, errText, downloadCsv, useQualityLookups, invalidateLookups, empLabel } from '../components/qualityKit';

const blank = () => ({ equipment_id: '', name: '', category: '', make: '', model: '', serial_number: '', location: '', department: '', range_min: '', range_max: '', unit: '',
  accuracy_class: '', calibration_frequency_days: 365, next_calibration_date: '', owner_id: '', status: 'active', notes: '' });

export default function EquipmentCalibration({ embedded = false }) {
  const toast = useToast();
  const { readOnly } = usePageAccess();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [openRow, setOpenRow] = useState(null);
  const [edit, setEdit] = useState(null);
  const [lookups] = useQualityLookups();

  const load = useCallback(async () => {
    setLoading(true);
    try { const r = await api.get('/quality/calibration/equipment'); setRows(r.data?.data || []); }
    catch (e) { toast.error(errText(e, 'Could not load the register')); }
    finally { setLoading(false); }
  }, [toast]);
  useEffect(() => { load(); }, [load]);

  const f = useListFilters(rows, {
    search: r => [r.equipment_id, r.name, r.make, r.model, r.serial_number, r.location, r.certificate_number],
    selects: [
      { key: 'cal', label: 'Calibration', plural: 'states', get: r => r.calibration_status },
      { key: 'category', label: 'Category', plural: 'categories', get: r => r.category },
      { key: 'department', label: 'Department', plural: 'departments', get: r => r.department },
      { key: 'status', label: 'In use', plural: 'states', get: r => r.status },
    ],
    date: r => r.next_calibration_date,
  });
  const n = s => rows.filter(r => r.status === 'active' && r.calibration_status === s).length;

  const save = async () => {
    if (!String(edit.equipment_id).trim() || !String(edit.name).trim()) return toast.error('Equipment ID and name are required');
    try {
      const body = Object.fromEntries(Object.entries(blank()).map(([k]) => [k, edit[k] === '' ? null : edit[k]]));
      if (edit.id) await api.put(`/quality/calibration/equipment/${edit.id}`, body); else await api.post('/quality/calibration/equipment', body);
      toast.success('Instrument saved'); invalidateLookups(); setEdit(null); load();
    } catch (e) { toast.error(errText(e, 'Could not save')); }
  };

  return (
    <PageShell embedded={embedded} dock={embedded ? null : (
      <PageHero icon={Gauge} eyebrow="Quality" title="Equipment Calibration" subtitle="Measuring instruments — calibration due dates, certificates and history"
        actions={(
          <>
            <button className="plh-cta plh-cta--ghost" onClick={() => downloadCsv('/quality/calibration/equipment', 'calibration_register.csv').catch(e => toast.error(errText(e, 'Export failed')))}><Download size={14} /> Export CSV</button>
            {!readOnly && <button className="plh-cta" onClick={() => setEdit(blank())}><Plus size={14} /> Add instrument</button>}
          </>
        )} />
    )}>
      <StatBand cols={4}>
        <Stat index={0} icon={CheckCircle2} tone="success" label="Calibrated" value={n('calibrated')} />
        <Stat index={1} icon={CalendarClock} tone="warning" label="Due soon" value={n('due')} sub="inside the alert window (Settings)" />
        <Stat index={2} icon={AlertTriangle} tone="danger" label="Overdue" value={n('overdue')} sub="past the due date" />
        <Stat index={3} icon={XCircle} tone="danger" label="Expired" value={n('expired')} sub="last calibration failed" />
      </StatBand>
      <ListFilters f={f} placeholder="Search ID, name, serial, location, certificate…" />
      <div style={S.card}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['ID', 'Instrument', 'Make / model', 'Range', 'Location', 'Last calibrated', 'Next due', 'Days left', 'Calibration', 'In use'].map(h => <th key={h} style={S.th}>{h}</th>)}</tr></thead>
          <tbody>
            {(loading || !f.rows.length) && <EmptyRow cols={10} loading={loading} any={rows.length > 0} none="No instruments registered." />}
            {!loading && f.rows.map(r => (
              <tr key={r.id} {...rowOpen(() => setOpenRow(r))}>
                <td style={{ ...S.td, fontWeight: 600, color: '#6B3FDB', whiteSpace: 'nowrap' }}>{r.equipment_id}</td>
                <td style={S.td}>{r.name}{r.category ? <div style={S.muted}>{r.category}</div> : null}</td>
                <td style={S.td}>{[r.make, r.model].filter(Boolean).join(' ') || '—'}{r.serial_number ? <div style={S.muted}>S/N {r.serial_number}</div> : null}</td>
                <td style={S.td}>{r.range_min != null || r.range_max != null ? `${Number(r.range_min ?? 0)}–${Number(r.range_max ?? 0)} ${r.unit || ''}` : '—'}{r.accuracy_class ? <div style={S.muted}>{r.accuracy_class}</div> : null}</td>
                <td style={S.td}>{[r.location, r.department].filter(Boolean).join(' · ') || '—'}</td>
                <td style={{ ...S.td, whiteSpace: 'nowrap' }}>{fmtD(r.last_calibration_date)}</td>
                <td style={{ ...S.td, whiteSpace: 'nowrap' }}>{fmtD(r.next_calibration_date)}</td>
                <td style={{ ...S.td, color: r.days_left < 0 ? '#b91c1c' : r.days_left <= 30 ? '#92400e' : undefined }}>{r.days_left ?? '—'}</td>
                <td style={S.td}><Chip value={r.calibration_status} map={STATUS_TONE} /></td>
                <td style={S.td}>{r.status === 'active' ? 'In use' : r.status.replace('_', ' ')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {openRow && <InstrumentDialog row={openRow} readOnly={readOnly} lookups={lookups} onClose={() => setOpenRow(null)} onChanged={load}
        onEdit={r => { setOpenRow(null); setEdit({ ...blank(), ...Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v ?? ''])), next_calibration_date: dateOnly(r.next_calibration_date), range_min: r.range_min != null ? Number(r.range_min) : '', range_max: r.range_max != null ? Number(r.range_max) : '' }); }} />}
      {edit && (
        <RecordDialog width={780} title={edit.id ? `Edit ${edit.equipment_id}` : 'Add instrument'} onClose={() => setEdit(null)} fields={[]}
          actions={<><button className="pulse-btn-secondary" onClick={() => setEdit(null)}>Cancel</button><button className="pulse-btn-primary" onClick={save}>Save</button></>}>
          {(() => {
            const set = (k, v) => setEdit(p => ({ ...p, [k]: v }));
            const t = (k, label, extra = {}) => <Field label={label} {...extra}><input style={S.inp} value={edit[k] ?? ''} onChange={e => set(k, e.target.value)} type={extra.type || 'text'} /></Field>;
            return (
              <div style={S.grid3}>
                {t('equipment_id', 'Equipment ID *')}{t('name', 'Name *', { span: 2 })}
                {t('category', 'Category')}{t('make', 'Make')}{t('model', 'Model')}
                {t('serial_number', 'Serial number')}{t('location', 'Location')}{t('department', 'Department')}
                <Field label="Range min"><input type="number" step="any" style={S.inp} value={edit.range_min} onChange={e => set('range_min', e.target.value)} /></Field>
                <Field label="Range max"><input type="number" step="any" style={S.inp} value={edit.range_max} onChange={e => set('range_max', e.target.value)} /></Field>
                {t('unit', 'Unit')}
                {t('accuracy_class', 'Accuracy / class')}
                <Field label="Calibrate every (days)"><input type="number" min="1" style={S.inp} value={edit.calibration_frequency_days} onChange={e => set('calibration_frequency_days', e.target.value)} /></Field>
                <Field label="Next due" hint="Set automatically when a calibration is recorded"><input type="date" style={S.inp} value={edit.next_calibration_date} onChange={e => set('next_calibration_date', e.target.value)} /></Field>
                <Field label="Owner"><PickList options={lookups.employees} value={edit.owner_id} onChange={id => set('owner_id', id ?? '')} getLabel={empLabel} getSub={e => e.department} /></Field>
                <Field label="In use"><select style={S.inp} value={edit.status} onChange={e => set('status', e.target.value)}><option value="active">In use</option><option value="out_of_service">Out of service</option><option value="scrapped">Scrapped</option></select></Field>
                <Field label="Notes" span={3}><input style={S.inp} value={edit.notes ?? ''} onChange={e => set('notes', e.target.value)} /></Field>
              </div>
            );
          })()}
        </RecordDialog>
      )}
    </PageShell>
  );
}

function InstrumentDialog({ row, readOnly, lookups, onClose, onChanged, onEdit }) {
  const toast = useToast();
  const [records, setRecords] = useState([]);
  const [rec, setRec] = useState(null);
  const load = useCallback(async () => {
    try { const r = await api.get('/quality/calibration/records', { params: { equipment_id: row.id } }); setRecords(r.data?.data || []); } catch { setRecords([]); }
  }, [row.id]);
  useEffect(() => { load(); }, [load]);
  const saveRec = async () => {
    if (!rec.calibration_date) return toast.error('Calibration date is required');
    try {
      await api.post('/quality/calibration/records', { equipment_id: row.id, ...Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, v === '' ? null : v])) });
      toast.success('Calibration recorded'); setRec(null); invalidateLookups(); load(); onChanged(); onClose();
    } catch (e) { toast.error(errText(e, 'Could not record')); }
  };
  const remove = async () => {
    if (!window.confirm(`Remove ${row.equipment_id} from the register? Its history is kept.`)) return;
    try { await api.delete(`/quality/calibration/equipment/${row.id}`); toast.success('Removed'); invalidateLookups(); onChanged(); onClose(); }
    catch (e) { toast.error(errText(e, 'Could not remove')); }
  };
  return (
    <RecordDialog width={860} title={`${row.equipment_id} — ${row.name}`} subtitle={[row.make, row.model, row.serial_number && `S/N ${row.serial_number}`].filter(Boolean).join(' · ')}
      badge={row.calibration_status} onClose={onClose}
      fields={[['Location', [row.location, row.department].filter(Boolean).join(' · ') || '—'], ['Owner', row.owner_name_resolved || '—'], ['Frequency', `${row.calibration_frequency_days} days`],
        ['Last calibrated', fmtD(row.last_calibration_date)], ['Next due', fmtD(row.next_calibration_date)], ['Certificate', row.certificate_number || '—'], ['Notes', row.notes || '—']]}
      actions={readOnly ? null : (
        <>
          <button className="pulse-btn-secondary" onClick={remove}>Remove</button>
          <button className="pulse-btn-secondary" onClick={() => onEdit(row)}>Edit</button>
          {!rec && <button className="pulse-btn-primary" onClick={() => setRec({ calibration_date: today(), next_due_date: '', result: 'pass', performed_by: '', performed_by_id: '', calibrating_lab: '', certificate_number: '', standard_used: '', traceability: '', as_found_condition: '', as_left_condition: '', remarks: '' })}>Record calibration</button>}
        </>
      )}>
      {rec && (
        <div style={{ border: '1px solid #ececf3', borderRadius: 10, padding: 12, marginBottom: 12 }}>
          <div style={S.grid3}>
            <Field label="Calibration date *"><input type="date" max={today()} style={S.inp} value={rec.calibration_date} onChange={e => setRec(p => ({ ...p, calibration_date: e.target.value }))} /></Field>
            <Field label="Next due" hint={`Blank = date + ${row.calibration_frequency_days} days`}><input type="date" style={S.inp} value={rec.next_due_date} onChange={e => setRec(p => ({ ...p, next_due_date: e.target.value }))} /></Field>
            <Field label="Result"><select style={S.inp} value={rec.result} onChange={e => setRec(p => ({ ...p, result: e.target.value }))}><option value="pass">Pass</option><option value="conditional">Conditional</option><option value="fail">Fail (instrument expires)</option></select></Field>
            <Field label="Done by (in-house)"><PickList options={lookups.employees} value={rec.performed_by_id} onChange={(id, e) => setRec(p => ({ ...p, performed_by_id: id ?? '', performed_by: e?.name || p.performed_by }))} getLabel={empLabel} /></Field>
            <Field label="Calibration lab"><input style={S.inp} value={rec.calibrating_lab} onChange={e => setRec(p => ({ ...p, calibrating_lab: e.target.value }))} /></Field>
            <Field label="Certificate no."><input style={S.inp} value={rec.certificate_number} onChange={e => setRec(p => ({ ...p, certificate_number: e.target.value }))} /></Field>
            <Field label="Reference standard"><input style={S.inp} value={rec.standard_used} onChange={e => setRec(p => ({ ...p, standard_used: e.target.value }))} /></Field>
            <Field label="Traceable to"><input style={S.inp} value={rec.traceability} onChange={e => setRec(p => ({ ...p, traceability: e.target.value }))} placeholder="e.g. NPL India" /></Field>
            <Field label="As found"><input style={S.inp} value={rec.as_found_condition} onChange={e => setRec(p => ({ ...p, as_found_condition: e.target.value }))} /></Field>
            <Field label="As left"><input style={S.inp} value={rec.as_left_condition} onChange={e => setRec(p => ({ ...p, as_left_condition: e.target.value }))} /></Field>
            <Field label="Remarks" span={2}><input style={S.inp} value={rec.remarks} onChange={e => setRec(p => ({ ...p, remarks: e.target.value }))} /></Field>
          </div>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 10 }}>
            <button className="pulse-btn-secondary" onClick={() => setRec(null)}>Cancel</button>
            <button className="pulse-btn-primary" onClick={saveRec}>Save calibration</button>
          </div>
        </div>
      )}
      <SectionTitle>Calibration history</SectionTitle>
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead><tr>{['Date', 'Next due', 'Result', 'By / lab', 'Certificate', 'Standard', 'Remarks'].map(h => <th key={h} style={S.th}>{h}</th>)}</tr></thead>
        <tbody>
          {!records.length && <EmptyRow cols={7} none="No calibration recorded yet." />}
          {records.map(r => (
            <tr key={r.id}>
              <td style={{ ...S.td, whiteSpace: 'nowrap' }}>{fmtD(r.calibration_date)}</td>
              <td style={{ ...S.td, whiteSpace: 'nowrap' }}>{fmtD(r.next_due_date)}</td>
              <td style={S.td}><Chip value={r.result} map={RESULT_TONE} /></td>
              <td style={S.td}>{[r.performed_by, r.calibrating_lab].filter(Boolean).join(' · ') || '—'}</td>
              <td style={S.td}>{r.certificate_number || '—'}</td>
              <td style={S.td}>{[r.standard_used, r.traceability].filter(Boolean).join(' · ') || '—'}</td>
              <td style={S.td}>{r.remarks || '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </RecordDialog>
  );
}
