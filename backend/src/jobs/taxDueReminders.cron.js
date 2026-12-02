// Tax & Compliance due-date reminders (1 Dec 26).
//
// The Settings tab offered "Alert before GST due date" / "Alert before TDS
// deposit due" and saved them — nothing read them. This daily job does:
//  • GST: GSTR-1 / GSTR-3B of the last period not marked filed, due within 5
//    days or overdue (due days and frequency from Tax & Compliance → Settings);
//  • TDS: deductions not marked deposited whose deposit falls due within 3 days
//    or is overdue.
// Receivers: active users of the company whose role holds finance:edit.
// One notification per user / item / day.
import cron from 'node-cron';
import pool from '../config/db.js';
import notificationsRepository from '../modules/notifications/repositories/notifications.repository.js';
import { taxSettings, dueDateFor, gstPeriod } from '../modules/finance/services/taxCalendar.service.js';

const GST_WINDOW = 5;
const TDS_WINDOW = 3;
const LINK = '/TaxManagement?tab=calendar';

const dayDiff = (due, today) => Math.round((new Date(`${due}T00:00:00`) - new Date(`${today}T00:00:00`)) / 86400000);

async function receivers(companyId) {
  const { rows } = await pool.query(`
    SELECT DISTINCT u.id
      FROM users u
      JOIN user_roles ur ON ur.user_id = u.id
      JOIN role_permissions rp ON rp.role_id = ur.role_id AND rp.module = 'finance' AND rp.can_edit = true
      LEFT JOIN employees e ON e.id = u.employee_id
     WHERE u.is_active = true
       AND (COALESCE(e.company_id, u.company_id) = $1
            OR EXISTS (SELECT 1 FROM user_scope us WHERE us.user_id = u.id AND us.company_id = $1))`, [companyId]);
  return rows.map(r => r.id);
}

async function notifyOnce(userId, type, referenceId, title, message) {
  const dup = await pool.query(`
    SELECT 1 FROM notifications
     WHERE user_id = $1 AND module_name = 'finance' AND notification_type = $2 AND reference_id = $3
       AND created_at::date = CURRENT_DATE LIMIT 1`, [userId, type, referenceId]);
  if (dup.rows.length) return;
  await notificationsRepository.create({ user_id: userId, title, message, module_name: 'finance', reference_id: referenceId, notification_type: type, link: LINK });
}

/** Items due soon for one company. Exported for tests. */
export async function dueItemsFor(companyId, today = new Date().toLocaleDateString('en-CA')) {
  const s = await taxSettings(pool, companyId);
  const items = [];
  if (s.alert_gst_due) {
    const [ty, tm] = today.split('-').map(Number);
    // the last three months cover a quarterly return and a monthly one that is overdue
    for (let back = 1; back <= 3; back++) {
      const d = new Date(ty, tm - 1 - back, 1);
      const y = d.getFullYear(), m = d.getMonth() + 1;
      const period = gstPeriod(y, m);
      for (const kind of ['gstr1', 'gstr3b']) {
        const due = dueDateFor(kind, y, m, s);
        if (!due) continue;
        const left = dayDiff(due, today);
        if (left > GST_WINDOW) continue;
        const { rows: [f] } = await pool.query(
          `SELECT status FROM gst_filings WHERE company_id = $1 AND period = $2 AND return_type = $3`, [companyId, period, kind]);
        if (f && ['filed', 'nil_filed'].includes(f.status)) continue;
        const label = `${kind === 'gstr1' ? 'GSTR-1' : 'GSTR-3B'} for ${d.toLocaleString('en-IN', { month: 'short', year: 'numeric' })}`;
        items.push({ type: `tax_${kind}_due`, ref: Number(period.slice(2)) * 100 + m, due, left,
          title: left < 0 ? `${label} is overdue` : `${label} due in ${left} day${left === 1 ? '' : 's'}`,
          message: `${label} was due on ${due}. File it on the GST portal, then mark it filed in Finance → Tax & Compliance.` });
      }
    }
  }
  if (s.alert_tds_due) {
    const { rows } = await pool.query(`
      SELECT EXTRACT(YEAR FROM payment_date)::int AS y, EXTRACT(MONTH FROM payment_date)::int AS m,
             COALESCE(SUM(total_tds), 0)::float AS amount, COUNT(*)::int AS n
        FROM tds_transactions WHERE company_id = $1 AND NOT COALESCE(deposited, false) AND COALESCE(total_tds, 0) > 0
       GROUP BY 1, 2`, [companyId]);
    for (const r of rows) {
      const due = dueDateFor('tds_deposit', r.y, r.m, s);
      const left = dayDiff(due, today);
      if (left > TDS_WINDOW) continue;
      const label = `TDS of ${new Date(r.y, r.m - 1, 1).toLocaleString('en-IN', { month: 'short', year: 'numeric' })}`;
      items.push({ type: 'tax_tds_deposit_due', ref: r.y * 100 + r.m, due, left,
        title: left < 0 ? `${label} deposit is overdue` : `${label} deposit due in ${left} day${left === 1 ? '' : 's'}`,
        message: `₹${Math.round(r.amount).toLocaleString('en-IN')} deducted on ${r.n} payment(s) is not deposited. Due ${due}. Pay the challan, then mark it deposited in Tax & Compliance → TDS.` });
    }
  }
  return items;
}

export async function runTaxDueReminders() {
  const { rows: companies } = await pool.query(`
    SELECT c.id FROM companies c
     WHERE c.is_active
       AND (EXISTS (SELECT 1 FROM invoices i WHERE i.company_id = c.id)
         OR EXISTS (SELECT 1 FROM bills b WHERE b.company_id = c.id)
         OR EXISTS (SELECT 1 FROM tds_transactions t WHERE t.company_id = c.id))`);
  let sent = 0;
  for (const { id } of companies) {
    const items = await dueItemsFor(id);
    if (!items.length) continue;
    const users = await receivers(id);
    for (const it of items) for (const u of users) { await notifyOnce(u, it.type, it.ref, it.title, it.message); sent++; }
  }
  return sent;
}

export function startTaxDueRemindersCron() {
  cron.schedule('20 9 * * *', () => {
    runTaxDueReminders().catch(err => console.error('[taxDueRemindersCron] failed:', err.message));
  });
  console.log('🧾 Tax due-date reminder cron started (daily 09:20)');
}
