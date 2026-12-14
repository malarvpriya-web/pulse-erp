/**
 * 20261202000015 — who may do what in Finance (2 Dec 26, Finance review; owner:
 * "Super admin will mostly go through the settings — the finance manager also
 * can't. In all the pages keep view, edit, delete options for everyone.").
 *
 *   finance_settings   NEW permission for everything under Finance → Settings
 *                      (narration, GST rounding, tax IDs and due days, posting
 *                      account mappings, travel ledger mapping). Saving used to
 *                      need only finance:edit, which the accounts executive had.
 *                      Default: super_admin may change; every role that can see
 *                      Finance may VIEW the settings; nobody else may edit.
 *                      The super admin grants more in Finance → Settings →
 *                      "Who can do what in Finance".
 *   finance            the Finance team gets the full working set on Finance
 *                      pages — view, add, edit, delete, export — so nobody is
 *                      stuck on a draft they cannot remove. Delete never reaches
 *                      a posted document: every delete endpoint refuses anything
 *                      in the ledger (cancel / reverse instead). Approve (post,
 *                      close a month, release payments) stays with the finance
 *                      manager, admin and super admin.
 *
 * Rows already set by someone are only widened, never narrowed.
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  // finance_settings for every role (ON CONFLICT: leave a hand-set row alone)
  await knex.raw(`
    INSERT INTO role_permissions (role_id, module, can_view, can_add, can_edit, can_delete, can_approve, can_export)
    SELECT r.id, 'finance_settings',
           (LOWER(r.code) = 'super_admin') OR COALESCE(f.can_view, false),
           LOWER(r.code) = 'super_admin', LOWER(r.code) = 'super_admin', LOWER(r.code) = 'super_admin',
           LOWER(r.code) = 'super_admin', LOWER(r.code) = 'super_admin'
      FROM roles r
      LEFT JOIN role_permissions f ON f.role_id = r.id AND f.module = 'finance'
    ON CONFLICT (role_id, module) DO NOTHING`);

  // the finance team's working set on Finance pages
  await knex.raw(`
    UPDATE role_permissions rp
       SET can_view = true, can_add = true, can_edit = true, can_delete = true, can_export = true
      FROM roles r
     WHERE rp.role_id = r.id AND rp.module = 'finance'
       AND LOWER(r.code) IN ('finance', 'finance_manager', 'accounts_exec')`);
}

export async function down(knex) {
  await knex.raw(`DELETE FROM role_permissions WHERE module = 'finance_settings'`);
  await knex.raw(`
    UPDATE role_permissions rp SET can_delete = false
      FROM roles r WHERE rp.role_id = r.id AND rp.module = 'finance' AND LOWER(r.code) IN ('finance', 'accounts_exec')`);
}
