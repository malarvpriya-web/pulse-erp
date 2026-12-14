import React from 'react';
import { FolderKanban } from 'lucide-react';
import ModuleSettingsPanel from '@/components/core/ModuleSettingsPanel';

// Project Settings (14 Dec 26): only the settings Projects actually reads.
// 23 of the 25 keys this page used to show were saved and read by nothing
// (numbering, timesheet, FAT/SAT, AMC, invoicing, GST…). Each of those is
// owned by another module now — see the last section. The seven below are
// read by backend/src/modules/projects/services/projectSettings.service.js
// (same company_settings row as /settings/projects).
const BILLING_TYPES = [
  { value: 'fixed', label: 'Fixed' },
  { value: 'time_and_material', label: 'Time & Material' },
  { value: 'milestone', label: 'Milestone' },
  { value: 'unit_rate', label: 'Unit Rate' },
  { value: 'cost_plus', label: 'Cost Plus' },
];

const SECTIONS = [
  {
    title: 'New projects',
    description: 'Defaults for the New Project form',
    fields: [
      {
        key: 'default_billing_type',
        label: 'Default Billing Type',
        type: 'select',
        options: BILLING_TYPES,
        default: 'fixed',
        helpText: 'Pre-selected on New Project (Projects and Project Master)',
      },
    ],
  },
  {
    title: 'Tasks',
    description: 'Task Board columns',
    fields: [
      {
        key: 'default_task_statuses',
        label: 'Task Statuses',
        type: 'textarea',
        default: 'todo,in_progress,review,done',
        placeholder: 'todo,in_progress,review,done',
        helpText: 'Comma-separated, in order — each becomes a Task Board column',
      },
    ],
  },
  {
    title: 'Cost',
    description: 'Project cost engine',
    fields: [
      {
        key: 'default_cost_rate_inr',
        label: 'Default Labour Cost Rate (₹ / hour)',
        type: 'number',
        default: 500,
        placeholder: '500',
        helpText: "Used for labour cost when neither the team member's rate nor the timesheet entry has one",
      },
    ],
  },
  {
    title: 'Risks',
    description: 'Risk score = probability × impact (1–16)',
    fields: [
      {
        key: 'risk_score_high_threshold',
        label: 'High Risk from Score',
        type: 'number',
        default: 9,
        placeholder: '9',
        helpText: 'A risk scoring this or more is shown as High',
      },
      {
        key: 'risk_score_medium_threshold',
        label: 'Medium Risk from Score',
        type: 'number',
        default: 4,
        placeholder: '4',
        helpText: 'A risk scoring this or more (below High) is shown as Medium; lower is Low',
      },
    ],
  },
  {
    title: 'Resources',
    description: 'Resource Management',
    fields: [
      {
        key: 'over_allocation_warning',
        label: 'Stop Over-Allocation',
        type: 'toggle',
        default: true,
        helpText: 'Assigning someone above 100% across projects asks for confirmation first',
      },
      {
        key: 'utilization_target_pct',
        label: 'Target Utilisation (%)',
        type: 'number',
        default: 80,
        placeholder: '80',
        helpText: 'Colours the Resource Management load grid',
      },
    ],
  },
  {
    title: 'Set elsewhere',
    description:
      'Project code numbering → Document Numbering · Timesheet rules → Timesheet Settings · '
      + 'FAT / SAT → Quality · AMC and warranty → Operations · Invoicing and GST → Finance',
    fields: [],
  },
];

export default function ProjectSettings({ setPage }) {
  return (
    <ModuleSettingsPanel
      moduleName="Projects"
      moduleIcon={FolderKanban}
      apiEndpoint="/settings/projects"
      setPage={setPage}
      sections={SECTIONS}
    />
  );
}
