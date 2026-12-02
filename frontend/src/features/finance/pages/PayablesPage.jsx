import { lazy } from 'react';
import { ReceiptIndianRupee, FileText, Clock, FileMinus, BarChart3 } from 'lucide-react';
import { TabHub } from '@/components/pulse-ui';

/**
 * Payables — Finance hub for what the company owes its suppliers (rebuilt 2 Dec 26).
 *
 * Before: a hand-rolled tab strip whose every tab drew ANOTHER hero inside the
 * page (Bills, AP Ageing, Purchase Report each had a PageShell), so the page
 * stacked hero / strip / hero; the tab was not in the URL, so every redirect
 * (/SupplierBills, /DebitNotes, Financial Reports' "open bills for X") landed
 * on Bills; and Debit Notes existed twice — an inline copy here and
 * DebitNotes.jsx — both on a free-text supplier. Now the shared TabHub (as Tax
 * & Compliance and Accounting): one hero, tabs in it, ?tab= deep links. The
 * children render plain content.
 *
 *   Bills → approve → (posted to AP) → pay / debit note → Ageing / Report
 */
const SupplierBills       = lazy(() => import('./SupplierBills'));
const SupplierOutstanding = lazy(() => import('./SupplierOutstanding'));
const DebitNotes          = lazy(() => import('./DebitNotes'));
const ReportPurchase      = lazy(() => import('./ReportPurchase'));

export const TABS = [
  { id: 'bills',           label: 'Supplier Bills', icon: FileText,  page: 'PayablesPage', Component: SupplierBills },
  { id: 'outstanding',     label: 'AP Ageing',      icon: Clock,     page: 'PayablesPage', Component: SupplierOutstanding },
  { id: 'debit-notes',     label: 'Debit Notes',    icon: FileMinus, page: 'PayablesPage', Component: DebitNotes },
  { id: 'purchase-report', label: 'Purchase Report',icon: BarChart3, page: 'PayablesPage', Component: ReportPurchase },
];

export default function PayablesPage({ setPage }) {
  return (
    <TabHub
      icon={ReceiptIndianRupee}
      eyebrow="Finance"
      title="Payables"
      subtitle="Supplier bills, approvals and payments, AP ageing, debit notes and purchase reporting"
      tabs={TABS}
      setPage={setPage}
    />
  );
}
