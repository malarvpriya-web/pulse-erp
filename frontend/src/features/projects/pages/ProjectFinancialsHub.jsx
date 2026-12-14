import { useState, useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Calculator, Activity, TrendingUp, List, Layers, IndianRupee,
  LayoutDashboard,
} from 'lucide-react';
import ProjectCosting from './ProjectCosting';
import ProjectEVMDashboard from './ProjectEVMDashboard';
import ProjectProfitabilityDashboard from './ProjectProfitabilityDashboard';
import CostTransactions from './CostTransactions';
import CostCentreTracking from './CostCentreTracking';
import ProjectRevenueSummary from './ProjectRevenueSummary';
import { PageHero, PageShell } from '@/components/pulse-ui';

const TABS = [
  { id: 'costing',       label: 'Project Costing',  icon: Calculator  },
  { id: 'evm',           label: 'EVM Dashboard',     icon: Activity    },
  { id: 'profitability', label: 'Profitability',     icon: TrendingUp  },
  { id: 'transactions',  label: 'Transactions',      icon: List        },
  { id: 'cost-centres',  label: 'Cost Centres',      icon: Layers      },
  { id: 'revenue',       label: 'Revenue Summary',   icon: IndianRupee  },
];
const IDS = TABS.map(t => t.id);
// Margin Analysis was a second profit engine with its own cost lines; it was
// retired 14 Dec 26 (one figure: the project cost engine). Old links land on
// Profitability, which shows the same per-project margins.
const ALIASES = { margins: 'profitability' };
const resolve = (t) => (IDS.includes(t) ? t : ALIASES[t] || null);

export default function ProjectFinancialsHub({ setPage }) {
  const [sp, setSp] = useSearchParams();
  const urlTab = sp.get('tab');
  const [active, setActive] = useState(resolve(urlTab) || IDS[0]);

  useEffect(() => {
    const t = resolve(urlTab);
    if (t && t !== active) setActive(t);
  }, [urlTab]); // eslint-disable-line react-hooks/exhaustive-deps

  const go = id => { setActive(id); setSp({ tab: id }, { replace: true }); };

  return (
    <PageShell dock={
      <PageHero
        icon={LayoutDashboard}
        eyebrow="Projects"
        title="Project Financials"
        subtitle="Costing, EVM metrics, profitability, transactions, cost centres and revenue in one view"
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
        {active === 'costing'       && <ProjectCosting embedded />}
        {active === 'evm'           && <ProjectEVMDashboard setPage={setPage} embedded />}
        {active === 'profitability' && <ProjectProfitabilityDashboard setPage={setPage} embedded />}
        {active === 'transactions'  && <CostTransactions setPage={setPage} embedded />}
        {active === 'cost-centres'  && <CostCentreTracking setPage={setPage} embedded />}
        {active === 'revenue'       && <ProjectRevenueSummary setPage={setPage} embedded />}
      </div>
    </PageShell>
  );
}
