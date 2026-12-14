/**
 * Service-ticket SLA — read side (2 Dec 26, end-to-end order trace).
 *
 * The SLA is now STORED on every ticket by the trg_support_ticket_tracking
 * trigger (migration 20261202000007): sla_policy_id, sla_due_date,
 * sla_breached, plus resolved/closed times — whichever of the seven
 * ticket-creating paths wrote the row.
 *
 * Reports used to recompute SLA on the fly and disagreed:
 *   - the dashboard read sla_policies.resolution_time_hours (legacy), the
 *     others read resolution_hours — what the SLA policy editor writes — so
 *     one Low ticket had a 4 h deadline on one screen and 10 h on another;
 *   - each joined policies by priority with no LIMIT, so with two active "Low"
 *     policies every Low ticket was counted twice.
 * These helpers give every report the same single policy and the same hours.
 */

/** Resolution hours when the company has no policy for the priority. */
export const DEFAULT_RESOLUTION_HOURS_SQL = (t = 't') =>
  `CASE LOWER(${t}.priority) WHEN 'critical' THEN 4 WHEN 'high' THEN 8 WHEN 'medium' THEN 24 ELSE 72 END`;

/** A policy's resolution hours — the editor's column first, the legacy one second. */
export const RESOLUTION_HOURS_SQL = (p = 'p', t = 't') =>
  `COALESCE(${p}.resolution_hours, ${p}.resolution_time_hours, ${DEFAULT_RESOLUTION_HOURS_SQL(t)})`;

/**
 * LEFT JOIN LATERAL yielding at most ONE policy per ticket: the one stored on
 * the ticket, else the company's active policy for its priority (lowest id).
 * `companyParam` is the query's company placeholder (NULL = any company).
 */
export const slaPolicyLateral = (t = 't', p = 'p', companyParam = '$1') => `
  LEFT JOIN LATERAL (
    SELECT sp0.* FROM sla_policies sp0
     WHERE sp0.id = ${t}.sla_policy_id
        OR (${t}.sla_policy_id IS NULL
            AND LOWER(sp0.priority) = LOWER(${t}.priority)
            AND sp0.is_active IS NOT FALSE
            AND (${companyParam}::int IS NULL OR sp0.company_id = ${companyParam}))
     ORDER BY (sp0.id = ${t}.sla_policy_id) DESC NULLS LAST, sp0.id
     LIMIT 1
  ) ${p} ON TRUE`;
