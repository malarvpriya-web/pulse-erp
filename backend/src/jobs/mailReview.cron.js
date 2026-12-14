/**
 * mailReview.cron.js — copies every Mail Review address every 10 minutes
 * (8 Dec 26). Continuous copying is what keeps an e-mail that is deleted from
 * the mailbox later. Read-only: nothing in any mailbox is changed.
 */
import cron from 'node-cron';
import { syncAllAccounts } from '../modules/mailreview/mailReview.service.js';

let running = false;
export function startMailReviewCron() {
  cron.schedule('*/10 * * * *', async () => {
    if (running) return;
    running = true;
    try {
      const res = await syncAllAccounts();
      res.filter(r => r.ok === false).forEach(r => console.warn(`[mailReviewCron] address ${r.id}: ${r.error}`));
    } catch (err) {
      console.error('[mailReviewCron] failed:', err.message);
    } finally { running = false; }
  });
  console.log('🗂  Mail Review archive started (every 10 minutes)');
}
