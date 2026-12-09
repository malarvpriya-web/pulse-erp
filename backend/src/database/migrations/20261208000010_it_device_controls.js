/**
 * 20261208000010 — Laptops & Desktops: remote access, USB lock, NAS folders (8 Dec 26).
 *
 * Owner: company PCs stay in the office (field laptops are reached the same
 * way). IT must be able to view the screen / take control (like UltraViewer).
 * Staff must not copy important files away, so USB storage is blocked and
 * files live on the Synology NAS. Owner decision: no on-screen notice during
 * a remote session (used mainly while an employee is serving notice).
 *
 *   it_device_settings   one row per company: remote-access server
 *                        (MeshCentral), its agent download link, USB policy,
 *                        NAS share / drive letter / Desktop+Documents target.
 *   it_devices  (+cols)  USB unlock window, what the machine last reported
 *                        (USB state, remote agent, folders on NAS).
 *   it_device_actions    who opened a remote session / unlocked USB, when,
 *                        why. Never deleted with the page; kept with the device.
 *
 * The script (PulseDeviceCheck.ps1 1.1) asks /agent/policy every 15 minutes
 * and applies what it gets back, so an unlock reaches the PC within 15 min.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 * Rollback: down() drops the two tables and the added columns.
 */
export async function up(knex) {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS it_device_settings (
      company_id           INTEGER PRIMARY KEY,
      remote_url           VARCHAR(300),
      remote_agent_url     VARCHAR(1000),
      usb_policy           VARCHAR(12) NOT NULL DEFAULT 'block',
      nas_share            VARCHAR(300),
      nas_drive_letter     CHAR(1) NOT NULL DEFAULT 'Z',
      redirect_folders     BOOLEAN NOT NULL DEFAULT false,
      redirect_root        VARCHAR(300),
      redirect_applies_to  VARCHAR(10) NOT NULL DEFAULT 'Desktop',
      updated_by           INTEGER,
      updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT it_device_settings_usb_chk CHECK (usb_policy IN ('block','readonly','allow')),
      CONSTRAINT it_device_settings_applies_chk CHECK (redirect_applies_to IN ('All','Laptop','Desktop'))
    )`);

  await knex.raw(`
    ALTER TABLE it_devices
      ADD COLUMN IF NOT EXISTS usb_unlock_until     TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS usb_unlock_reason    VARCHAR(500),
      ADD COLUMN IF NOT EXISTS usb_state            VARCHAR(12),
      ADD COLUMN IF NOT EXISTS remote_agent_on      BOOLEAN,
      ADD COLUMN IF NOT EXISTS folders_on_nas       BOOLEAN,
      ADD COLUMN IF NOT EXISTS nas_reachable        BOOLEAN,
      ADD COLUMN IF NOT EXISTS policy_seen_at       TIMESTAMPTZ`);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS it_device_actions (
      id          SERIAL PRIMARY KEY,
      company_id  INTEGER NOT NULL,
      device_id   INTEGER NOT NULL REFERENCES it_devices(id) ON DELETE CASCADE,
      action      VARCHAR(20) NOT NULL,
      reason      VARCHAR(500),
      until_at    TIMESTAMPTZ,
      user_id     INTEGER,
      user_name   VARCHAR(200),
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT it_device_actions_chk CHECK (action IN ('remote_view','remote_control','usb_unlock','usb_lock'))
    )`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_it_device_actions_device ON it_device_actions(device_id, created_at DESC)`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_it_device_actions_company ON it_device_actions(company_id, created_at DESC)`);
}

export async function down(knex) {
  await knex.raw(`DROP TABLE IF EXISTS it_device_actions`);
  await knex.raw(`DROP TABLE IF EXISTS it_device_settings`);
  await knex.raw(`
    ALTER TABLE it_devices
      DROP COLUMN IF EXISTS usb_unlock_until, DROP COLUMN IF EXISTS usb_unlock_reason,
      DROP COLUMN IF EXISTS usb_state, DROP COLUMN IF EXISTS remote_agent_on,
      DROP COLUMN IF EXISTS folders_on_nas, DROP COLUMN IF EXISTS nas_reachable,
      DROP COLUMN IF EXISTS policy_seen_at`);
}
