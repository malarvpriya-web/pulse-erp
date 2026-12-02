// Chart of Accounts → "Import opening balances" (27 Nov 26).
// Takes a trial balance exported from Tally (Particulars, Debit, Credit) or any
// sheet with Code / Name and Debit / Credit columns, matches each row to a
// ledger by code, then by name, shows what will be posted, and posts ONE
// opening journal (POST /accounting/opening-balances). Rows that match no
// ledger are listed, never guessed.
import { useMemo, useState } from 'react';
import api from '@/services/api/client';
import { parseCsv, parseAmount } from '../bankStatementCsv';

const inr = (n) => `₹${(Number(n) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

export function matchTrialBalance(text, accounts) {
  const rows = parseCsv(text);
  const hIdx = rows.findIndex(r => r.some(c => /debit|dr\b/i.test(c)) && r.some(c => /credit|cr\b/i.test(c)));
  if (hIdx < 0) return { error: 'Could not find Debit and Credit columns in the file.' };
  const h = rows[hIdx].map(c => c.toLowerCase());
  const at = (re) => h.findIndex(c => re.test(c));
  const ci = { code: at(/^(code|ledger code|account code|a\/c code)$/), name: at(/particulars|ledger|account|name/), dr: at(/debit|^dr/), cr: at(/credit|^cr/) };
  const byCode = new Map(accounts.map(a => [String(a.code).trim(), a]));
  const byName = new Map(accounts.map(a => [norm(a.name), a]));
  const matched = []; const unmatched = [];
  for (const r of rows.slice(hIdx + 1)) {
    const name = ci.name >= 0 ? r[ci.name] : '';
    if (/^(grand\s*)?total$/i.test(String(name).trim())) continue;
    const debit = Math.abs(parseAmount(r[ci.dr])), credit = Math.abs(parseAmount(r[ci.cr]));
    if (!debit && !credit) continue;
    const acc = (ci.code >= 0 && byCode.get(String(r[ci.code]).trim())) || byName.get(norm(name));
    if (acc) matched.push({ account_id: acc.id, code: acc.code, name: acc.name, debit, credit });
    else unmatched.push({ name: name || (ci.code >= 0 ? r[ci.code] : '?'), debit, credit });
  }
  return { matched, unmatched };
}

export default function OpeningBalanceImport({ accounts, onClose, onPosted }) {
  const [asOf, setAsOf] = useState('');
  const [result, setResult] = useState(null);
  const [posting, setPosting] = useState(false);
  const [msg, setMsg] = useState('');

  const totals = useMemo(() => {
    const m = result?.matched || [];
    const dr = m.reduce((s, r) => s + r.debit, 0), cr = m.reduce((s, r) => s + r.credit, 0);
    return { dr, cr, diff: Math.round((dr - cr) * 100) / 100 };
  }, [result]);

  const onFile = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => { setMsg(''); setResult(matchTrialBalance(String(ev.target.result || ''), accounts)); };
    reader.readAsText(file);
    e.target.value = '';
  };

  const post = async () => {
    setPosting(true); setMsg('');
    try {
      const r = await api.post('/accounting/opening-balances', {
        as_of_date: asOf,
        balances: result.matched.map(m => ({ account_id: m.account_id, debit: m.debit, credit: m.credit })),
        description: `Opening balances as of ${asOf} (imported)`,
      });
      onPosted?.(r.data?.message || 'Opening balances posted');
    } catch (err) { setMsg(err.response?.data?.error || 'Could not post opening balances.'); }
    finally { setPosting(false); }
  };

  const th = { textAlign: 'left', padding: '6px 8px', fontSize: 12, color: '#6b7280', borderBottom: '1px solid #e9e4ff' };
  const td = { padding: '6px 8px', fontSize: 13, borderBottom: '1px solid #f5f3ff' };
  const tdR = { ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums' };

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center' }} onClick={onClose}>
      <div style={{ background: '#fff', borderRadius: 14, width: 760, maxWidth: 'calc(100vw - 32px)', maxHeight: 'calc(100vh - 48px)', overflowY: 'auto', padding: 22 }} onClick={e => e.stopPropagation()}>
        <h3 style={{ margin: '0 0 4px', color: '#1e1b4b' }}>Import opening balances</h3>
        <p style={{ margin: '0 0 14px', color: '#6b7280', fontSize: 13 }}>
          Upload a trial balance as CSV — from Tally: Display → Trial Balance → Export → CSV. Each row is matched to a ledger by code, then by name.
          Balances post as one opening journal; any difference goes to account 3001.
        </p>
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 14 }}>
          <label style={{ fontSize: 12.5, color: '#374151' }}>Balances as at
            <input type="date" value={asOf} onChange={e => setAsOf(e.target.value)} style={{ display: 'block', padding: '6px 8px', border: '1px solid #e5e7eb', borderRadius: 6 }} />
          </label>
          <label className="coa-btn-outline" style={{ cursor: 'pointer' }}>Choose CSV file
            <input type="file" accept=".csv" onChange={onFile} style={{ display: 'none' }} />
          </label>
        </div>
        {result?.error && <p style={{ color: '#dc2626', fontSize: 13 }}>{result.error}</p>}
        {result?.matched && (
          <>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead><tr><th style={th}>Code</th><th style={th}>Ledger</th><th style={{ ...th, textAlign: 'right' }}>Debit</th><th style={{ ...th, textAlign: 'right' }}>Credit</th></tr></thead>
              <tbody>
                {result.matched.map((m, i) => (
                  <tr key={i}><td style={td}>{m.code}</td><td style={td}>{m.name}</td><td style={tdR}>{m.debit ? inr(m.debit) : ''}</td><td style={tdR}>{m.credit ? inr(m.credit) : ''}</td></tr>
                ))}
                <tr style={{ fontWeight: 600, background: '#f8f6ff' }}><td style={td} colSpan={2}>Total ({result.matched.length} ledgers)</td><td style={tdR}>{inr(totals.dr)}</td><td style={tdR}>{inr(totals.cr)}</td></tr>
              </tbody>
            </table>
            {totals.diff !== 0 && <p style={{ color: '#92400e', fontSize: 13 }}>Debit and credit differ by {inr(Math.abs(totals.diff))}; it will be posted to 3001. Check the file if you did not expect a difference.</p>}
            {result.unmatched.length > 0 && (
              <div style={{ marginTop: 12, padding: 12, background: '#fef2f2', borderRadius: 8, fontSize: 13, color: '#991b1b' }}>
                <strong>{result.unmatched.length} row(s) match no ledger and will NOT be posted.</strong> Add these ledgers first (or fix their names), then import again:
                <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>{result.unmatched.map((u, i) => <li key={i}>{u.name} — Dr {inr(u.debit)} / Cr {inr(u.credit)}</li>)}</ul>
              </div>
            )}
          </>
        )}
        {msg && <p style={{ color: '#dc2626', fontSize: 13 }}>{msg}</p>}
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
          <button className="coa-btn-outline" onClick={onClose}>Cancel</button>
          <button className="coa-btn-primary" disabled={!asOf || !result?.matched?.length || posting} onClick={post}>
            {posting ? 'Posting…' : 'Post opening balances'}
          </button>
        </div>
      </div>
    </div>
  );
}
