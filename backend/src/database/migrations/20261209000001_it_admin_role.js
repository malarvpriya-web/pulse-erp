/**
 * 20261209000001 — IT Administrator role (code `it_admin`), 9 Dec 26.
 *
 * Owner: the IT person must look after company laptops and desktops (view the
 * screen, take control, unlock USB, set the controls) without being made a
 * full Administrator.
 *
 * Grants: assets view / add / edit / export (Asset Management + Laptops &
 * Desktops). Every other permission module gets an all-false row, the
 * convention every role follows (see 20261112000005_security_role_full_matrix),
 * so requirePermission never meets PERMISSION_NOT_CONFIGURED.
 *
 * Menu: the role holds the 'HR' section ONLY for Employee Records → Asset
 * Management and Laptops & Desktops plus its own self-service rows
 * (frontend menuCatalog.js IT_ADMIN_HR_SCOPED_PAGES). Server routes that let
 * it act: itDevices.routes.js (MANAGE_ROLES, REMOTE_ROLES) and
 * employee-assets.routes.js (HR_ROLES).
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 * Rollback: down() removes the role, its grants and its user_roles rows.
 */
export const IT_ADMIN_ROLE = {
  code: 'it_admin', role_name: 'IT Administrator', label: 'IT Administrator',
  description: 'Company laptops and desktops: asset allocation, software rules, USB unlock, remote screen view and control',
};

export async function up(knex) {
  const { rows: [owner] } = await knex.raw(`SELECT company_id FROM roles WHERE LOWER(code) = 'super_admin' ORDER BY id LIMIT 1`);
  const { rows: existing } = await knex.raw(`SELECT id FROM roles WHERE LOWER(code) = $1`, [IT_ADMIN_ROLE.code]);
  if (!existing.length) {
    await knex.raw(
      `INSERT INTO roles (role_name, code, label, description, is_active, company_id) VALUES ($1, $2, $3, $4, true, $5)`,
      [IT_ADMIN_ROLE.role_name, IT_ADMIN_ROLE.code, IT_ADMIN_ROLE.label, IT_ADMIN_ROLE.description, owner?.company_id ?? null]);
  }
  await knex.raw(`
    INSERT INTO role_permissions (role_id, module, can_view, can_add, can_edit, can_delete, can_approve, can_export)
    SELECT r.id, 'assets', true, true, true, false, false, true
      FROM roles r WHERE LOWER(r.code) = 'it_admin'
    ON CONFLICT (role_id, module) DO NOTHING`);
  await knex.raw(`
    INSERT INTO role_permissions (role_id, module, can_view, can_add, can_edit, can_delete, can_approve, can_export)
    SELECT r.id, m.module, false, false, false, false, false, false
      FROM roles r
      CROSS JOIN (SELECT DISTINCT module FROM role_permissions) m
     WHERE LOWER(r.code) = 'it_admin'
    ON CONFLICT (role_id, module) DO NOTHING`);
}

export async function down(knex) {
  await knex.raw(`DELETE FROM role_permissions WHERE role_id IN (SELECT id FROM roles WHERE LOWER(code) = 'it_admin')`);
  await knex.raw(`DELETE FROM user_roles WHERE role_id IN (SELECT id FROM roles WHERE LOWER(code) = 'it_admin')`);
  await knex.raw(`DELETE FROM roles WHERE LOWER(code) = 'it_admin'`);
}
