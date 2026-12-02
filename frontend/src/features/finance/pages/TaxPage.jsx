import { lazy } from 'react';
import { FileCheck2, FileText, Percent, IndianRupee, CalendarClock, SlidersHorizontal } from 'lucide-react';
import { TabHub } from '@/components/pulse-ui';

/**
 * Tax & Compliance — hub page for the Finance menu (rebuilt 1 Dec 26).
 *
 * It used to be a hand-rolled tab strip over four pages that each drew their
 * OWN gradient hero and their own indigo tab row, so the page stacked a strip,
 * a hero and a second strip, in colours that were not the brand's. It is now
 * the shared TabHub (as Accounting and Payments): one hero, the tabs in it,
 * ?tab= deep links, per-tab permission checks. The children render plain
 * content (`.tax-root`), no shell of their own.
 *
 * Old standalone paths (/GSTModule, /TDSManagement, /TCSManagement,
 * /ComplianceSettings) redirect here with ?tab= (App.jsx).
 */
const GSTModule = lazy(() => import('./GSTModule'));
const TDSManagement = lazy(() => import('./TDSManagement'));
const TCSManagement = lazy(() => import('./TCSManagement'));
const ComplianceSettings = lazy(() => import('./ComplianceSettings'));
const TaxCalendar = lazy(() => import('../components/tax/TaxCalendar'));

export const TABS = [
  { id: 'gst',      label: 'GST',      icon: FileText,          page: 'GSTModule',          Component: GSTModule },
  { id: 'tds',      label: 'TDS',      icon: Percent,           page: 'TDSManagement',      Component: TDSManagement },
  { id: 'tcs',      label: 'TCS',      icon: IndianRupee,       page: 'TCSManagement',      Component: TCSManagement },
  { id: 'calendar', label: 'Calendar', icon: CalendarClock,     page: 'TaxManagement',      Component: TaxCalendar },
  { id: 'settings', label: 'Settings', icon: SlidersHorizontal, page: 'ComplianceSettings', Component: ComplianceSettings },
];

export default function TaxPage({ setPage }) {
  return (
    <TabHub
      icon={FileCheck2}
      eyebrow="Finance"
      title="Tax & Compliance"
      subtitle="GST returns, TDS and TCS registers, statutory due dates and tax settings"
      tabs={TABS}
      setPage={setPage}
    />
  );
}
