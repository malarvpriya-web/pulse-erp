import { lazy } from 'react';
import { LayoutDashboard, PieChart, Star } from 'lucide-react';
import { TabHub } from '@/components/pulse-ui';

/**
 * Marketing Dashboard — hub for Marketing → Dashboard (8 Dec 26).
 *
 *   Overview         — spend vs results, enquiries by month, top campaigns
 *   Team Performance — each team member's month (was Marketing → Analytics →
 *                      User Performance; the Analytics row is gone — its other
 *                      tab, Campaign Analytics, is now Campaigns → Results)
 *
 * Old links (/UserPerformance, /MarketingAnalytics?tab=performance) land on
 * Team Performance. UserPerformance keeps its NAV_ITEMS entry
 * (inHub: 'MarketingDashboard') so TabHub resolves its permission as before.
 */
const MarketingOverview = lazy(() => import('../components/MarketingOverview'));
const UserPerformance = lazy(() => import('./UserPerformance'));

export const TABS = [
  { id: 'overview',    label: 'Overview',         icon: PieChart, page: 'MarketingDashboard', Component: MarketingOverview },
  { id: 'performance', label: 'Team Performance', icon: Star,     page: 'UserPerformance',    Component: UserPerformance },
];

export default function MarketingDashboard({ setPage }) {
  return (
    <TabHub
      icon={LayoutDashboard}
      eyebrow="Marketing"
      title="Marketing Dashboard"
      subtitle="Campaign spend against results, and each team member's month"
      tabs={TABS}
      setPage={setPage}
    />
  );
}
