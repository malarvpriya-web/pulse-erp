/**
 * 20261214000004_vendor_registration_commercial_terms.js
 *
 * One way to add a vendor (14 Dec 26, owner decision): Vendor Center had two —
 * Master "+ Add Vendor" wrote straight into `vendors` as active with no review,
 * and Registrations "Register Vendor" went SCM → Quality → Finance → Management.
 * Every new vendor now goes through the registration, so the registration has to
 * carry the commercial terms the Master form used to set directly; management
 * approval copies them into the vendor master.
 */
export async function up(knex) {
  await knex.raw(`
    ALTER TABLE vendor_registrations
      ADD COLUMN IF NOT EXISTS category           varchar(100),
      ADD COLUMN IF NOT EXISTS lead_time_days     integer,
      ADD COLUMN IF NOT EXISTS credit_limit       numeric(15,2),
      ADD COLUMN IF NOT EXISTS payment_terms_days integer,
      ADD COLUMN IF NOT EXISTS submitted_by       integer`);
}

export async function down(knex) {
  await knex.raw(`
    ALTER TABLE vendor_registrations
      DROP COLUMN IF EXISTS category,
      DROP COLUMN IF EXISTS lead_time_days,
      DROP COLUMN IF EXISTS credit_limit,
      DROP COLUMN IF EXISTS payment_terms_days,
      DROP COLUMN IF EXISTS submitted_by`);
}
