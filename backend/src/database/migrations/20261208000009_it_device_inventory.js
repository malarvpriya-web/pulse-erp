/**
 * 20261208000009 — Laptops & Desktops (IT device inventory), 8 Dec 26.
 *
 * Owner: "Whatever system I give to the employees needs to be tracked. I can
 * open and check everybody's laptop or desktop. While installing, check what is
 * available and what needs to be installed."
 *
 * Employee Assets (employee_asset_allocations) records WHO holds a laptop. It
 * never knew what was ON it. A PowerShell check script
 * (frontend/public/downloads/PulseDeviceCheck.ps1) now runs on each company
 * machine while IT sets it up, and again every day. It reads hardware,
 * installed software and security settings and sends them here. The server
 * compares the result with the company's software rules and answers with what
 * is missing / not allowed, which the script prints on screen.
 *
 *   it_device_enrollment_keys  company key IT types once per machine (stored hashed)
 *   it_devices                 one row per machine; latest snapshot + compliance
 *   it_device_software         installed programs, replaced on every check-in
 *   it_device_checkins         history: one row per check-in (summary only)
 *   it_software_rules          Required / Not allowed programs per company
 *
 * Holder: matched by serial number to a live employee_asset_allocations row,
 * or set by hand on the page.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 * Rollback: down() drops the five tables.
 */
export async function up(knex) {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS it_device_enrollment_keys (
      id            SERIAL PRIMARY KEY,
      company_id    INTEGER NOT NULL,
      label         VARCHAR(120),
      key_hash      CHAR(64) NOT NULL UNIQUE,
      key_hint      VARCHAR(12),
      created_by    INTEGER,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_used_at  TIMESTAMPTZ,
      revoked_at    TIMESTAMPTZ
    )`);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS it_devices (
      id                  SERIAL PRIMARY KEY,
      company_id          INTEGER NOT NULL,
      device_uid          VARCHAR(160) NOT NULL,
      token_hash          CHAR(64),
      hostname            VARCHAR(120),
      device_type         VARCHAR(30),
      manufacturer        VARCHAR(120),
      model               VARCHAR(160),
      serial_number       VARCHAR(120),
      bios_version        VARCHAR(120),
      os_name             VARCHAR(160),
      os_version          VARCHAR(60),
      os_build            VARCHAR(60),
      os_install_date     DATE,
      cpu                 VARCHAR(200),
      cpu_cores           INTEGER,
      ram_gb              NUMERIC(8,1),
      disk_total_gb       NUMERIC(10,1),
      disk_free_gb        NUMERIC(10,1),
      ip_address          VARCHAR(60),
      mac_addresses       TEXT,
      logged_in_user      VARCHAR(160),
      domain_or_workgroup VARCHAR(160),
      bitlocker_on        BOOLEAN,
      antivirus_on        BOOLEAN,
      antivirus_name      VARCHAR(160),
      antivirus_updated   BOOLEAN,
      firewall_on         BOOLEAN,
      last_os_update      DATE,
      pending_reboot      BOOLEAN,
      local_admins        JSONB NOT NULL DEFAULT '[]'::jsonb,
      software_count      INTEGER NOT NULL DEFAULT 0,
      compliance_status   VARCHAR(20) NOT NULL DEFAULT 'unknown',
      issues              JSONB NOT NULL DEFAULT '[]'::jsonb,
      employee_id         INTEGER REFERENCES employees(id) ON DELETE SET NULL,
      asset_allocation_id INTEGER REFERENCES employee_asset_allocations(id) ON DELETE SET NULL,
      holder_source       VARCHAR(10),
      status              VARCHAR(20) NOT NULL DEFAULT 'active',
      notes               TEXT,
      agent_version       VARCHAR(20),
      enrolled_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen_at        TIMESTAMPTZ,
      created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT it_devices_status_chk CHECK (status IN ('active','retired')),
      CONSTRAINT it_devices_compliance_chk CHECK (compliance_status IN ('unknown','compliant','attention','non_compliant')),
      CONSTRAINT it_devices_holder_src_chk CHECK (holder_source IS NULL OR holder_source IN ('serial','manual'))
    )`);
  await knex.raw(`CREATE UNIQUE INDEX IF NOT EXISTS uq_it_devices_company_uid ON it_devices(company_id, device_uid)`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_it_devices_employee ON it_devices(employee_id)`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_it_devices_serial ON it_devices(company_id, LOWER(serial_number))`);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS it_device_software (
      id            BIGSERIAL PRIMARY KEY,
      device_id     INTEGER NOT NULL REFERENCES it_devices(id) ON DELETE CASCADE,
      name          VARCHAR(300) NOT NULL,
      version       VARCHAR(120),
      publisher     VARCHAR(200),
      install_date  DATE
    )`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_it_device_software_device ON it_device_software(device_id)`);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS it_device_checkins (
      id                BIGSERIAL PRIMARY KEY,
      device_id         INTEGER NOT NULL REFERENCES it_devices(id) ON DELETE CASCADE,
      received_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      kind              VARCHAR(10) NOT NULL DEFAULT 'checkin',
      compliance_status VARCHAR(20),
      issues            JSONB NOT NULL DEFAULT '[]'::jsonb,
      software_count    INTEGER,
      disk_free_gb      NUMERIC(10,1),
      ip_address        VARCHAR(60),
      logged_in_user    VARCHAR(160)
    )`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_it_device_checkins_device ON it_device_checkins(device_id, received_at DESC)`);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS it_software_rules (
      id            SERIAL PRIMARY KEY,
      company_id    INTEGER NOT NULL,
      name          VARCHAR(160) NOT NULL,
      match_text    VARCHAR(160) NOT NULL,
      rule_type     VARCHAR(12) NOT NULL,
      applies_to    VARCHAR(20) NOT NULL DEFAULT 'All',
      winget_id     VARCHAR(160),
      notes         TEXT,
      is_active     BOOLEAN NOT NULL DEFAULT true,
      created_by    INTEGER,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT it_software_rules_type_chk CHECK (rule_type IN ('required','blocked')),
      CONSTRAINT it_software_rules_applies_chk CHECK (applies_to IN ('All','Laptop','Desktop'))
    )`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_it_software_rules_company ON it_software_rules(company_id)`);
}

export async function down(knex) {
  await knex.raw(`DROP TABLE IF EXISTS it_device_checkins`);
  await knex.raw(`DROP TABLE IF EXISTS it_device_software`);
  await knex.raw(`DROP TABLE IF EXISTS it_devices`);
  await knex.raw(`DROP TABLE IF EXISTS it_software_rules`);
  await knex.raw(`DROP TABLE IF EXISTS it_device_enrollment_keys`);
}
