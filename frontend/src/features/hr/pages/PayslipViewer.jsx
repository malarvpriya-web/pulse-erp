import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Printer, Download, ChevronLeft, ChevronRight, Mail, MessageCircle,
  Wallet,
} from 'lucide-react';
import api from '@/services/api/client';
import { useAuth } from '@/context/AuthContext';
import './PayslipViewer.print.css';
import { PageHero, PageShell } from '@/components/pulse-ui';

const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const RELEASED = ['approved', 'paid'];
const STATUS_LABEL = { approved: 'released', paid: 'paid', pending: 'awaiting approval', on_hold: 'on hold', not_generated: 'not generated' };
const BRAND = 'var(--color-primary, #6B3FDB)';
const safeNum = (n) => Number(n || 0);
const errText = (err, fallback) => {
  const d = err?.response?.data;
  return d?.error || d?.message || err?.message || fallback;
};

/** The last 12 calendar months, newest first. */
function lastTwelve() {
  const t = new Date();
  return Array.from({ length: 12 }, (_, i) => {
    const d = new Date(t.getFullYear(), t.getMonth() - i, 1);
    return { month: d.getMonth() + 1, year: d.getFullYear() };
  });
}

/** Indian financial year (Apr–Mar) a month belongs to, as its start year. */
const fyStart = (month, year) => (month >= 4 ? year : year - 1);

/**
 * My Payslip (standalone, every employee: their own RELEASED payslips) and
 * Payroll Center → Payslips → Payslip viewer (embedded, payroll:view holders
 * pick any employee and also see drafts/previews, labelled).
 *
 * It used to read sessionStorage.selectedEmployee — whatever person was last
 * opened in Employees / Org Chart / HR Dashboard. HR then saw THAT person
 * under "My Payslip", and an employee who had clicked a colleague in the Org
 * Chart got "You may only view your own payslip". The standalone page is now
 * always the signed-in employee; picking someone is the embedded view's job.
 *
 * @param {Function} setPage - navigate to another page key
 */
