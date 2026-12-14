/**
 * softFail(label) — a .catch() for an OPTIONAL dashboard/report query: the
 * section comes back empty so the rest of the page still draws, but the error
 * is logged. A bare `.catch(() => ({ rows: [] }))` hid broken SQL for months
 * (Upcoming Closures, Salesperson Scorecard, Traceability, two Command Center
 * alerts — 7 Dec 26). Never use it for a write or for data a decision rests on.
 *
 *   pool.query(sql, params).catch(softFail('crm.stats'))
 */
export function softFail(label) {
  return (err) => {
    console.error(`[softFail ${label}] query failed:`, err?.message);
    return { rows: [], rowCount: 0 };
  };
}
export default softFail;
