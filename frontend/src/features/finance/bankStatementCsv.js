// Bank statement CSV → statement lines (27 Nov 26).
// Indian bank exports (SBI, HDFC, ICICI, Axis…) differ in column order and
// names, quote fields that contain commas, write amounts as "1,25,000.00" and
// dates as DD/MM/YYYY, DD-MM-YY or 05-Nov-2026. Columns are found by their
// header names, not their position. A row whose date cannot be read is skipped
// and counted — never given today's date.

/** RFC-4180-ish split: handles quotes, escaped quotes and CRLF. */
export function parseCsv(text) {
  const rows = []; let row = []; let cell = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell.trim()); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell.trim()); cell = '';
      if (row.some(c => c !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell.trim());
  if (row.some(c => c !== '')) rows.push(row);
  return rows;
}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n) => String(n).padStart(2, '0');

/** Returns 'YYYY-MM-DD' or null. Day-first, as Indian statements are. */
export function parseDate(s) {
  const v = String(s || '').trim();
  let m = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return valid(+m[1], +m[2], +m[3]);
  m = v.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/);
  if (m) return valid(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[2], +m[1]);
  m = v.match(/^(\d{1,2})[\s/-]([A-Za-z]{3})[A-Za-z]*[\s/-](\d{2,4})$/);
  if (m && MONTHS[m[2].toLowerCase()]) return valid(m[3].length === 2 ? 2000 + +m[3] : +m[3], MONTHS[m[2].toLowerCase()], +m[1]);
  return null;
}
function valid(y, mo, d) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCDate() === d ? `${y}-${pad(mo)}-${pad(d)}` : null;
}

/** "1,25,000.00" / "(500)" / "500 Dr" → number; blank → 0. */
export function parseAmount(s) {
  let v = String(s ?? '').trim();
  if (!v || v === '-') return 0;
  const neg = /^\(.*\)$/.test(v) || /\bdr\.?$/i.test(v);
  v = v.replace(/[(),₹\s]|cr\.?$|dr\.?$/gi, '');
  const n = parseFloat(v);
  return Number.isFinite(n) ? (neg ? -Math.abs(n) : n) : 0;
}

const FIND = {
  date:   /^(txn|transaction|tran|value)?\s*date$|^date$/i,
  desc:   /narration|description|particulars|remarks|details/i,
  debit:  /withdrawal|debit|^dr\.?$|paid out/i,
  credit: /deposit|credit|^cr\.?$|paid in/i,
  amount: /^amount/i,
  type:   /^(dr\s*\/\s*cr|cr\s*\/\s*dr|type)$/i,
  balance: /balance/i,
  ref:    /ref|cheque|chq|utr/i,
};

/**
 * @returns {{ lines: Array, skipped: number, header: string[]|null }}
 * Each line: { date, description, debit, credit, balance, reference }.
 */
export function statementLinesFromCsv(text) {
  const rows = parseCsv(text);
  // Banks put account details above the table: the header is the first row
  // that names a date column and a description or amount column.
  const hIdx = rows.findIndex(r => r.some(c => FIND.date.test(c)) && r.some(c => FIND.desc.test(c) || FIND.debit.test(c) || FIND.amount.test(c)));
  let col;
  let body;
  if (hIdx >= 0) {
    const h = rows[hIdx];
    const at = (re, not) => h.findIndex(c => re.test(c) && !(not && not.test(c)));
    col = {
      date: at(FIND.date), desc: at(FIND.desc), debit: at(FIND.debit, FIND.balance), credit: at(FIND.credit, FIND.balance),
      amount: at(FIND.amount), type: at(FIND.type), balance: at(FIND.balance), ref: at(FIND.ref),
    };
    body = rows.slice(hIdx + 1);
  } else {
    // No recognisable header: the old fixed order date, description, debit, credit, balance.
    col = { date: 0, desc: 1, debit: 2, credit: 3, amount: -1, type: -1, balance: 4, ref: -1 };
    body = rows.slice(1);
  }
  const lines = []; let skipped = 0;
  for (const r of body) {
    const date = parseDate(r[col.date]);
    if (!date) { skipped++; continue; }
    let debit = col.debit >= 0 ? Math.abs(parseAmount(r[col.debit])) : 0;
    let credit = col.credit >= 0 ? Math.abs(parseAmount(r[col.credit])) : 0;
    if (col.debit < 0 && col.credit < 0 && col.amount >= 0) {
      const a = parseAmount(r[col.amount]);
      const t = col.type >= 0 ? String(r[col.type]).toLowerCase() : '';
      if (t.startsWith('d') || (!t && a < 0)) debit = Math.abs(a); else credit = Math.abs(a);
    }
    if (!debit && !credit) { skipped++; continue; }
    lines.push({
      date, description: col.desc >= 0 ? (r[col.desc] || '') : '', debit, credit,
      balance: col.balance >= 0 && r[col.balance] ? parseAmount(r[col.balance]) : null,
      reference: col.ref >= 0 ? (r[col.ref] || null) : null,
    });
  }
  return { lines, skipped, header: hIdx >= 0 ? rows[hIdx] : null };
}
