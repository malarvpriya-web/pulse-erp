import { lazy } from 'react';
import { GitMerge as IcGitMerge, Package as IcPackage, ScrollText as IcScrollText } from 'lucide-react';
import { TabHub } from '@/components/pulse-ui';

/**
 * Traceability — hub page for the Production menu (12 Dec 26 audit).
 *
 * Batch Genealogy and Component Traceability were two sidebar rows over the
 * same /genealogy API and the same search; one answered "where did this batch
 * go", the other "what is this component's story". They are now two tabs of
 * one destination, and the where-used view links straight to the component tab.
 * Both pages keep their NAV_ITEMS entry (inHub: 'TraceabilityHub'), so their old
 * addresses and every role gate still work.
 */
const GenealogyTrace = lazy(() => import('./GenealogyTrace'));
const ComponentTrace = lazy(() => import('./ComponentTrace'));

export const TABS = [
  { id: 'genealogy', label: 'Batch Genealogy', icon: IcScrollText, page: 'GenealogyTrace', Component: GenealogyTrace },
  { id: 'component', label: 'Component Traceability', icon: IcPackage, page: 'ComponentTrace', Component: ComponentTrace },
];

export default function TraceabilityHub({ setPage }) {
  return (
    <TabHub
      icon={IcGitMerge}
      eyebrow="Production"
      title="Traceability"
      subtitle="Batch genealogy, recall impact and the full story of every component, lot and serial"
      tabs={TABS}
      setPage={setPage}
    />
  );
}
