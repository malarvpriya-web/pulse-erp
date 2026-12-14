/**
 * What a timesheet entry is booked to (8 Dec 26): a project, or — since
 * Marketing hours moved into the company Timesheet — a marketing campaign.
 * One key and one label so the register, Approvals and My Timesheet group the
 * same way.
 */
export const bookedKey = (r) => (r.project_id ? `p${r.project_id}` : r.campaign_id ? `c${r.campaign_id}` : 'none');

export function bookedName(r) {
  if (r.project_id) return r.project_name || `Project ${r.project_id}`;
  if (r.campaign_id) {
    const task = r.marketing_task_title ? ` — ${r.marketing_task_title}` : '';
    return `Campaign: ${r.campaign_name || r.campaign_id}${task}`;
  }
  return '—';
}

/** The group label only (no task), for columns and summaries. */
export function bookedGroupName(r) {
  if (r.project_id) return r.project_name || `Project ${r.project_id}`;
  if (r.campaign_id) return `Campaign: ${r.campaign_name || r.campaign_id}`;
  return '—';
}
