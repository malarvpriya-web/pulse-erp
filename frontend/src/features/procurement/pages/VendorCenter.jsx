import { lazy, Suspense, useState } from 'react';
import { LayoutDashboard, Building2, ClipboardCheck, Eye, ShieldCheck, Activity, Tag, FileSignature } from 'lucide-react';
import { TabHub } from '@/components/pulse-ui';

/**
 * Vendor Center — one hub for the vendor lifecycle.
 *
 * 10 Dec 26 merge (was 10 tabs, several doing the same job twice):
 *   Portal + Approvals        → Registrations   (one table, vendor_registrations; decisions only
 *                                                through the 4-stage approval queue)
 *   Scorecard                 → Vendor 360° › Scorecard (one formula, shared/vendorScore.js)
 *   Risk Engine + Supplier Performance (was in Sourcing) → Risk & Performance
 *   Price History + Compare   → Prices
 *   + Rate Contracts (new)
 * Old ?tab= ids are kept as aliases so existing links still land in the right place.
 *
 * Now built on TabHub (it used to hand-roll the strip without the .plh-tabpanel
 * guard, so a nested page's sticky dock could sit over the tab buttons).
 */
const VendorDashboard = lazy(() => import('./VendorDashboard'));
const VendorManagement = lazy(() => import('./VendorManagement'));
const VendorApprovalQueue = lazy(() => import('./VendorApprovalQueue'));
const VendorPortal = lazy(() => import('./VendorPortal'));
const ApprovedVendorList = lazy(() => import('./ApprovedVendorList'));
const RateContracts = lazy(() => import('./RateContracts'));
const Vendor360 = lazy(() => import('./Vendor360'));
const SupplierPerformanceIndex = lazy(() => import('./SupplierPerformanceIndex'));
const VendorRiskDashboard = lazy(() => import('./VendorRiskDashboard'));
const PriceHistory = lazy(() => import('./PriceHistory'));
const VendorComparison = lazy(() => import('./VendorComparison'));

const Loading = () => <div className="page-loading" style={{ padding: 48, textAlign: 'center' }}>Loading…</div>;

/** A second-level switch inside one tab (two views of the same subject). */
function SubViews({ views, initial }) {
  const [on, setOn] = useState(initial || views[0].id);
  const cur = views.find(v => v.id === on) || views[0];
  return (
    <div>
      <div role="tablist" style={{ display: 'inline-flex', gap: 4, padding: 4, background: '#f3f0ff', borderRadius: 10, marginBottom: 14 }}>
        {views.map(v => (
          <button key={v.id} type="button" role="tab" aria-selected={on === v.id} onClick={() => setOn(v.id)}
            style={{
              border: 'none', borderRadius: 8, padding: '6px 14px', fontSize: 13, fontWeight: 600, cursor: 'pointer',
              background: on === v.id ? 'var(--color-primary, #6B3FDB)' : 'transparent',
              color: on === v.id ? '#fff' : '#4b5563',
            }}>
            {v.label}
          </button>
        ))}
      </div>
      <Suspense fallback={<Loading />}>{cur.render()}</Suspense>
    </div>
  );
}

function Overview({ setPage, goTab }) {
  return <VendorDashboard embedded setPage={setPage} onTab={goTab} />;
}

function Registrations({ setPage }) {
  const [openId, setOpenId] = useState(null);
  const [view, setView] = useState('queue');
  const [k, setK] = useState(0);
  return (
    <SubViews key={`${view}-${k}`} initial={view} views={[
      { id: 'queue', label: 'Approval queue', render: () => <VendorApprovalQueue embedded openId={openId} /> },
      { id: 'all', label: 'All registrations · Add vendor', render: () => (
        <VendorPortal embedded setPage={setPage}
          onOpenApproval={r => { setOpenId(r.id); setView('queue'); setK(x => x + 1); }} />
      ) },
    ]} />
  );
}

function RiskPerformance() {
  return (
    <SubViews views={[
      { id: 'health', label: 'Calculated performance', render: () => <SupplierPerformanceIndex embedded /> },
      { id: 'risk', label: 'Risk assessments', render: () => <VendorRiskDashboard embedded /> },
    ]} />
  );
}

function Prices() {
  return (
    <SubViews views={[
      { id: 'history', label: 'Price history', render: () => <PriceHistory embedded /> },
      { id: 'compare', label: 'Compare vendors', render: () => <VendorComparison embedded /> },
    ]} />
  );
}

// Exported so the nav tests can confirm which pages are drawn here. `page` is
// set where the tab IS a page with its own NAV_ITEMS row (inHub: 'VendorCenter'),
// so TabHub applies that page's role gate.
export const TABS = [
  { id: 'overview',      label: 'Overview',            icon: LayoutDashboard, Component: Overview },
  { id: 'master',        label: 'Master',              icon: Building2,       Component: VendorManagement },
  { id: 'registrations', label: 'Registrations',       icon: ClipboardCheck,  Component: Registrations, aliases: ['portal', 'approvals'] },
  { id: 'avl',           label: 'Approved Vendors',    icon: ShieldCheck,     Component: ApprovedVendorList, page: 'ApprovedVendorList' },
  { id: 'contracts',     label: 'Rate Contracts',      icon: FileSignature,   Component: RateContracts, page: 'RateContracts' },
  { id: '360',           label: 'Vendor 360°',         icon: Eye,             Component: Vendor360, aliases: ['scorecard'] },
  { id: 'risk',          label: 'Risk & Performance',  icon: Activity,        Component: RiskPerformance, page: 'SupplierPerformanceIndex', aliases: ['performance'] },
  { id: 'prices',        label: 'Prices',              icon: Tag,             Component: Prices, aliases: ['pricing', 'compare'] },
];

export default function VendorCenter({ setPage, defaultTab }) {
  return (
    <TabHub
      icon={Building2}
      eyebrow="Procurement"
      title="Vendor Intelligence Center"
      subtitle="Vendor lifecycle — registration and approval, approved-vendor list, rate contracts, 360° view with scorecard, risk & performance, and prices"
      tabs={TABS}
      setPage={setPage}
      defaultTab={defaultTab}
    />
  );
}
