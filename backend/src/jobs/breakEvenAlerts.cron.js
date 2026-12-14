import cron from 'node-cron';
import { checkAllBreakEvenAlerts } from '../modules/finance/services/breakEven.service.js';

// Break-even alerts (10 Dec 26): this month behind break-even pace (from the
// 15th) or last month closed below it (1st–7th) → Finance approvers, once per
// month each. See breakEven.service.js checkBreakEvenAlert.
export function startBreakEvenAlertsCron() {
  cron.schedule('50 9 * * *', () => {
    checkAllBreakEvenAlerts().catch((err) => console.error('[breakEvenAlertsCron] failed:', err.message));
  }, { timezone: 'Asia/Kolkata' });
  console.log('🔧 Break-even alerts cron started (daily 09:50)');
}
