import { lazy } from 'react';
import { Send, ClipboardCheck, Layers, FileCheck2, Printer } from 'lucide-react';
import { TabHub } from '@/components/pulse-ui';

/**
 * Payments — all money going out, in the order it happens (2 Dec 26).
 *
 *   Daily Payment Request (Finance lists, super admin approves)
 *     → Payment Batches (pay many suppliers, bank file)
 *     → Cheques & PDC / Cheque Print
 *
 * Daily Payment Request used to be its own menu row; Bank Accounts moved to
 * Bank & Cash, Forex to Accounting and online Payment Collection (money IN) to
 * Receivables. Page key stays 'PaymentBatch' so bookmarks and Page Access
 * grants still resolve. /DailyPaymentRequest and /PDCManagement redirect here.
 */
const DailyPaymentRequest = lazy(() => import('./DailyPaymentRequest'));
const PaymentBatch = lazy(() => import('./PaymentBatch'));
const PDCManagement = lazy(() => import('./PDCManagement'));
const AccountingEngine = lazy(() => import('./AccountingEngine'));

const ChequePrint = (p) => <AccountingEngine {...p} only={[11]} />;

export const TABS = [
  { id: 'request', label: 'Daily Payment Request', icon: ClipboardCheck, page: 'DailyPaymentRequest', Component: DailyPaymentRequest },
  { id: 'batches', label: 'Payment Batches',       icon: Layers,         page: 'PaymentBatch',        Component: PaymentBatch },
  { id: 'cheques', label: 'Cheques & PDC',         icon: FileCheck2,     page: 'PDCManagement',       Component: PDCManagement },
  { id: 'print',   label: 'Cheque Print',          icon: Printer,        page: 'PaymentBatch',        Component: ChequePrint },
];

export default function PaymentsHub({ setPage }) {
  return (
    <TabHub
      icon={Send}
      eyebrow="Finance"
      title="Payments"
      subtitle="What we pay: today's request for approval, payment batches, cheques and post-dated cheques"
      tabs={TABS}
      setPage={setPage}
    />
  );
}
