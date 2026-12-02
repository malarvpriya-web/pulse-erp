// Accounting Engine → "Import vouchers" (27 Nov 26).
// A CSV of vouchers — from Tally (Day Book → Export → CSV) or any sheet with
// Date, Voucher No, Ledger, Debit, Credit, Narration columns. Rows are grouped
// by voucher number; a row with no voucher number continues the one above (Tally
// writes the date and number only on a voucher's first row). Ledgers are matched
// by code, then by name. Nothing is posted: every voucher becomes a DRAFT that a
// second person posts.
import { useMemo, useState } from 'react';
import api from '@/services/api/client';
import { parseCsv, parseAmount, parseDate } from '../bankStatementCsv';

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const inr = (n) => `₹${(Number(n) || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

export function vouchersFromCsv(text, accounts) {
  const rows = parseCsv(text);
  const hIdx = rows.findIndex(r => r.some(c => /date/i.test(c)) && r.some(c => /debit|dr\b/i.test(c)) && r.some(c => /credit|cr\b/i.test(c)));
  if (hIdx < 0) return { error: 'Could not find Date, Debit and Credit columns.' };
  const h = rows[hIdx].map(c => c.toLowerCase().trim());
  const at = (re) => h.findIndex(c => re.test(c));
  const ci = { date: at(/date/), ref: at(/vch|voucher\s*(no|number)|^ref/), code: at(/^(code|ledger code|account code)$/),
    ledger: at(/ledger|particulars|account(?!\s*code)/), dr: at(/debit|^dr/), cr: at(/credit|^cr/), narr: at(/narration|remarks|description/) };
  if (ci.ref < 0) return { error: 'Could not find a Voucher No column.' };
  const byCode = new Map(accounts.map(a => [String(a.code).trim(), a]));
  const byName = new Map(accounts.map(a => [norm(a.name), a]));
  const vouchers = []; const unmatched = new Set(); let cur = null;
  for (const r of rows.slice(hIdx + 1)) {
    const ref = String(r[ci.ref] || '').trim();
    if (ref) {
      cur = { ref, date: parseDate(r[ci.date]), narration: ci.narr >= 0 ? (r[ci.narr] || '') : '', lines: [] };
      vouchers.push(cur);
    }
    if (!cur) continue;
    const debit = Math.abs(parseAmount(r[ci.dr])), credit = Math.abs(parseAmount(r[ci.cr]));
    if (!debit && !credit) continue;
    const ledger = ci.ledger >= 0 ? r[ci.ledger] : '';
    const a = (ci.code >= 0 && byCode.get(String(r[ci.code]).trim())) || byName.get(norm(ledger));
    if (!a) { unmatched.add(ledger || r[ci.code] || '?'); continue; }
    cur.lines.push({ account_id: a.id, code: a.code, name: a.name, debit, credit });
  }
  const problems = vouchers.flatMap(v => {
    const dr = v.lines.reduce((t, l) => t + l.debit, 0), cr = v.lines.reduce((t, l) => t + l.credit, 0);
    const p = [];
    if (!v.date) p.push(`${v.ref}: date unreadable`);
    if (Math.round(dr * 100) !== Math.round(cr * 100)) p.push(`${v.ref}: debit ${inr(dr)} ≠ credit ${inr(cr)}`);
    return p;
  });
  return { vouchers, unmatched: [...unmatched], problems };
}

export default function VoucherImport({ accounts, onClose, onImported }) {
  const [res, setRes] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const totals = useMemo(() => (res?.vouchers || []).reduce((t, v) => t + v.lines.reduce((s, l) => s + l.debit, 0), 0), [res]);
  const blocked = !res?.vouchers?.length || res.unmatched?.length || res.problems?.length;

  const onFile = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => { setMsg(''); setRes(vouchersFromCsv(String(ev.target.result || ''), accounts)); };
    reader.readAsText(file);
    e.target.value = '';
  };

  const submit = async () => {
    setBusy(true); setMsg('');
    try {
      const r = await api.post('/accounting/journal-entries/import', {
        vouchers: res.vouchers.map(v => ({ ref: v.ref, date: v.date, narration: v.narration, lines: v.lines.map(l => ({ account_id: l.account_id, debit: l.debit, credit: l.credit })) })),
      });
      onImported?.(`${r.data.imported} vouchers imported as drafts — someone else with posting rights now posts them.`);
    } catch (err) {
      setMsg([err.response?.data?.error || 'Import failed.', ...(err.response?.data?.problems || [])].join(' '));
    } finally { setBusy(false); }
  };

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center' }} onClick={onClose}>
      <div style={{ background: '#fff', borderRadius: 14, width: 720, maxWidth: 'calc(100vw - 32px)', maxHeight: 'calc(100vh - 48px)', overflowY: 'auto', padding: 22 }} onClick={e => e.stopPropagation()}>
        <h3 style={{ margin: '0 0 4px', color: '#1e1b4b' }}>Import vouchers</h3>
        <p style={{ margin: '0 0 14px', color: '#6b7280', fontSize: 13 }}>
          CSV with Date, Voucher No, Ledger (or Code), Debit, Credit, Narration — from Tally: Day Book → Export → CSV.
          Vouchers come in as drafts; a second person posts them. A voucher number already imported is refused.
        </p>
        <label className="pulse-btn-secondary" style={{ cursor: 'pointer', display: 'inline-block' }}>Choose CSV file
          <input type="file" accept=".csv" onChange={onFile} style={{ display: 'none' }} />
        </label>
        {res?.error && <p style={{ color: '#dc2626', fontSize: 13 }}>{res.error}</p>}
        {res?.vouchers && (
          <div style={{ marginTop: 14, fontSize: 13, color: '#374151' }}>
            <p><strong>{res.vouchers.length}</strong> vouchers, total {inr(totals)}.</p>
            {res.unmatched.length > 0 && (
              <div style={{ padding: 12, background: '#fef2f2', borderRadius: 8, color: '#991b1b', marginBottom: 8 }}>
                <strong>{res.unmatched.length} ledger(s) are not in your chart of accounts.</strong> Add them (or fix the names), then choose the file again:
                <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>{res.unmatched.slice(0, 20).map(u => <li key={u}>{u}</li>)}</ul>
              </div>
            )}
            {res.problems.length > 0 && (
              <div style={{ padding: 12, background: '#fffbeb', borderRadius: 8, color: '#92400e' }}>
                <strong>{res.problems.length} voucher(s) need fixing in the file:</strong>
                <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>{res.problems.slice(0, 20).map(p => <li key={p}>{p}</li>)}</ul>
              </div>
            )}
          </div>
        )}
        {msg && <p style={{ color: '#dc2626', fontSize: 13 }}>{msg}</p>}
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
          <button className="pulse-btn-secondary" onClick={onClose}>Cancel</button>
          <button className="pulse-btn-primary" disabled={!!blocked || busy} onClick={submit}>{busy ? 'Importing…' : 'Import as drafts'}</button>
        </div>
      </div>
    </div>
  );
}
