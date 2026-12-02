import cron from 'node-cron';
import pool from '../config/db.js';
import notificationsRepository from '../modules/notifications/repositories/notifications.repository.js';
import { postMonthlyDepreciation, previousMonthKey } from '../modules/finance/services/depreciation.js';

// postMonthlyDepreciation() (finance/services/depreciation.js) was fully built
// — SLM/WDV per Schedule II, its own docstring says "Called by the monthly
// cron job" — but had zero callers anywhere. This is that registration.

async function getCompanies() {
  const { rows } = await pool.query(
    `SELECT id, name FROM companies WHERE is_active = true ORDER BY id`
  );
  return rows;
}

async function getFinanceReceivers(companyId) {
  // Roles are many-to-many (user_roles) and the runtime company is user_scope:
  // the old `users.role` / `users.company_id` filter reached almost nobody.
  // Receivers = anyone whose role can approve finance in this company.
  const { rows } = await pool.query(
    `SELECT DISTINCT u.id
       FROM users u
       JOIN user_roles ur ON ur.user_id = u.id
       JOIN role_permissions rp ON rp.role_id = ur.role_id
      WHERE u.is_active = true
        AND rp.module = 'finance' AND rp.can_approve
        AND (u.company_id = $1
             OR EXISTS (SELECT 1 FROM user_scope s WHERE s.user_id = u.id AND s.company_id = $1)
             OR EXISTS (SELECT 1 FROM employees e WHERE e.id = u.employee_id AND e.company_id = $1))
      ORDER BY u.id`,
    [companyId]
  );
  return rows.map((r) => r.id);
}

// Charges the month just ended (1 Dec 26: it charged the month just STARTED,
// dated the 1st — so "December" was booked on 1 Dec before any of it was used).
async function runMonthlyDepreciation(monthKey = previousMonthKey()) {
  const companies = await getCompanies();

  for (const company of companies) {
    let result;
    try {
      result = await postMonthlyDepreciation(company.id, monthKey);
    } catch (err) {
      console.error(`[depreciationCron] company ${company.id} (${company.name}) failed:`, err.message);
      continue;
    }

    console.log(
      `[depreciationCron] ${company.name}: posted ${result.posted}, skipped ${result.skipped}, errors ${result.errors.length}`
    );

    // Nothing new happened (no active assets, or already posted this period) — no notification noise.
    if (!result.posted && !result.errors.length) continue;

    const receivers = await getFinanceReceivers(company.id);
    if (!receivers.length) continue;

    const [py, pm] = result.month.split('-').map(Number);
    const periodLabel = new Date(py, pm - 1, 1).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
    const title = result.errors.length
      ? `Depreciation Posted with Errors — ${periodLabel}`
      : `Depreciation Posted — ${periodLabel}`;
    const message =
      `${result.posted} asset(s) depreciated for ${periodLabel}` +
      (result.skipped ? `, ${result.skipped} skipped` : '') +
      (result.errors.length ? `, ${result.errors.length} failed — check server logs.` : '.');

    for (const userId of receivers) {
      await notificationsRepository.create({
        user_id: userId,
        title,
        message,
        module_name: 'finance',
        reference_id: company.id,
        notification_type: 'depreciation_posted',
      });
    }
  }
}

export function startDepreciationCron() {
  // 1st of every month, 02:00 IST — ahead of business hours and ahead of the
  // 07:00 KPI digest cron, so that month's books are settled before it reads them.
  cron.schedule('0 2 1 * *', () => {
    runMonthlyDepreciation().catch((err) =>
      console.error('[depreciationCron] failed:', err.message)
    );
  }, {
    scheduled: true,
    timezone: 'Asia/Kolkata',
  });
  console.log('📉 Monthly depreciation cron started (1st of month, 02:00 IST)');

  // Catch-up (1 Dec 26): the cron only fires if the server is running at 02:00
  // on the 1st, so on this install it had never posted a single month. Once a
  // boot, charge last month for any asset not yet charged for it — posting is
  // per asset per month, so a second run changes nothing.
  if (process.env.NODE_ENV !== 'test' && process.env.DEPRECIATION_BOOT_CATCHUP !== 'off') {
    setTimeout(() => {
      runMonthlyDepreciation().catch((err) => console.error('[depreciationCron] catch-up failed:', err.message));
    }, 60_000).unref?.();
  }
}

// Allow manual trigger via: node -e "import('./src/jobs/depreciation.cron.js').then(m => m.runMonthlyDepreciationNow())"
export { runMonthlyDepreciation as runMonthlyDepreciationNow };
