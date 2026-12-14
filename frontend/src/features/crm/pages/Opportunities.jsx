import { lazy } from 'react';
import { Briefcase as IcBriefcase, Columns3 as IcColumns, Gavel as IcGavel, Table2 as IcTable, Scale as IcScale, FileSignature as IcProposal } from 'lucide-react';
import { TabHub } from '@/components/pulse-ui';

/**
 * Opportunities — ONE page for the pipeline (owner, 3 Dec 26).
 *
 * The same `opportunities` table used to be three sidebar rows with three
 * create/edit forms: Opportunities (board), Pursuits (FY table) and Tenders
 * (tender-marked rows). They are now views of one page and share one form,
 * OpportunityFormDialog. Each tab keeps its NAV_ITEMS entry marked
 * `inHub: 'Opportunities'`, so getSectionForPage() and the CRM section gate
 * behave exactly as before.
 *
 * The forecast that used to sit on Pursuits is gone: the one computed forecast
 * is Sales → Intelligence → Forecasts, beside Forecast & Commit.
 */
const OpportunitiesKanban = lazy(() => import('./OpportunitiesKanban'));
const Pursuits = lazy(() => import('./Pursuits'));
const WonLostLeads = lazy(() => import('./WonLostLeads'));
const Proposals = lazy(() => import('./Proposals'));
const TenderWorkspace = lazy(() => import('@/features/tenders/pages/TenderWorkspace'));

export const TABS = [
  { id: 'board', label: 'Board', icon: IcColumns, page: 'OpportunitiesKanban', Component: OpportunitiesKanban },
  { id: 'table', label: 'Table', icon: IcTable, page: 'Pursuits', Component: Pursuits },
  // Closed = won / lost deals (was CRM → Analysis, a menu row with one tab — 8 Dec 26).
  { id: 'closed', label: 'Closed', icon: IcScale, page: 'WonLostLeads', Component: WonLostLeads },
  // Technical + commercial proposals: the step between a deal and its quotation (8 Dec 26).
  { id: 'proposals', label: 'Proposals', icon: IcProposal, page: 'Proposals', Component: Proposals },
  { id: 'tenders', label: 'Tenders', icon: IcGavel, page: 'TenderWorkspace', Component: TenderWorkspace },
];

export default function Opportunities({ setPage }) {
  return (
    <TabHub
      icon={IcBriefcase}
      eyebrow="CRM"
      title="Opportunities"
      subtitle="The pipeline as a board or a table, the deals won and lost, their proposals, and the tenders"
      tabs={TABS}
      setPage={setPage}
    />
  );
}
