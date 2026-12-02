/**
 * travelPurpose.js — what a trip is FOR, and which record it must be linked to
 * (owner, 26 Nov 26: "for which project we are travelling … supplier visits
 * are different … the reason should be there properly, it has to be connected").
 *
 * Every trip picks one "Travelling for":
 *
 *   sales     a customer / opportunity before an order   → customer OR opportunity required
 *   project   executing a won project (survey … commissioning) → project required
 *   service   a breakdown, AMC or service visit           → service ticket, project OR customer required
 *   supplier  visiting a supplier (audit, inspection, expediting) → supplier required
 *   internal  training, internal meetings                 → no link
 *
 * The stage is what Project 360 uses to show travel "top to bottom": sales trips
 * on the project's opportunity (before the project existed) are Pre-sales,
 * project trips are Execution, supplier trips for the project are Procurement,
 * service trips are After-sales.
 *
 * TYPE_FOR is only the default "Travelling for" of the built-in travel types; a
 * travel type someone adds in Master Data has no default and fits any purpose.
 */
export const TRIP_FOR = {
  sales:    { label: 'Sales / customer', stage: 'Pre-sales',   needs: 'a customer or an opportunity' },
  project:  { label: 'Project',          stage: 'Execution',   needs: 'a project' },
  service:  { label: 'Service / AMC',    stage: 'After-sales', needs: 'a service ticket, project or customer' },
  supplier: { label: 'Supplier visit',   stage: 'Procurement', needs: 'a supplier' },
  internal: { label: 'Internal',         stage: 'Internal',    needs: null },
};
export const TRIP_FOR_KEYS = Object.keys(TRIP_FOR);

export const TYPE_FOR = {
  'Sales Visit': 'sales', 'Customer Meeting': 'sales', 'Tender Discussion': 'sales',
  'Site Survey': 'project', 'Application Engineering': 'project', 'Design Discussion': 'project',
  'FAT Support': 'project', 'Installation': 'project', 'Commissioning': 'project',
  'Service Visit': 'service', 'AMC Visit': 'service',
  'Supplier Visit': 'supplier', 'Vendor Audit': 'supplier', 'Material Inspection': 'supplier', 'Expediting': 'supplier',
  'Training': 'internal', 'Internal Meeting': 'internal',
};

/** The purpose a trip is for: what was chosen, else the type's default, else internal. */
export function tripForOf(b) {
  const v = String(b?.trip_for || '').trim().toLowerCase();
  if (TRIP_FOR[v]) return v;
  return TYPE_FOR[String(b?.travel_type || '').trim()] || null;
}

/** Throws a 400 when the trip does not carry the link its purpose needs. */
export function assertPurposeLinks(tripFor, links) {
  const bad = (m) => { const e = new Error(m); e.status = 400; throw e; };
  const ok = {
    sales:    () => links.customer_id || links.opportunity_id,
    project:  () => links.project_id,
    service:  () => links.service_ticket_id || links.project_id || links.customer_id,
    supplier: () => links.vendor_id,
    internal: () => true,
  }[tripFor];
  if (!ok) bad('Choose what this trip is for');
  if (!ok()) bad(`A ${TRIP_FOR[tripFor].label.toLowerCase()} trip must be linked to ${TRIP_FOR[tripFor].needs}`);
}

/** SQL CASE turning a trip_for column into its stage label. */
export const stageSql = (col) => `CASE ${col} ${Object.entries(TRIP_FOR).map(([k, v]) => `WHEN '${k}' THEN '${v.stage}'`).join(' ')} ELSE 'Other' END`;
