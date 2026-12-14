import { lazy } from 'react';
import { Users, FolderKanban, Truck, CalendarClock } from 'lucide-react';
import { TabHub } from '@/components/pulse-ui';

/**
 * Team Work — hub for Marketing → Team Work (8 Dec 26).
 *
 * Three menu rows (Assign Tasks, Delivery Tracker, Timesheet Entry) had the
 * same shape — campaign, person, date, status — so they are one destination
 * with three tabs. The pages themselves are unchanged in what they do (owner
 * 3 Dec 26: keep them). Each keeps its NAV_ITEMS entry (inHub:
 * 'MarketingTeamWork'), so TabHub shows a tab only to someone who could open
 * that page from its own row. Old links (/AssignTasks …) land on the tab.
 */
const AssignTasks = lazy(() => import('./AssignTasks'));
const DeliveryTracker = lazy(() => import('./DeliveryTracker'));
const TimesheetEntry = lazy(() => import('./TimesheetEntry'));

export const TABS = [
  { id: 'tasks',        label: 'Tasks',        icon: FolderKanban,  page: 'AssignTasks',     Component: AssignTasks },
  { id: 'deliverables', label: 'Deliverables', icon: Truck,         page: 'DeliveryTracker', Component: DeliveryTracker },
  { id: 'timesheet',    label: 'Campaign Hours', icon: CalendarClock, page: 'TimesheetEntry',  Component: TimesheetEntry },
];

export default function MarketingTeamWork({ setPage }) {
  return (
    <TabHub
      icon={Users}
      eyebrow="Marketing"
      title="Team Work"
      subtitle="Campaign tasks, deliverables and the hours logged against them"
      tabs={TABS}
      setPage={setPage}
    />
  );
}
