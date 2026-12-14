import React, { useState, useEffect } from 'react';
import { Factory } from 'lucide-react';
import api from '@/services/api/client';
import ModuleSettingsPanel from '@/components/core/ModuleSettingsPanel';

function buildSections(workCentreOptions, wcLoading) {
  return [
    {
      title: 'Work Centres',
      description: 'Default work centre and shift hours for production planning',
      fields: [
        {
          key: 'default_work_centre',
          label: 'Default Work Centre',
          type: 'select',
          options: workCentreOptions.length
            ? workCentreOptions
            : [{ value: '', label: wcLoading ? 'Loading…' : 'No work centres configured' }],
          default: '',
          helpText: 'Used for a new BOM routing step when no work centre is picked',
        },
        {
          key: 'shift_hours_per_day',
          label: 'Shift Hours per Day',
          type: 'number',
          default: 8,
          placeholder: '8',
          helpText: 'Starting capacity (hours per day) for a newly added work centre — each centre can then be edited on its own',
        },
      ],
    },
    {
      title: 'Materials',
      description: 'Material check when an order is released',
      fields: [
        {
          key: 'allow_partial_issue',
          label: 'Allow Release With Material Shortage',
          type: 'toggle',
          default: false,
          helpText: 'Off: an order with a BOM cannot be released while any component is short in stock. On: it can be released and the shortage is issued later.',
        },
      ],
    },
    {
      title: 'Quality',
      description: 'Quality control checkpoints during production',
      fields: [
        {
          key: 'qc_checkpoint_required',
          label: 'QC Checkpoint Required',
          type: 'toggle',
          default: false,
          helpText: 'On: an order can only be completed after a completed inspection step or a passed test run. (Open NCRs and unfinished steps always block completion.)',
        },
      ],
    },
    {
      title: 'Delay & Alerts',
      description: 'Thresholds that drive the Production Dashboard delay banner and Critical KPI',
      fields: [
        {
          key: 'delay_warning_days',
          label: 'Delay Warning Threshold (days)',
          type: 'number',
          default: 3,
          placeholder: '3',
          helpText: 'A production order overdue by this many days is flagged as delayed (amber).',
        },
        {
          key: 'delay_critical_days',
          label: 'Critical Delay Threshold (days)',
          type: 'number',
          default: 7,
          placeholder: '7',
          helpText: 'A production order overdue by more than this many days is escalated to Critical (red) on the dashboard.',
        },
      ],
    },
    {
      title: 'Scheduling',
      description: 'Finite-capacity scheduler (Planning → Schedule)',
      fields: [
        {
          key: 'buffer_time_minutes',
          label: 'Buffer Time Between Operations (minutes)',
          type: 'number',
          default: 0,
          placeholder: '0',
          helpText: 'Gap the scheduler leaves after each operation before the next step of the same order may start',
        },
      ],
    },
  ];
}

export default function ProductionSettings({ setPage }) {
  const [workCentreOptions, setWorkCentreOptions] = useState([]);
  const [wcLoading, setWcLoading] = useState(true);

  useEffect(() => {
    setWcLoading(true);
    api.get('/bom/work-centres')
      .then(res => {
        const list = Array.isArray(res.data) ? res.data : [];
        setWorkCentreOptions(list.map(w => ({ value: String(w.id), label: w.name })));
      })
      .catch(() => {
        setWorkCentreOptions([]);
      })
      .finally(() => setWcLoading(false));
  }, []);

  return (
    <ModuleSettingsPanel
      moduleName="Production"
      moduleIcon={Factory}
      apiEndpoint="/settings/production"
      setPage={setPage}
      sections={buildSections(workCentreOptions, wcLoading)}
    />
  );
}
