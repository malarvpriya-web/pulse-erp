import { lazy } from 'react';
import {
  BookOpen as IcBookOpen, CalendarCheck as IcCalendarCheck, Layers as IcLayers, ListTree as IcListTree,
  NotebookPen, BookText, Repeat, Percent, Globe,
} from 'lucide-react';
import { TabHub } from '@/components/pulse-ui';

/**
 * Accounting — the books (rebuilt 2 Dec 26, Finance module review).
 *
 * Every tab is one job. The Accounting Engine used to be a tab with ITS OWN
 * tab strip of eight slots inside this hub; its slots are now hub tabs of their
 * own (via the `only` prop), and the ones that are about money in the bank went
 * to Bank & Cash (Cash/Bank Book, Contra) and Payments (Cheque Print). Day Book
 * was folded into Journal Entries (voucher-type filter + Today). Forex moved
 * here from Payments: revaluation posts journals, it is not a payment.
 *
 * The AccountingEngine NAV row keeps `inHub: 'FinanceAccounting'`; the tabs
 * below carry page 'AccountingEngine' so the same permission gate applies.
 * Deep links: ?tab=ledger&gl=<account>&from=&to= opens one account's ledger.
 */
const AccountingEngine = lazy(() => import('./AccountingEngine'));
const ChartOfAccounts = lazy(() => import('./ChartOfAccounts'));
const PeriodClosing = lazy(() => import('./PeriodClosing'));
const CostCenters = lazy(() => import('./CostCenters'));
const ForexManagement = lazy(() => import('./ForexManagement'));

const Journals  = (p) => <AccountingEngine {...p} only={[0]} />;
const Ledger    = (p) => <AccountingEngine {...p} only={[4]} />;
const Recurring = (p) => <AccountingEngine {...p} only={[10]} />;
const Interest  = (p) => <AccountingEngine {...p} only={[9]} />;

export const TABS = [
  { id: 'journals',  label: 'Journal Entries',    icon: NotebookPen,     page: 'AccountingEngine', Component: Journals },
  { id: 'ledger',    label: 'General Ledger',     icon: BookText,        page: 'AccountingEngine', Component: Ledger },
  { id: 'recurring', label: 'Recurring & Special', icon: Repeat,         page: 'AccountingEngine', Component: Recurring },
  { id: 'coa',       label: 'Chart of Accounts',  icon: IcListTree,      page: 'ChartOfAccounts',  Component: ChartOfAccounts },
  { id: 'cc',        label: 'Cost Centres',       icon: IcLayers,        page: 'CostCenters',      Component: CostCenters },
  { id: 'interest',  label: 'Interest',           icon: Percent,         page: 'AccountingEngine', Component: Interest },
  { id: 'forex',     label: 'Forex',              icon: Globe,           page: 'ForexManagement',  Component: ForexManagement },
  { id: 'close',     label: 'Period Close',       icon: IcCalendarCheck, page: 'PeriodClosing',    Component: PeriodClosing },
];

export default function FinanceAccounting({ setPage }) {
  return (
    <TabHub
      icon={IcBookOpen}
      eyebrow="Finance"
      title="Accounting"
      subtitle="Journal entries, ledgers, chart of accounts, cost centres, forex and month-end close"
      tabs={TABS}
      setPage={setPage}
    />
  );
}
