import { lazy } from 'react';
import { Landmark, Wallet, BookText, ArrowLeftRight } from 'lucide-react';
import { TabHub } from '@/components/pulse-ui';

/**
 * Bank & Cash — one place for the company's bank and cash (2 Dec 26).
 *
 * Bank accounts and reconciliation used to be a tab of Payments, while the
 * cash/bank book and contra (bank ↔ cash transfers) were slots inside the
 * Accounting Engine — three screens about the same balances.
 * /BankAccounts redirects here.
 */
const BankAccounts = lazy(() => import('./BankAccounts'));
const AccountingEngine = lazy(() => import('./AccountingEngine'));

const CashBankBook = (p) => <AccountingEngine {...p} only={[8]} />;
const Contra       = (p) => <AccountingEngine {...p} only={[6]} />;

export const TABS = [
  { id: 'bank',   label: 'Bank Accounts & Reconciliation', icon: Landmark,       page: 'BankAccounts', Component: BankAccounts },
  { id: 'book',   label: 'Cash / Bank Book',               icon: BookText,       page: 'BankCash',     Component: CashBankBook },
  { id: 'contra', label: 'Contra (Bank ↔ Cash)',           icon: ArrowLeftRight, page: 'BankCash',     Component: Contra },
];

export default function BankCash({ setPage }) {
  return (
    <TabHub
      icon={Wallet}
      eyebrow="Finance"
      title="Bank & Cash"
      subtitle="Bank accounts, statement reconciliation, the cash and bank book, and transfers between bank and cash"
      tabs={TABS}
      setPage={setPage}
    />
  );
}