export default function PayslipViewer({ setPage: _setPage, embedded = false }) {
  const { user, hasPermission } = useAuth();
  const isHr = typeof hasPermission === 'function' && hasPermission('payroll', 'view');
  // Only the Payroll Center view picks an employee.
  const canPick = embedded && isHr;
  const [people, setPeople] = useState([]);
  const [picked, setPicked] = useState(null);
  const [year, setYear] = useState(() => new Date().getFullYear());
  const [month, setMonth] = useState(() => new Date().getMonth());
  // [{ month(1-12), year, status, gross, total_deductions, net_pay }] for the last 12 months.
  const [months, setMonths] = useState([]);
  const [payslip, setPayslip] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [emptyNote, setEmptyNote] = useState(null);
  const [notice, setNotice] = useState(null);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [emailBusy, setEmailBusy] = useState(false);
  const [waBusy, setWaBusy] = useState(false);

  useEffect(() => {
    if (!canPick) return;
    api.get('/employees').then(r => setPeople(Array.isArray(r.data) ? r.data : [])).catch(() => setPeople([]));
  }, [canPick]);

  const resolvedEmployee = useMemo(() => {
    if (canPick) return picked;
    const id = user?.employee_id || null;
    if (!id) return null;
    return { id, name: user?.name || user?.full_name || user?.email || 'Employee', designation: user?.designation || '', department: user?.department || '' };
  }, [canPick, picked, user]);
  const empId = resolvedEmployee?.id || null;

  // Which of the last 12 months have a payslip, and their status. Self-service
  // reads its released payslips; HR reads the employee's run history. The page
  // then opens on the newest month that has one — it used to open on the
  // current month, which is never paid yet, so every visit began with an error.
  useEffect(() => {
    if (!empId) { setMonths([]); return; }
    let live = true;
    const req = canPick
      ?api.get(`/payroll/history/${empId}`).then(r => (r.data?.data || []).filter(x => x.saved))
      : api.get('/payroll/my-payslips').then(r => (r.data?.data || []).map(p => ({
          month: p.month, year: p.year, status: p.status, gross: p.gross_pay, net_pay: p.net_pay,
          total_deductions: p.slip?.total_deductions,
        })));
    req.then(found => {
      if (!live) return;
      const byKey = new Map(found.map(f => [`${f.year}-${f.month}`, f]));
      const list = lastTwelve().map(m => byKey.get(`${m.year}-${m.month}`) || { ...m, status: 'not_generated' });
      setMonths(list);
      const first = list.find(m => RELEASED.includes(m.status)) || list.find(m => m.status !== 'not_generated');
      if (first) { setMonth(first.month - 1); setYear(first.year); }
    }).catch(() => { if (live) setMonths(lastTwelve().map(m => ({ ...m, status: null }))); });
    return () => { live = false; };
  }, [empId, canPick]);

  const fetchPayslip = useCallback(async () => {
    setError(null); setNotice(null); setEmptyNote(null);
    if (!empId) {
      setPayslip(null);
      setEmptyNote(canPick ? 'Choose an employee above.' : 'No employee record is linked to your login, so there is no payslip to show.');
      setLoading(false);
      return;
    }
    try {
      setLoading(true);
      const res = await api.get('/payroll/payslips', { params: { employee_id: empId, month: month + 1, year } });
      const payload = res.data?.data ?? res.data ?? null;
      if (!payload || (Array.isArray(payload) && payload.length === 0)) {
        setPayslip(null);
        setEmptyNote(`No payslip for ${MONTHS[month]} ${year}.`);
      } else {
        setPayslip(Array.isArray(payload) ? payload[0] : payload);
      }
    } catch (err) {
      setPayslip(null);
      const d = err?.response?.data;
      // 404 = not released yet: not an error, just nothing to show.
      if (err?.response?.status === 404) setEmptyNote(d?.message || `The payslip for ${MONTHS[month]} ${year} has not been released yet.`);
      else setError(d?.reasons?.length ? `${d.message}: ${d.reasons.map(r => r.message).join('; ')}` : errText(err, 'Failed to load payslip'));
    } finally {
      setLoading(false);
    }
  }, [empId, month, year, canPick]);

  useEffect(() => { fetchPayslip(); }, [fetchPayslip]);

  // Arrows step through the same 12 months the dropdown lists.
  const idx = months.findIndex(m => m.month === month + 1 && m.year === year);
  const go = (i) => { const m = months[i]; if (m) { setMonth(m.month - 1); setYear(m.year); } };
  const older = () => go(idx + 1);
  const newer = () => go(idx - 1);

  const data = payslip;
  // The server's totals (the same as the PDF and the approved run), not a re-add here.
  const totalEarnings = data?.gross != null ? safeNum(data.gross) : (data?.earnings || []).reduce((a, e) => a + safeNum(e.amount), 0);
  const totalDeductions = data?.total_deductions != null ? safeNum(data.total_deductions) : (data?.deductions || []).reduce((a, d) => a + safeNum(d.amount), 0);
  const netPay = data?.net_pay != null ? safeNum(data.net_pay) : totalEarnings - totalDeductions;
  const fmt = (n) => `₹${Math.round(safeNum(n)).toLocaleString('en-IN')}`;

  const displayName = data?.employee?.name || resolvedEmployee?.name || 'Employee';
  const employeeInfo = {
    id: data?.employee_code || data?.employee?.code || resolvedEmployee?.office_id || '-',
    designation: data?.employee?.designation || resolvedEmployee?.designation || '-',
    department: data?.employee?.department || resolvedEmployee?.department || '-',
    pan: data?.employee?.pan || '-',
    uan: data?.employee?.uan || '-',
    bank: data?.employee?.bank || '-',
  };

  const released = !!data && !data.preview && RELEASED.includes(data.status);
  const companyName = data?.company?.name || '';

  // This financial year so far, from released months only.
  const fy = fyStart(month + 1, year);
  const ytd = months.filter(m => RELEASED.includes(m.status) && fyStart(m.month, m.year) === fy && (m.year * 12 + m.month) <= (year * 12 + month + 1));
  const ytdSum = (k) => ytd.reduce((a, m) => a + safeNum(m[k]), 0);

  const handlePrint = () => window.print();

  const handleDownloadPdf = async () => {
    if (!data) return;
    setPdfBusy(true);
    try {
      const r = await api.get(`/payroll/payslip-pdf/${empId}`, { params: { month: month + 1, year }, responseType: 'blob' });
      const url = URL.createObjectURL(r.data);
      const a = document.createElement('a');
      a.href = url; a.download = `Payslip_${employeeInfo.id}_${year}_${String(month + 1).padStart(2, '0')}.pdf`; a.click();
      URL.revokeObjectURL(url);
    } catch {
      setError('PDF download failed. Please try again.');
    } finally {
      setPdfBusy(false);
    }
  };

  const handleEmail = async () => {
    if (!data) return;
    setEmailBusy(true); setError(null); setNotice(null);
    try {
      const r = await api.post('/payroll/email-payslip', { employee_id: empId, month: month + 1, year });
      setNotice(r.data?.message || 'Payslip emailed to the address on the employee record.');
    } catch (err) {
      setError(errText(err, 'Failed to email payslip.'));
    } finally {
      setEmailBusy(false);
    }
  };

  const handleWhatsApp = async () => {
    if (!data) return;
    setWaBusy(true); setError(null); setNotice(null);
    try {
      const r = await api.post('/payroll/whatsapp-payslip', { employee_id: empId, month: month + 1, year });
      setNotice(r.data?.message || 'WhatsApp sent.');
    } catch (err) {
      setError(errText(err, 'Failed to share payslip on WhatsApp.'));
    } finally {
      setWaBusy(false);
    }
  };

  const actions = (
    <>
      <button className="plh-cta plh-cta--ghost" onClick={handlePrint} disabled={!data}>
        <Printer size={14} /> Print
      </button>
      <button className="plh-cta plh-cta--ghost" onClick={handleDownloadPdf} disabled={!data || pdfBusy}>
        <Download size={14} /> {pdfBusy ? 'Preparing PDF...' : 'Download PDF'}
      </button>
      <button className="plh-cta plh-cta--ghost"
        onClick={handleEmail}
        disabled={!released || emailBusy}
        title={released ? (canPick ? 'Email this payslip to the employee' : 'Email this payslip to me') : 'Only a released (approved) payslip can be sent'}>
        <Mail size={14} /> {emailBusy ? 'Emailing...' : (canPick ? 'Email payslip' : 'Email to me')}
      </button>
      {canPick && (
        <button className="plh-cta"
          onClick={handleWhatsApp}
          disabled={!released || waBusy}
          title={released ? 'Tell the employee on WhatsApp that the payslip is ready' : 'Only a released (approved) payslip can be shared'}>
          <MessageCircle size={14} /> {waBusy ? 'Sharing...' : 'WhatsApp'}
        </button>
      )}
    </>
  );

  const banner = (bg, color) => ({ background: bg, color, borderRadius: 8, padding: '10px 14px', marginBottom: 16, fontSize: 13 });
  const monthLabel = (m) => {
    const s = m.status ? STATUS_LABEL[m.status] || m.status : null;
    return `${MONTHS[m.month - 1]} ${m.year}${s ? ` — ${s}` : ''}`;
  };

  return (
    <PageShell embedded={embedded} dock={embedded ? null :
      <PageHero
        icon={Wallet}
        eyebrow="My pay"
        title="My Payslip"
        subtitle="Your released payslips, month by month"
        actions={actions}
      />
    }>
      {embedded && (
        <div className="pc-toolbar no-print">
          <span className="pc-toolbar-who">
            {canPick ? (
              <label>Employee{' '}
                <select aria-label="Employee" value={empId || ''} onChange={e => {
                  const p = people.find(x => String(x.id) === e.target.value);
                  if (p) setPicked({ id: p.id, name: `${p.first_name || ''} ${p.last_name || ''}`.trim(), designation: p.designation, department: p.department, office_id: p.office_id });
                }} style={{ padding: '4px 8px', border: '1px solid #e5e7eb', borderRadius: 6 }}>
                  {!empId && <option value="">— choose —</option>}
                  {people.map(p => <option key={p.id} value={p.id}>{p.office_id ? `[${p.office_id}] ` : ''}{`${p.first_name || ''} ${p.last_name || ''}`.trim()}{p.status && !/^active$/i.test(p.status) ? ` (${p.status})` : ''}</option>)}
                </select>
              </label>
            ) : <>Showing <strong>{displayName}</strong> (your own payslip)</>}
          </span>
          <div className="pc-toolbar-actions">{actions}</div>
        </div>
      )}
      {error && <div style={banner('#fee2e2', '#dc2626')}>{error}</div>}
      {notice && <div style={banner('#dcfce7', '#166534')}>{notice}</div>}

      <div className="no-print" style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '20px', background: '#fff', borderRadius: '12px', border: '1px solid #e5e7eb', padding: '12px 20px', width: 'fit-content', flexWrap: 'wrap' }}>
        <button onClick={older} disabled={idx < 0 || idx >= months.length - 1} aria-label="Older month" style={{ border: 'none', background: '#f3f4f6', borderRadius: '6px', padding: '5px', cursor: 'pointer' }}><ChevronLeft size={16} /></button>
        <span style={{ fontWeight: 700, fontSize: '15px', minWidth: '160px', textAlign: 'center' }}>{MONTHS[month]} {year}</span>
        <button onClick={newer} disabled={idx <= 0} aria-label="Newer month" style={{ border: 'none', background: '#f3f4f6', borderRadius: '6px', padding: '5px', cursor: 'pointer' }}><ChevronRight size={16} /></button>
        <select
          aria-label="Pay month"
          value={`${year}-${month + 1}`}
          onChange={(e) => {
            const [y, m] = e.target.value.split('-').map(Number);
            if (y && m) { setYear(y); setMonth(m - 1); }
          }}
          style={{ marginLeft: 10, border: '1px solid #e5e7eb', borderRadius: 6, padding: '6px 8px', fontSize: 12 }}
        >
          {idx < 0 && <option value={`${year}-${month + 1}`}>{MONTHS[month]} {year}</option>}
          {months.map((m) => (
            <option key={`${m.year}-${m.month}`} value={`${m.year}-${m.month}`}>{monthLabel(m)}</option>
          ))}
        </select>
      </div>

      {ytd.length > 0 && (
        <div className="no-print" style={{ display: 'flex', gap: 24, flexWrap: 'wrap', marginBottom: 20, fontSize: 13, color: '#374151', maxWidth: 800 }}>
          <span style={{ fontWeight: 700 }}>FY {fy}–{String(fy + 1).slice(-2)} to {MONTHS[month].slice(0, 3)}:</span>
          <span>{ytd.length} payslip{ytd.length === 1 ? '' : 's'}</span>
          <span>Gross <strong>{fmt(ytdSum('gross'))}</strong></span>
          <span>Deductions <strong>{fmt(ytdSum('total_deductions'))}</strong></span>
          <span>Net <strong>{fmt(ytdSum('net_pay'))}</strong></span>
        </div>
      )}

      {loading ? (
        <div style={banner('#f3f4f6', '#6b7280')}>Loading payslip...</div>
      ) : !data ? (
        <div style={{ background: '#fff', borderRadius: '12px', border: '1px solid #e5e7eb', padding: '20px', maxWidth: '800px', color: '#6b7280' }}>
          {emptyNote || (error ? 'No payslip to show.' : `No payslip for ${MONTHS[month]} ${year}.`)}
        </div>
      ) : (
        <div id="payslip-print" style={{ background: '#fff', borderRadius: '12px', border: '1px solid #e5e7eb', overflow: 'hidden', maxWidth: '800px' }}>
          <div style={{ background: BRAND, color: '#fff', padding: '20px 24px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
              <div>
                <div style={{ fontSize: '20px', fontWeight: 800 }}>{companyName}</div>
                {data.company?.address && <div style={{ fontSize: '12px', opacity: 0.8, marginTop: 2 }}>{data.company.address}</div>}
                <div style={{ fontSize: '12px', opacity: 0.8, marginTop: '4px' }}>Payslip for {MONTHS[month]} {year}</div>
              </div>
              <div style={{ textAlign: 'right', fontSize: '13px', opacity: 0.9 }}>
                {data.generated_at && <div>Prepared: {new Date(data.generated_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' })}</div>}
                {data.days_in_month && <div>Days paid: {data.paid_days ?? data.days_in_month} of {data.days_in_month} · LOP {Number(data.lop_days || 0)}</div>}
              </div>
            </div>
          </div>

          <div style={{ padding: '20px 24px', background: '#f9fafb', borderBottom: '1px solid #e5e7eb', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '12px' }}>
            {[
              ['Employee Name', displayName],
              ['Employee Code', employeeInfo.id],
              ['Designation', employeeInfo.designation],
              ['Department', employeeInfo.department],
              ['PAN Number', employeeInfo.pan],
              ['UAN', employeeInfo.uan],
              ['Bank Account', employeeInfo.bank],
            ].map(([label, val]) => (
              <div key={label}>
                <div style={{ fontSize: '11px', color: '#9ca3af', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.5px' }}>{label}</div>
                <div style={{ fontSize: '13px', fontWeight: 600, color: '#111827', marginTop: '2px' }}>{val}</div>
              </div>
            ))}
          </div>

          <div style={{ padding: '20px 24px', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '24px' }}>
            <div>
              <div style={{ fontSize: '13px', fontWeight: 700, color: '#15803d', marginBottom: '12px', paddingBottom: '6px', borderBottom: '2px solid #dcfce7' }}>EARNINGS</div>
              {(data?.earnings || []).map((e) => (
                <div key={e.label} style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px', fontSize: '13px' }}>
                  <span style={{ color: '#374151' }}>{e.label}</span>
                  <span style={{ fontWeight: 600 }}>{fmt(e.amount)}</span>
                </div>
              ))}
              <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '10px', paddingTop: '10px', borderTop: '1px solid #e5e7eb', fontSize: '14px', fontWeight: 700, color: '#15803d' }}>
                <span>Gross Earnings</span><span>{fmt(totalEarnings)}</span>
              </div>
            </div>

            <div>
              <div style={{ fontSize: '13px', fontWeight: 700, color: '#dc2626', marginBottom: '12px', paddingBottom: '6px', borderBottom: '2px solid #fee2e2' }}>DEDUCTIONS</div>
              {(data?.deductions || []).length === 0 && <div style={{ fontSize: 13, color: '#9ca3af' }}>No deductions this month</div>}
              {(data?.deductions || []).map((d) => (
                <div key={d.label} style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px', fontSize: '13px' }}>
                  <span style={{ color: '#374151' }}>{d.label}</span>
                  <span style={{ fontWeight: 600 }}>{fmt(d.amount)}</span>
                </div>
              ))}
              <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '10px', paddingTop: '10px', borderTop: '1px solid #e5e7eb', fontSize: '14px', fontWeight: 700, color: '#dc2626' }}>
                <span>Total Deductions</span><span>{fmt(totalDeductions)}</span>
              </div>
            </div>
          </div>

          <div style={{ margin: '0 24px 24px', background: BRAND, borderRadius: '10px', padding: '16px 20px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', color: '#fff' }}>
            <span style={{ fontWeight: 700, fontSize: '16px' }}>Net Pay (Take Home)</span>
            <span style={{ fontWeight: 800, fontSize: '22px' }}>{fmt(netPay)}</span>
          </div>
          {(data?.lop_note || (data?.taxable_perquisites || []).length > 0) && (
            <div style={{ margin: '0 24px 16px', fontSize: '12px', color: '#4b5563' }}>
              {data.lop_note && <div>Loss of pay {data.lop_note}.</div>}
              {(data.taxable_perquisites || []).map(p => <div key={p.label}>{p.label}: {fmt(p.amount)}</div>)}
            </div>
          )}
          {(data?.employer_contributions_list || []).length > 0 && (
            <div style={{ margin: '0 24px 24px', fontSize: '13px' }}>
              <div style={{ fontWeight: 700, color: '#374151', marginBottom: '8px' }}>
                EMPLOYER CONTRIBUTIONS <span style={{ fontWeight: 400, color: '#6b7280' }}>— paid by the employer, not deducted from your pay</span>
              </div>
              {data.employer_contributions_list.map((c) => (
                <div key={c.label} style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px' }}>
                  <span style={{ color: '#6b7280' }}>{c.label}</span><span>{fmt(c.amount)}</span>
                </div>
              ))}
            </div>
          )}
          {data?.tax_regime && (
            <div style={{ margin: '0 24px 16px', fontSize: '12px', color: '#6b7280' }}>Tax regime: {String(data.tax_regime).toUpperCase()}</div>
          )}
          {(data?.preview || (data?.status && !RELEASED.includes(data.status))) && (
            <div style={{ margin: '0 24px 24px', color: '#b45309', fontSize: '12px', fontWeight: 600 }}>
              {data.preview ? 'Preview — payroll has not been generated for this month.' : `Draft (${STATUS_LABEL[data.status] || data.status}) — not an issued payslip until payroll is approved.`}
            </div>
          )}
        </div>
      )}
    </PageShell>
  );
}
