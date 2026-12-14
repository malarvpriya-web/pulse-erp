import { lazy } from 'react';
import { Route, Mail, Globe } from 'lucide-react';
import { TabHub } from '@/components/pulse-ui';

/**
 * Journeys & Forms — hub for Marketing → Journeys & Forms (8 Dec 26).
 *
 *   Journeys          — e-mail nurture sequences; a sequence can enrol enquiries
 *                       automatically when they reach a status
 *   Web-to-Lead Forms — website forms that create enquiries tagged with a
 *                       campaign. Moved here from CRM → Analysis: capturing
 *                       leads for a campaign is Marketing's job.
 *
 * Old links (/MarketingJourneys, /WebLeadForms) land on the tabs. Both pages
 * keep their NAV_ITEMS entries (inHub: 'LeadCapture').
 */
const MarketingJourneys = lazy(() => import('@/features/crm/pages/MarketingJourneys'));
const WebLeadForms = lazy(() => import('@/features/crm/pages/WebLeadForms'));

export const TABS = [
  { id: 'journeys', label: 'Journeys',          icon: Mail,  page: 'MarketingJourneys', Component: MarketingJourneys },
  { id: 'forms',    label: 'Web-to-Lead Forms', icon: Globe, page: 'WebLeadForms',      Component: WebLeadForms },
];

export default function LeadCapture({ setPage }) {
  return (
    <TabHub
      icon={Route}
      eyebrow="Marketing"
      title="Journeys & Forms"
      subtitle="Capture enquiries from your website and nurture them with e-mail sequences"
      tabs={TABS}
      setPage={setPage}
    />
  );
}
