/**
 * campaignLifecycle.cron.js — a campaign ends on its end date (8 Dec 26).
 *
 * Before: this job only sent a "needs close-out" reminder, nobody acted on it,
 * and every campaign stayed "active" months after it ended — the dashboard's
 * Active count and status filters were wrong for it.
 *
 * Now, every morning (and once at boot, to catch up): a draft / active / paused
 * campaign whose end date has passed is set to "completed", and its owner (or,
 * when the owner has no login, the company's admins) gets a notification
 * saying so. To keep it running, move the end date forward — the campaign
 * routes refuse re-opening a campaign whose end date has passed.
 */
import cron from 'node-cron';
import pool from '../modules/shared/db.js';
import notificationsRepository from '../modules/notifications/repositories/notifications.repository.js';
import { logAudit } from '../services/AuditService.js';

async function receiversFor(campaign) {
  if (campaign.owner_id) {
    const { rows } = await pool.query(
      `SELECT id FROM users WHERE employee_id = $1 AND is_active = true LIMIT 1`, [campaign.owner_id]);
    if (rows.length) return [rows[0].id];
  }
  // Roles are many-to-many (user_roles); users.role is not the source of truth.
  const { rows } = await pool.query(
    `SELECT DISTINCT u.id
       FROM users u
       JOIN user_roles ur ON ur.user_id = u.id
       JOIN roles r ON r.id = ur.role_id
       LEFT JOIN employees e ON e.id = u.employee_id
      WHERE u.is_active = true
        AND r.code IN ('admin', 'super_admin')
        AND ($1::int IS NULL OR COALESCE(e.company_id, u.company_id) = $1)`,
    [campaign.company_id]);
  return rows.map(r => r.id);
}

async function notify(userId, campaign) {
  const dup = await pool.query(
    `SELECT 1 FROM notifications
      WHERE user_id = $1 AND module_name = 'marketing' AND reference_id = $2
        AND notification_type = 'campaign_close_out' AND created_at::date = CURRENT_DATE
      LIMIT 1`, [userId, campaign.id]);
  if (dup.rows.length) return;
  await notificationsRepository.create({
    user_id: userId,
    title: `Campaign "${campaign.name}" completed`,
    message: `${campaign.name} ended on ${campaign.end_date} and was set to Completed (it was ${campaign.old_status}). To keep it running, edit it and move the end date forward.`,
    module_name: 'marketing',
    reference_id: campaign.id,
    notification_type: 'campaign_close_out',
  });
}

export async function runCampaignLifecycleCheck() {
  const { rows } = await pool.query(
    `WITH due AS (
       SELECT id, status AS old_status FROM marketing_campaigns
        WHERE end_date IS NOT NULL AND end_date::date < CURRENT_DATE
          AND status IN ('draft', 'active', 'paused')
        FOR UPDATE)
     UPDATE marketing_campaigns mc
        SET status = 'completed', updated_at = NOW()
       FROM due
      WHERE mc.id = due.id
     RETURNING mc.id, mc.name, mc.owner_id, mc.company_id, TO_CHAR(mc.end_date, 'DD Mon YY') AS end_date, due.old_status`);
  for (const c of rows) {
    logAudit({ userId: null, module: 'marketing', recordId: c.id, recordType: 'campaign', action: 'update',
               oldData: { status: c.old_status }, newData: { status: 'completed', reason: 'end date passed' },
               company_id: c.company_id });
    for (const u of await receiversFor(c)) {
      await notify(u, c).catch(err => console.error('[campaignLifecycleCron] notify failed:', err.message));
    }
  }
  return rows.length;
}

export function startCampaignLifecycleCron() {
  // Daily at 09:00 business time (process TZ is pinned, see timezone.js).
  cron.schedule('0 9 * * *', () => {
    runCampaignLifecycleCheck().catch(err => console.error('[campaignLifecycleCron] failed:', err.message));
  });
  // Catch up once at boot — a server that was down at 09:00 would otherwise
  // leave yesterday's ended campaigns open for another day.
  setTimeout(() => {
    runCampaignLifecycleCheck()
      .then(n => { if (n) console.log(`📣 Campaign lifecycle: ${n} ended campaign(s) set to completed`); })
      .catch(err => console.error('[campaignLifecycleCron] boot catch-up failed:', err.message));
  }, 15000).unref?.();
  console.log('📣 Campaign lifecycle cron started (daily 09:00 + boot catch-up: completes campaigns past their end date)');
}

export { runCampaignLifecycleCheck as runCampaignLifecycleCheckNow };
