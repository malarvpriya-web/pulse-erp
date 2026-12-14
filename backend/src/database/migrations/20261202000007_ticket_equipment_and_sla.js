/**
 * 20261202000007 — every service ticket tracks its machine, its open/close
 * times and its SLA (2 Dec 26, end-to-end order trace).
 *
 * Found live: 0 of 16 tickets linked to a machine, project or AMC; 0 with an
 * SLA due time (nothing ever wrote sla_due_date / sla_policy_id /
 * sla_breached); resolved tickets with no resolved time (the field-engineer
 * "Resolve" and several repository paths set the status only). Tickets are
 * created in seven places and closed in more, so the rule lives HERE, in a
 * trigger, where no path can skip it:
 *
 *   - status Resolved or Closed → resolved_at stamped if empty; Closed →
 *     closed_at stamped if empty. (Reopening is the route's job: it clears them.)
 *   - equipment_id (new column → customer_equipment) filled from the serial
 *     number when exactly one machine in the ticket's company has it.
 *   - SLA: on insert, priority change, or when no due time is stored — the
 *     company's active policy for the priority (lowest id), resolution hours
 *     from resolution_hours (what the policy editor writes), else the legacy
 *     resolution_time_hours, else 4/8/24/72 h by priority; due = created_at +
 *     hours. sla_breached = resolved (else closed) after the due time.
 *
 * Backfill: the two Resolved sample tickets had no resolved time; they get
 * updated_at (their last change) as the best available estimate.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`
    ALTER TABLE support_tickets
      ADD COLUMN IF NOT EXISTS equipment_id INTEGER REFERENCES customer_equipment(id) ON DELETE SET NULL
  `);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_support_tickets_equipment ON support_tickets(equipment_id) WHERE equipment_id IS NOT NULL`);

  await knex.raw(`
    CREATE OR REPLACE FUNCTION support_ticket_tracking() RETURNS trigger AS $fn$
    DECLARE
      v_policy INTEGER;
      v_hours  NUMERIC;
      v_done   TIMESTAMP;
    BEGIN
      IF NEW.status IN ('Resolved', 'Closed') THEN
        NEW.resolved_at := COALESCE(NEW.resolved_at, NOW());
      END IF;
      IF NEW.status = 'Closed' THEN
        NEW.closed_at := COALESCE(NEW.closed_at, NOW());
      END IF;

      IF NEW.equipment_id IS NULL AND NEW.serial_number IS NOT NULL
         AND (TG_OP = 'INSERT' OR NEW.serial_number IS DISTINCT FROM OLD.serial_number) THEN
        SELECT CASE WHEN COUNT(*) = 1 THEN MIN(id) END INTO NEW.equipment_id
          FROM customer_equipment
         WHERE serial_number = NEW.serial_number
           AND company_id IS NOT DISTINCT FROM NEW.company_id;
      END IF;

      IF TG_OP = 'INSERT' OR NEW.sla_due_date IS NULL
         OR NEW.priority IS DISTINCT FROM OLD.priority THEN
        SELECT sp.id, COALESCE(sp.resolution_hours, sp.resolution_time_hours)
          INTO v_policy, v_hours
          FROM sla_policies sp
         WHERE LOWER(sp.priority) = LOWER(NEW.priority)
           AND sp.is_active IS NOT FALSE
           AND (NEW.company_id IS NULL OR sp.company_id = NEW.company_id)
         ORDER BY sp.id LIMIT 1;
        v_hours := COALESCE(v_hours,
          CASE LOWER(NEW.priority) WHEN 'critical' THEN 4 WHEN 'high' THEN 8 WHEN 'medium' THEN 24 ELSE 72 END);
        NEW.sla_policy_id := v_policy;
        NEW.sla_due_date  := COALESCE(NEW.created_at, NOW()) + v_hours * INTERVAL '1 hour';
      END IF;

      v_done := COALESCE(NEW.resolved_at, NEW.closed_at);
      NEW.sla_breached := CASE WHEN v_done IS NULL THEN FALSE ELSE v_done > NEW.sla_due_date END;
      RETURN NEW;
    END
    $fn$ LANGUAGE plpgsql
  `);
  await knex.raw(`DROP TRIGGER IF EXISTS trg_support_ticket_tracking ON support_tickets`);
  await knex.raw(`
    CREATE TRIGGER trg_support_ticket_tracking
      BEFORE INSERT OR UPDATE ON support_tickets
      FOR EACH ROW EXECUTE FUNCTION support_ticket_tracking()
  `);

  // Backfill. Resolved/closed without a time: their last change is the best estimate.
  await knex.raw(`
    UPDATE support_tickets
       SET resolved_at = COALESCE(resolved_at, updated_at, created_at)
     WHERE status IN ('Resolved', 'Closed') AND resolved_at IS NULL
  `);
  await knex.raw(`
    UPDATE support_tickets
       SET closed_at = COALESCE(closed_at, updated_at, created_at)
     WHERE status = 'Closed' AND closed_at IS NULL
  `);
  // Machine links for existing tickets (the trigger only matches on a serial change).
  await knex.raw(`
    UPDATE support_tickets t
       SET equipment_id = ce.id
      FROM customer_equipment ce
     WHERE t.equipment_id IS NULL AND t.serial_number IS NOT NULL
       AND ce.serial_number = t.serial_number
       AND ce.company_id IS NOT DISTINCT FROM t.company_id
       AND (SELECT COUNT(*) FROM customer_equipment c2
             WHERE c2.serial_number = t.serial_number
               AND c2.company_id IS NOT DISTINCT FROM t.company_id) = 1
  `);
  // SLA for every existing ticket: a NULL due time makes the trigger recompute it.
  await knex.raw(`UPDATE support_tickets SET sla_due_date = NULL`);
}

export async function down(knex) {
  await knex.raw(`DROP TRIGGER IF EXISTS trg_support_ticket_tracking ON support_tickets`);
  await knex.raw(`DROP FUNCTION IF EXISTS support_ticket_tracking()`);
  await knex.raw(`ALTER TABLE support_tickets DROP COLUMN IF EXISTS equipment_id`);
}
