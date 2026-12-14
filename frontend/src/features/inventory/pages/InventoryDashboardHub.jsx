import { lazy } from 'react';
import { BarChart3 as IcBarChart3, Gauge as IcGauge, LineChart as IcLineChart, Store as IcStore } from 'lucide-react';
import { TabHub } from '@/components/pulse-ui';

/**
 * Inventory → Dashboard — one menu row for the three inventory dashboards
 * (10 Dec 26). They used to be two sidebar rows ("Dashboard", "Advanced
 * Dashboard") plus a tab under Warehouse & Stores, and answered three different
 * questions without saying so:
 *
 *   Overview            — stock levels, alerts, service level, ABC (today)
 *   Valuation & Ageing  — value by category / store, turnover, ageing
 *   Store-wise          — receipts, issues, adjustments and pending QC per store
 *
 * Each page keeps its NAV_ITEMS row (inHub: 'InventoryDashboardHub') so the
 * section gate is unchanged; TabHub re-checks each tab with canRoleOpenPage().
 */
const InventoryDashboard = lazy(() => import('./InventoryDashboard'));
const AdvancedInventoryDashboard = lazy(() => import('./AdvancedInventoryDashboard'));
const StoresDashboard = lazy(() => import('./StoresDashboard'));

export const TABS = [
  { id: 'overview', label: 'Overview', icon: IcGauge, page: 'InventoryDashboard', Component: InventoryDashboard },
  { id: 'valuation', label: 'Valuation & Ageing', icon: IcLineChart, page: 'AdvancedInventoryDashboard', Component: AdvancedInventoryDashboard, aliases: ['advanced'] },
  { id: 'stores', label: 'Store-wise', icon: IcStore, page: 'StoresDashboard', Component: StoresDashboard },
];

export default function InventoryDashboardHub({ setPage }) {
  return (
    <TabHub
      icon={IcBarChart3}
      eyebrow="Inventory"
      title="Inventory Dashboard"
      subtitle="Stock overview, valuation and ageing, and each store at a glance"
      tabs={TABS}
      setPage={setPage}
    />
  );
}
