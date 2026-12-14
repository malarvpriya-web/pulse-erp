import { lazy, useEffect, useMemo, useState } from 'react';
import { ReceiptIndianRupee, FileText, Clock, FileMinus, Link2 } from 'lucide-react';
import { TabHub } from '@/components/pulse-ui';
import api from '@/services/api/client';

/**
 * Receivables — all money coming in (rebuilt 2 Dec 26).
 *
 * Was the last Finance hub with a hand-rolled tab strip whose tab was not in
 * the address, so /CustomerOutstanding, /CreditNotes and every "open
 * outstanding" link landed on Invoices. Now the shared TabHub with ?tab=.
 *
 * Online Collection (payment links) moved here from Payments — it is money
 * coming in. It is shown only once a payment gateway is configured; until then
 * only the super admin sees it, because that page explains how to set it up.
 */
const Invoices            = lazy(() => import('./Invoices'));
const CustomerOutstanding = lazy(() => import('./CustomerOutstanding'));
const CreditNotes         = lazy(() => import('./CreditNotes'));
const PaymentGateway      = lazy(() => import('./PaymentGateway'));

export const TABS = [
  { id: 'invoices',     label: 'Invoices',               icon: FileText,  page: 'ReceivablesPage', Component: Invoices },
  { id: 'outstanding',  label: 'Outstanding & Receipts', icon: Clock,     page: 'ReceivablesPage', Component: CustomerOutstanding },
  { id: 'credit-notes', label: 'Credit Notes',           icon: FileMinus, page: 'ReceivablesPage', Component: CreditNotes },
  { id: 'collect',      label: 'Online Collection',      icon: Link2,     page: 'PaymentGateway',  Component: PaymentGateway },
];

export default function ReceivablesPage({ setPage }) {
  const [gatewayOn, setGatewayOn] = useState(null);
  useEffect(() => {
    let live = true;
    api.get('/payments/config-status')
      .then(r => { if (live) setGatewayOn(!!r.data?.configured); })
      .catch(() => { if (live) setGatewayOn(false); });
    return () => { live = false; };
  }, []);

  const tabs = useMemo(() => TABS.map(t => (t.id !== 'collect' ? t : {
    ...t,
    show: ({ hasAnyRole }) => gatewayOn === true || hasAnyRole('super_admin', 'superadmin'),
  })), [gatewayOn]);

  return (
    <TabHub
      icon={ReceiptIndianRupee}
      eyebrow="Finance"
      title="Receivables"
      subtitle="Invoices, who owes us and receipts, credit notes and online payment links"
      tabs={tabs}
      setPage={setPage}
    />
  );
}
