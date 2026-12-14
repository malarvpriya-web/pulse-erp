import { SlidersHorizontal } from 'lucide-react';
import PageHero, { PageShell } from '@/components/pulse-ui/PageHero';
import FinanceSettingsList, { GROUPS } from '../components/settings/FinanceSettingsPanels';

// The setting groups are this page's sections; the Tax & Compliance group keeps
// the ComplianceSettings page key as its permission unit (nav.hubs.test.jsx).
export const TABS = GROUPS;

/**
 * Finance → Settings — the ONE place Finance settings are changed (rebuilt 2 Dec 26).
 *
 * The old page had five tabs and ~40 inputs; only "require narration" and
 * "GST rounding" were read by any code. The settings that really gate posting
 * were spread over Tax & Compliance → Settings, Bank Accounts → Ledger links,
 * Travel Audit, the Daily Payment Request hero, and — for employee loan
 * accounts — nowhere at all.
 *
 * Now one list: every setting is a row with its live value; click the row's
 * arrow and the setting opens in place below it (no tabs). Old entry points
 * (/ComplianceSettings, ?tab=tax|accounts|approvals links) open the matching
 * rows. List + editors: ../components/settings/FinanceSettingsPanels.jsx.
 */
export default function FinanceSettings() {
  return (
    <PageShell dock={
      <PageHero
        icon={SlidersHorizontal}
        eyebrow="Finance"
        title="Finance Settings"
        subtitle="Every Finance setting in one place — click a setting's arrow to open it"
      />
    }>
      <FinanceSettingsList />
    </PageShell>
  );
}
