import { useState, useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ClipboardCheck, CheckSquare, Wrench, Shield, LayoutDashboard } from 'lucide-react';
// FAT / SAT records live in Quality (test_runs) since 12 Dec 26 — this hub shows them for the project.
import FATManagement from '@/features/quality/pages/FATManagement';
// AMC and Warranty are Operations' registers (one record each, 14 Dec 26):
// shown here filtered to the project when one is open.
import AMCManagement from '@/features/operations/pages/AMCManagement';
import WarrantyManagement from '@/features/operations/pages/WarrantyManagement';
import { PageHero, PageShell } from '@/components/pulse-ui';

const TABS = [
  { id: 'fat',      label: 'FAT Tracker',     icon: ClipboardCheck },
  { id: 'sat',      label: 'SAT Tracker',     icon: CheckSquare    },
  { id: 'amc',      label: 'AMC Management',  icon: Wrench         },
  { id: 'warranty', label: 'Warranty',         icon: Shield         },
];
const IDS = TABS.map(t => t.id);

export default function ProjectLifecycleHub({ setPage, urlParams }) {
  const [sp, setSp] = useSearchParams();
  const urlTab = sp.get('tab');
  const [active, setActive] = useState(IDS.includes(urlTab) ? urlTab : IDS[0]);

  useEffect(() => {
    if (IDS.includes(urlTab) && urlTab !== active) setActive(urlTab);
  }, [urlTab]); // eslint-disable-line react-hooks/exhaustive-deps

  const go = id => { setActive(id); setSp({ tab: id }, { replace: true }); };

  return (
    <PageShell dock={
      <PageHero
        icon={LayoutDashboard}
        eyebrow="Projects"
        title="Project Lifecycle"
        subtitle="Factory acceptance, site acceptance, AMC contracts and warranty management"
        actions={TABS.map(({ id, label, icon: Icon }) => {
            const on = active === id;
            return (
              <button className={`plh-cta${on ? '' : ' plh-cta--ghost'}`} aria-pressed={on} key={id} onClick={() => go(id)}>
                <Icon size={14} />{label}
              </button>
            );
          })}
      />
    }>

      <div>
        {active === 'fat'      && <FATManagement embedded stage="FAT" setPage={setPage} projectId={urlParams?.id || sessionStorage.getItem('selectedProjectId') || undefined} />}
        {active === 'sat'      && <FATManagement embedded stage="SAT" setPage={setPage} projectId={urlParams?.id || sessionStorage.getItem('selectedProjectId') || undefined} />}
        {active === 'amc'      && <AMCManagement embedded projectId={urlParams?.id || null} />}
        {active === 'warranty' && <WarrantyManagement embedded projectId={urlParams?.id || null} />}
      </div>
    </PageShell>
  );
}
