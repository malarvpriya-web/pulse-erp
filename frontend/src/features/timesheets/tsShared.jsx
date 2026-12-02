/**
 * Shared bits for the Timesheet pages (audit 2026-11-25): status badge, hour
 * formatting, IST-safe week arithmetic, CSV download. Dates are 'YYYY-MM-DD'
 * strings — never `new Date('Y-M-D')`, which is UTC midnight (a day behind IST
 * before 05:30).
 */
import { fmtDate, localDay } from '@/utils/dateFormatter';
import './timesheets.css';

export const STATUS = {
  not_started:   { label: 'Not started',   cls: 'ts-badge--muted' },
  draft:         { label: 'Draft',         cls: 'ts-badge--muted' },
  submitted:     { label: 'Submitted',     cls: 'ts-badge--warn' },
  approved:      { label: 'Approved',      cls: 'ts-badge--ok' },
  part_approved: { label: 'Part approved', cls: 'ts-badge--ok' },
  rejected:      { label: 'Sent back',     cls: 'ts-badge--bad' },
};

export function StatusBadge({ status }) {
  const s = STATUS[status] || { label: status || '—', cls: 'ts-badge--muted' };
  return <span className={`ts-badge ${s.cls}`}>{s.label}</span>;
}

export const fmtHrs = (h) => {
  const n = Number(h) || 0;
  if (n <= 0) return '—';
  return `${Number.isInteger(n) ? n : n.toFixed(2).replace(/0$/, '')}h`;
};

/** 'YYYY-MM-DD' + n days, as a string. */
export const addDays = (ymd, n) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};

/** Monday of the week that contains `ymd` (default: today, local). */
export const mondayOf = (ymd = localDay()) => {
  const [y, m, d] = ymd.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();   // 0 = Sun
  return addDays(ymd, dow === 0 ? -6 : 1 - dow);
};

export const weekLabel = (monday) => `${fmtDate(monday)} – ${fmtDate(addDays(monday, 6))}`;

export function downloadCsv(filename, headers, rows) {
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = [headers, ...rows].map(r => r.map(esc).join(',')).join('\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}

/** "How this works" strip shown at the top of each manager page. */
export function HowItWorks({ children }) {
  return <div className="ts-how">{children}</div>;
}
