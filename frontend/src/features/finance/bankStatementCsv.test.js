import { describe, it, expect } from 'vitest';
import { statementLinesFromCsv, parseDate, parseAmount } from './bankStatementCsv';

describe('bank statement CSV', () => {
  it('reads an HDFC-style export with account details above the table', () => {
    const csv = [
      'Account No,50100012345678',
      'Statement From,01/11/2026,To,30/11/2026',
      '',
      'Date,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance',
      '05/11/26,"NEFT-ACME, PUNE",UTR123,05/11/26,"1,25,000.00",,"8,75,000.00"',
      '06/11/26,UPI-SALES,UPI9,06/11/26,,"50,000.00","9,25,000.00"',
      'Opening Balance,,,,,,',
    ].join('\r\n');
    const { lines, skipped } = statementLinesFromCsv(csv);
    expect(lines).toEqual([
      { date: '2026-11-05', description: 'NEFT-ACME, PUNE', debit: 125000, credit: 0, balance: 875000, reference: 'UTR123' },
      { date: '2026-11-06', description: 'UPI-SALES', debit: 0, credit: 50000, balance: 925000, reference: 'UPI9' },
    ]);
    expect(skipped).toBe(1);
  });

  it('reads a single amount column with a Dr/Cr type', () => {
    const csv = 'Txn Date,Description,Amount,Dr/Cr,Balance\n05-Nov-2026,Rent,20000,DR,100000\n06-Nov-2026,Receipt,5000,CR,105000';
    const { lines } = statementLinesFromCsv(csv);
    expect(lines.map(l => [l.date, l.debit, l.credit])).toEqual([['2026-11-05', 20000, 0], ['2026-11-06', 0, 5000]]);
  });

  it('never invents a date', () => {
    expect(parseDate('')).toBeNull();
    expect(parseDate('31/02/2026')).toBeNull();
    expect(parseDate('2026-11-05')).toBe('2026-11-05');
    expect(parseAmount('(1,000)')).toBe(-1000);
  });
});

import { matchTrialBalance } from './components/OpeningBalanceImport';
describe('opening balance import', () => {
  it('matches a Tally trial balance by name and lists what it cannot match', () => {
    const csv = 'Trial Balance,,\nParticulars,Debit,Credit\nCash & Bank,"2,50,000.00",\nAccounts Payable,,"1,00,000.00"\nSuspense Ledger X,500,\nGrand Total,"2,50,500.00","1,00,000.00"';
    const accounts = [{ id: 1, code: '1001', name: 'Cash & Bank' }, { id: 2, code: '2001', name: 'Accounts Payable' }];
    const r = matchTrialBalance(csv, accounts);
    expect(r.matched).toEqual([
      { account_id: 1, code: '1001', name: 'Cash & Bank', debit: 250000, credit: 0 },
      { account_id: 2, code: '2001', name: 'Accounts Payable', debit: 0, credit: 100000 },
    ]);
    expect(r.unmatched.map(u => u.name)).toEqual(['Suspense Ledger X']);
  });
});

import { parse2b } from './components/Gstr2bPanel';
describe('GSTR-2B parser', () => {
  it('reads the portal JSON', () => {
    const j = JSON.stringify({ data: { docdata: { b2b: [{ ctin: '33AAACX1234A1Z5', trdnm: 'ACME', inv: [{ inum: 'INV/77', dt: '05-10-2026', val: 11800, items: [{ txval: 10000, igst: 0, cgst: 900, sgst: 900 }] }] }] } } });
    expect(parse2b(j)).toEqual([{ gstin: '33AAACX1234A1Z5', supplier: 'ACME', invoice_number: 'INV/77', invoice_date: '2026-10-05', taxable: 10000, igst: 0, cgst: 900, sgst: 900 }]);
  });
  it('reads a CSV', () => {
    const r = parse2b('GSTIN of supplier,Invoice number,Invoice Date,Taxable Value,Integrated Tax,Central Tax,State/UT Tax\n33AAACX1234A1Z5,INV/78,06/10/2026,"5,000",900,0,0');
    expect(r[0]).toMatchObject({ invoice_number: 'INV/78', invoice_date: '2026-10-06', taxable: 5000, igst: 900 });
  });
});

import { monthOf, monthlyTotalsFromCsv } from './components/GrowthPanel';
import { vouchersFromCsv } from './components/VoucherImport';
describe('last-year monthly totals', () => {
  it('reads month formats and columns by name', () => {
    expect(['Apr-2025', 'April 2025', '2025-04', '04/2025', "Apr'25"].map(monthOf)).toEqual(Array(5).fill('2025-04-01'));
    const m = monthlyTotalsFromCsv('Month,Revenue,Cost of goods,Operating expenses,Other income,Depreciation,Interest,Tax\nApr-2025,"12,00,000","7,00,000","2,50,000",0,"20,000","5,000",0');
    expect(m['2025-04-01']).toEqual({ revenue: 1200000, cost_of_goods: 700000, operating_expense: 250000, other_income: 0, depreciation: 20000, finance_cost: 5000, tax: 0 });
  });
});
describe('voucher import', () => {
  it('groups Tally day-book rows by voucher and lists unknown ledgers', () => {
    const csv = 'Date,Vch No,Particulars,Debit,Credit,Narration\n01-04-2025,J1,Cash & Bank,"1,000",,Opening cash\n,,Accounts Payable,,"1,000",\n02-04-2025,J2,Cash & Bank,50,,\n,,Mystery Ledger,,50,';
    const accounts = [{ id: 1, code: '1001', name: 'Cash & Bank' }, { id: 2, code: '2001', name: 'Accounts Payable' }];
    const r = vouchersFromCsv(csv, accounts);
    expect(r.vouchers[0]).toMatchObject({ ref: 'J1', date: '2025-04-01', lines: [{ account_id: 1, debit: 1000 }, { account_id: 2, credit: 1000 }] });
    expect(r.unmatched).toEqual(['Mystery Ledger']);
    expect(r.problems).toEqual(['J2: debit ₹50 ≠ credit ₹0']);
  });
});
