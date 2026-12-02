// Shared by the Payables tabs (Bills, AP Ageing, Debit Notes, Purchase Report).
import { localDate } from '../../financeUtils';

/** Dates from the API come as 'YYYY-MM-DD' or ISO — show DD Mon YY, never shifted a day. */
export const fmtDate = (d) => {
  if (!d) return '—';
  const s = String(d);
  const dt = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00`) : new Date(s);
  return Number.isNaN(dt.getTime()) ? '—' : dt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' });
};

/** The local calendar day of an API date (an ISO timestamp is a UTC instant). */
export const dayOf = (d) => {
  if (!d) return null;
  const s = String(d);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const dt = new Date(s);
  return Number.isNaN(dt.getTime()) ? null : localDate(dt);
};

export const money = (v) => `₹${Number(v || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

const OPEN_EXCLUDED = ['draft', 'pending', 'rejected', 'paid', 'cancelled', 'void'];

/**
 * What a bill IS right now. The database keeps draft / pending / approved /
 * rejected / paid; "overdue" and "part-paid" are facts about an approved bill's
 * balance and due date, so they are derived here (nothing writes them).
 */
export function billStatus(b) {
  const s = String(b?.status || '').toLowerCase();
  if (['draft', 'pending', 'rejected', 'paid', 'cancelled', 'void'].includes(s)) return s;
  const bal = Number(b?.balance || 0);
  if (bal <= 0.005) return 'paid';
  const due = dayOf(b?.due_date);
  if (due && due < localDate()) return 'overdue';
  if (Number(b?.paid_amount || 0) > 0) return 'part_paid';
  return 'approved';
}

export const isOpenBill = (b) => !OPEN_EXCLUDED.includes(String(b?.status || '').toLowerCase()) && Number(b?.balance || 0) > 0.005;

export const STATUS_META = {
  draft:     { label: 'Draft',            bg: '#f3f4f6', color: '#4b5563' },
  pending:   { label: 'Awaiting approval', bg: '#ede9fe', color: '#5b21b6' },
  approved:  { label: 'Approved · unpaid', bg: '#e0e7ff', color: '#3730a3' },
  part_paid: { label: 'Part-paid',        bg: '#fef3c7', color: '#92400e' },
  overdue:   { label: 'Overdue',          bg: '#fee2e2', color: '#b91c1c' },
  paid:      { label: 'Paid',             bg: '#dcfce7', color: '#15803d' },
  rejected:  { label: 'Rejected',         bg: '#fee2e2', color: '#991b1b' },
  cancelled: { label: 'Cancelled',        bg: '#f3f4f6', color: '#9ca3af' },
  issued:    { label: 'Issued',           bg: '#dcfce7', color: '#15803d' },
};

export const statusStyle = (key) => {
  const m = STATUS_META[key] || { bg: '#f3f4f6', color: '#4b5563' };
  return { background: m.bg, color: m.color, padding: '2px 9px', borderRadius: 999, fontSize: 11, fontWeight: 600, whiteSpace: 'nowrap', display: 'inline-block' };
};
export const statusLabel = (key) => STATUS_META[key]?.label || (key ? key.charAt(0).toUpperCase() + key.slice(1) : '—');

export const errText = (e, fallback) => e?.response?.data?.error || e?.message || fallback;

export function downloadCsv(filename, rows) {
  const csv = rows.map(r => r.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
  const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}
