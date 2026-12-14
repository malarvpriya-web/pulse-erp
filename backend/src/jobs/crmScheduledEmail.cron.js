/**
 * crmScheduledEmail.cron.js — sends CRM e-mails scheduled for later (8 Dec 26).
 *
 * CRM Email's "Schedule" option used to be a checkbox that was never sent to
 * the server. A scheduled e-mail is now saved with status 'scheduled' and
 * scheduled_at; this job sends the due ones every minute through the company
 * mail server (services/crmEmail.service.js). A refusal is recorded on the
 * e-mail as 'failed' with the reason, visible in CRM Email → Failed.
 */
import cron from 'node-cron';
import { sendDueScheduled } from '../modules/crm/services/crmEmail.service.js';

let running = false;
export function startCrmScheduledEmailCron() {
  cron.schedule('* * * * *', async () => {
    if (running) return;
    running = true;
    try {
      const r = await sendDueScheduled();
      if (r.due) console.log(`✉️  CRM scheduled e-mails: ${r.sent}/${r.due} sent`);
    } catch (err) {
      console.error('[crmScheduledEmailCron] failed:', err.message);
    } finally { running = false; }
  });
  console.log('✉️  CRM scheduled e-mail cron started (every minute)');
}
