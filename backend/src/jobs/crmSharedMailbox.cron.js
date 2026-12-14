/**
 * crmSharedMailbox.cron.js — reads the company's shared mailboxes (info@,
 * sales@, enquiry@ …) every 5 minutes and files each new e-mail on its
 * customer / enquiry / deal (8 Dec 26). See services/sharedMailbox.service.js.
 * Nothing runs until a mailbox is added in CRM Settings → Shared mailboxes.
 */
import cron from 'node-cron';
import { syncAllMailboxes } from '../modules/crm/services/sharedMailbox.service.js';

let running = false;
export function startCrmSharedMailboxCron() {
  cron.schedule('*/5 * * * *', async () => {
    if (running) return;            // a slow mailbox must not stack runs
    running = true;
    try {
      const res = await syncAllMailboxes();
      const read = res.reduce((s, r) => s + (r.read || 0), 0);
      if (read) console.log(`📬 Shared mailboxes: ${read} new e-mail(s) filed`);
      res.filter(r => r.ok === false).forEach(r => console.warn(`[crmSharedMailboxCron] mailbox ${r.id}: ${r.error}`));
    } catch (err) {
      console.error('[crmSharedMailboxCron] failed:', err.message);
    } finally { running = false; }
  });
  console.log('📬 CRM shared mailbox reader started (every 5 minutes)');
}
