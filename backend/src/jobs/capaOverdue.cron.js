import cron from 'node-cron';
import pool from '../config/db.js';
import notificationsRepository from '../modules/notifications/repositories/notifications.repository.js';

/**
 * Overdue CAPA reminders (12 Dec 26) — quality_settings.capa_overdue_notify_days.
 *
 * Every N days (the setting; 0 = off) a CAPA that is past its due date and not
 * completed reminds its owner (the assignee's login). A CAPA with no owner
 * reminds nobody here — it shows as overdue on CAPA Management and the Quality
 * dashboard. A reminder is sent on the day the CAPA falls due + N, + 2N, …
 * so a week-overdue CAPA with N = 7 is reminded once a week, not daily.
 */
async function overdueCapas() {
  const { rows } = await pool.query(
    `SELECT a.id, a.capa_number, a.description, a.due_date::date AS due_date, (CURRENT_DATE - a.due_date::date) AS days_over,
            n.ncr_number, u.id AS user_id, qs.capa_overdue_notify_days AS every
       FROM capa_actions a
       JOIN quality_settings qs ON qs.company_id = a.company_id AND COALESCE(qs.capa_overdue_notify_days, 0) > 0
       LEFT JOIN ncr_reports n ON n.id = a.ncr_id
       JOIN users u ON u.employee_id = a.employee_id AND u.is_active
      WHERE a.status NOT IN ('completed','verified')
        AND a.due_date IS NOT NULL AND a.due_date::date < CURRENT_DATE
        AND MOD(CURRENT_DATE - a.due_date::date, qs.capa_overdue_notify_days) = 0`);
  return rows;
}

async function runCapaOverdueReminders() {
  for (const c of await overdueCapas()) {
    const dup = await pool.query(
      `SELECT 1 FROM notifications WHERE user_id = $1 AND module_name = 'quality' AND reference_id = $2
          AND notification_type = 'capa_overdue' AND created_at::date = CURRENT_DATE LIMIT 1`, [c.user_id, c.id]);
    if (dup.rows.length) continue;
    await notificationsRepository.create({
      user_id: c.user_id,
      title: `CAPA overdue ${c.days_over} day${c.days_over === 1 ? '' : 's'}: ${c.capa_number || `#${c.id}`}`,
      message: `${c.capa_number || 'A CAPA'}${c.ncr_number ? ` for ${c.ncr_number}` : ''} was due on ${String(c.due_date).slice(0, 10)}: ${String(c.description || '').slice(0, 140)}`,
      module_name: 'quality',
      reference_id: c.id,
      notification_type: 'capa_overdue',
    });
  }
}

export function startCapaOverdueCron() {
  // Daily at 09:35 (staggered with the other 09:xx quality crons)
  cron.schedule('35 9 * * *', () => {
    runCapaOverdueReminders().catch(err => console.error('[capaOverdueCron] failed:', err.message));
  });
  console.log('🛠️  CAPA overdue reminders cron started (daily 09:35, every quality_settings.capa_overdue_notify_days)');
}

export { runCapaOverdueReminders as runCapaOverdueRemindersNow };
