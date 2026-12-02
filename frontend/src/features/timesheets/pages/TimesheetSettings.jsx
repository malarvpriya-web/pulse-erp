import { Clock } from 'lucide-react';
import ModuleSettingsPanel from '@/components/core/ModuleSettingsPanel';

/*
 * Timesheet Settings (audit 2026-11-25). The screen used to offer nine fields —
 * period, deadline day, rounding, minimum billable minutes, approval required,
 * approval chain, auto-approve, overtime threshold, overtime multiplier — that
 * were saved and never read by any code. Only settings that change something
 * are offered now; the server reads them in autoTimesheet.service.js
 * (timesheetSettings) and the Monday / daily jobs (timesheetAutoSubmit.cron.js).
 *
 * Set elsewhere, deliberately not repeated here:
 *  - the standard day (hours a working day with no punch counts as) and the
 *    weekend / Saturday-off rule → Attendance → Settings;
 *  - who books time to which project, and the % split → Projects → Resource
 *    Management (allocation %);
 *  - overtime → Attendance (timesheets never feed payroll).
 */
const SECTIONS = [
  {
    title: 'Automation',
    description: 'Hours are filled in from attendance automatically. These decide what happens when nobody acts.',
    fields: [
      {
        key: 'auto_submit',
        label: 'Auto-submit last week every Monday',
        type: 'toggle',
        default: true,
        helpText: 'Monday 10:00 — any week not submitted by the employee is submitted for them, as filled in from attendance. Weeks sent back are left for the employee to correct.',
      },
      {
        key: 'auto_approve_after_days',
        label: 'Auto-approve after (days)',
        type: 'number',
        default: 0,
        placeholder: '0',
        helpText: 'A submitted week the manager has not decided after this many days is approved automatically (checked daily at 10:30). 0 = never; the manager must decide.',
      },
    ],
  },
];

export default function TimesheetSettings({ setPage }) {
  return (
    <ModuleSettingsPanel
      moduleName="Timesheets"
      moduleIcon={Clock}
      apiEndpoint="/settings/timesheets"
      setPage={setPage}
      sections={SECTIONS}
    />
  );
}
