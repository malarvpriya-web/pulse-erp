/**
 * /AccountDetail?id=<account id> → that customer's Customer 360 (8 Dec 26).
 *
 * Account Detail was a second customer page: 6 of its 8 tabs repeated Customer
 * 360. Its two unique parts — Account team and Parent / child hierarchy — are
 * Customer 360 → Account team now. Old links and bookmarks still land on the
 * right customer.
 */
import { useEffect, useState } from 'react';
import { Navigate, useSearchParams } from 'react-router-dom';
import api from '@/services/api/client';

export default function AccountDetailRedirect() {
  const [sp] = useSearchParams();
  const id = sp.get('id');
  const [to, setTo] = useState(null);
  useEffect(() => {
    if (!id) { setTo('/CRMCustomers?tab=accounts'); return; }
    api.get(`/crm/accounts/${id}`)
      .then(r => {
        const party = r.data?.account?.party_id;
        setTo(party ? `/CRMCustomers?tab=c360&party_id=${party}` : '/CRMCustomers?tab=accounts');
      })
      .catch(() => setTo('/CRMCustomers?tab=accounts'));
  }, [id]);
  return to ? <Navigate to={to} replace /> : <div style={{ padding: 24 }}>Opening the customer…</div>;
}
