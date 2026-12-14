/**
 * 20261207000002 — one activity log (7 Dec 26, owner: "merge all duplicates").
 *
 * Customer touches were written to three tables:
 *   crm_activities   CRM → Activities (the canonical one: links lead, deal,
 *                    account, contact, quotation, order, ticket, project, campaign)
 *   lead_activities  the enquiry's own trail + the conversion note + the
 *                    follow-up reminder cron
 *   sales_events     Sales → Enablement → Calendar
 *
 * All three now live in crm_activities. The enquiry trail is crm_activities
 * filtered by lead_id; the Sales Calendar is crm_activities drawn by date.
 * crm_activities gains end_at / all_day for calendar entries.
 *
 * Id spaces kept straight:
 *   lead_activities.created_by  = employees.id → performed_by
 *   sales_events.owner_id       = users.id     → created_by, performed_by via users.employee_id
 *
 * Rows backed up to backups/activity_log_merge_2026-12-07.json before this ran
 * (6 + 5). v_activity_timeline loses its lead_activity and sales_event
 * branches — those rows are now crm_activity rows, so nothing is double counted.
 */
const VIEW_REST = `
UNION ALL
 SELECT 'project_task'::text, t.id::text, p.company_id, 'task'::text,
        t.task_title, t.task_description,
        COALESCE(t.due_date::timestamptz, t.created_at::timestamptz),
        t.assigned_to, t.status,
        NULL::integer, NULL::integer, NULL::integer, NULL::integer, t.project_id,
        NULL::integer, NULL::integer, NULL::integer, NULL::integer
   FROM tasks t LEFT JOIN projects p ON p.id = t.project_id
  WHERE t.deleted_at IS NULL
UNION ALL
 SELECT 'meeting'::text, m.id::text, m.company_id, 'meeting'::text,
        m.title, m.notes, COALESCE(m.meeting_date::timestamptz, m.created_at),
        m.organiser_employee_id, m.status,
        NULL::integer, NULL::integer, NULL::integer, NULL::integer, NULL::integer,
        NULL::integer, NULL::integer, NULL::integer, NULL::integer
   FROM meetings m
  WHERE m.deleted_at IS NULL
UNION ALL
 SELECT 'customer_visit'::text, cv.id::text, cv.company_id,
        lower(COALESCE(cv.visit_type, 'visit')::text),
        cv.purpose, COALESCE(cv.discussion_notes, cv.visit_report),
        COALESCE(cv.visit_date::timestamptz, cv.created_at),
        cv.visited_by, cv.status,
        NULL::integer, cv.opportunity_id, cv.customer_id, NULL::integer, cv.project_id,
        NULL::integer, NULL::integer, NULL::integer, NULL::integer
   FROM customer_visits cv
UNION ALL
 SELECT 'marketing_task'::text, mt.id::text, mt.company_id, 'task'::text,
        mt.title, mt.description, COALESCE(mt.due_date::timestamptz, mt.created_at),
        mt.assigned_to, mt.status,
        NULL::integer, NULL::integer, NULL::integer, NULL::integer, NULL::integer,
        mt.campaign_id, NULL::integer, NULL::integer, NULL::integer
   FROM marketing_tasks mt`;

const VIEW_HEAD = `
CREATE VIEW v_activity_timeline AS
 SELECT 'crm_activity'::text AS source, a.id::text AS source_id, a.company_id,
        lower(COALESCE(a.activity_type, 'note')::text) AS activity_type,
        a.subject, a.description AS body,
        COALESCE(a.activity_date, a.created_at) AS occurred_at,
        a.performed_by AS actor_employee_id, a.status,
        a.lead_id, a.opportunity_id, a.account_id, a.contact_id, a.project_id,
        a.campaign_id, a.ticket_id, a.quotation_id, a.sales_order_id
   FROM crm_activities a
  WHERE a.deleted_at IS NULL`;

export async function up(knex) {
  await knex.raw(`ALTER TABLE crm_activities ADD COLUMN IF NOT EXISTS end_at TIMESTAMPTZ`);
  await knex.raw(`ALTER TABLE crm_activities ADD COLUMN IF NOT EXISTS all_day BOOLEAN NOT NULL DEFAULT false`);

  const has = async (t) => (await knex.raw(`SELECT to_regclass($1) AS r`, [t])).rows[0].r != null;

  if (await has('public.lead_activities')) {
    await knex.raw(`
      INSERT INTO crm_activities
        (company_id, activity_type, subject, description, activity_date, lead_id,
         performed_by, status, next_followup_date, created_at, updated_at, deleted_at)
      SELECT COALESCE(la.company_id, l.company_id), la.activity_type,
             CASE WHEN LOWER(la.activity_type) = 'conversion' THEN 'Converted to opportunity'
                  ELSE INITCAP(REPLACE(la.activity_type, '_', ' ')) END,
             la.notes, la.activity_date, la.lead_id, la.created_by, 'completed',
             la.next_followup_date, COALESCE(la.created_at, la.activity_date),
             COALESCE(la.updated_at, la.created_at, la.activity_date), la.deleted_at
        FROM lead_activities la
        LEFT JOIN leads l ON l.id = la.lead_id`);
  }

  if (await has('public.sales_events')) {
    await knex.raw(`
      INSERT INTO crm_activities
        (company_id, activity_type, subject, description, activity_date, end_at, all_day,
         account_id, opportunity_id, performed_by, created_by, status, created_at, updated_at)
      SELECT se.company_id, COALESCE(se.type, 'meeting'), se.title, se.notes,
             se.start_at, se.end_at, COALESCE(se.all_day, false),
             se.account_id, se.opportunity_id, u.employee_id, se.owner_id,
             CASE WHEN se.start_at > NOW() THEN 'planned' ELSE 'completed' END,
             COALESCE(se.created_at, se.start_at), COALESCE(se.created_at, se.start_at)
        FROM sales_events se
        LEFT JOIN users u ON u.id = se.owner_id`);
  }

  await knex.raw(`DROP VIEW IF EXISTS v_activity_timeline`);
  await knex.raw(VIEW_HEAD + VIEW_REST);
  await knex.raw(`DROP TABLE IF EXISTS lead_activities`);
  await knex.raw(`DROP TABLE IF EXISTS sales_events`);
  await knex.raw(`COMMENT ON TABLE crm_activities IS
    'The one activity log (7 Dec 26): CRM Activities, the enquiry trail (lead_id) and the Sales Calendar (activity_date/end_at) all read and write here.'`);
}

export async function down() {
  // Irreversible by design: the merged rows are crm_activities rows now.
  // Recreate the two tables from backups/activity_log_merge_2026-12-07.json if needed.
}
