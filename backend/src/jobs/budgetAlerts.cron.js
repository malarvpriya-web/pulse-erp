import cron from 'node-cron';
import { checkAllBudgetAlerts } from '../modules/finance/services/budgetAlerts.service.js';

// Budget overspend alerts (1 Dec 26). Ledger postings and new POs can push a
// department over its budget without anyone opening Budget Management, so the
// crossing check also runs daily. Each budget is announced once per level
// (budgets.alerted_level) — see budgetAlerts.service.js.
export function startBudgetAlertsCron() {
  cron.schedule('45 9 * * *', () => {
    checkAllBudgetAlerts().catch((err) => console.error('[budgetAlertsCron] failed:', err.message));
  });
  console.log('🔧 Budget alerts cron started (daily 09:45)');
}
