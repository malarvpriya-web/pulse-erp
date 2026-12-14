import { lazy } from 'react';
import { Megaphone, LayoutGrid, BarChart3 } from 'lucide-react';
import { TabHub } from '@/components/pulse-ui';

/**
 * Campaigns — hub for Marketing → Campaigns (8 Dec 26).
 *
 *   Campaigns — plan, edit, record spend (components/CampaignList)
 *   Results   — one campaign on one screen: what it produced (enquiries → deals
 *               → quotations → orders), spend from Finance, its target
 *               accounts, tasks, deliverables and hours. Was Marketing →
 *               Analytics → Campaign Analytics, a separate menu row whose
 *               summary repeated the Dashboard.
 *
 * Old links (/CampaignAnalytics, /MarketingAnalytics?tab=campaigns) land on
 * Results. Results keeps its NAV_ITEMS entry (inHub: 'Campaigns') so TabHub's
 * permission check resolves it the way it did as its own row.
 */
const CampaignList = lazy(() => import('../components/CampaignList'));
const CampaignAnalytics = lazy(() => import('./CampaignAnalytics'));

export const TABS = [
  { id: 'list',    label: 'Campaigns', icon: LayoutGrid, page: 'Campaigns',         Component: CampaignList },
  { id: 'results', label: 'Results',   icon: BarChart3,  page: 'CampaignAnalytics', Component: CampaignAnalytics },
];

export default function Campaigns({ setPage }) {
  return (
    <TabHub
      icon={Megaphone}
      eyebrow="Marketing"
      title="Campaigns"
      subtitle="Plan campaigns and record spend; Results shows everything one campaign produced and cost"
      tabs={TABS}
      setPage={setPage}
    />
  );
}
