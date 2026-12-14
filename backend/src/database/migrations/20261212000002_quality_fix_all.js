/**
 * Quality module check — fix-all (12 Dec 26).
 *
 * 1. ONE inspection record for all four inspection stages:
 *      SUPPLIER  at the supplier's works, before dispatch (source inspection)
 *      IQC       incoming, against a goods receipt
 *      IPQC      in-process, against a production order
 *      FQC       final, against a production order
 *    inspection_reports gains the lot / sample / accepted / rejected quantities
 *    and the links (supplier, PO, item, production order, sampling plan,
 *    instrument) so inspection ratio, rejection % and PPM can be computed per
 *    stage and per supplier. `stage` is normalised to those four codes and
 *    `status` to the workflow (pending | in-progress | completed | cancelled);
 *    the verdict lives in overall_result (pass | fail | conditional).
 * 2. Quality planning: sampling plans (AQL / percent / fixed / 100 %), inspection
 *    plans (item / supplier + stage → checklist + sampling plan), and company
 *    ownership + an active flag on checklists. Checklist `type` moves to the
 *    same stage codes (inward→IQC, in-process→IPQC, final→FQC, fat→FAT).
 * 3. Quality audits (internal / supplier / process / product) with findings.
 * 4. quality_tests vocab: stage incoming/in_process/final → IQC/IPQC/FQC and
 *    source_type 'production' → production_order (what every reader filters on).
 * 5. FAT / SAT: test_runs is the one record. A SAT typed on the old screen was
 *    stored with test_stage defaulting to 'FAT' — fixed. The Projects FAT/SAT
 *    trackers (fat_trackers / sat_trackers, seed rows only) are renamed
 *    *_retired_20261212 and replaced by views of the same name over test_runs,
 *    so Customer 360, Project 360, Order Journey, genealogy, e-sign and the SAT
 *    lifecycle gate now read the Quality FAT/SAT records.
 * 6. quality_settings: default sampling plan + "overdue calibration blocks
 *    inspection" switch.
 */

const FAT_VIEW = `
  CREATE VIEW fat_trackers AS
  SELECT tr.id, tr.project_id, tr.company_id, tr.production_order_id,
         COALESCE(tr.run_number, 'FAT-' || tr.id)                  AS fat_number,
         tr.serial_number, tr.product_name,
         COALESCE(tr.customer_witness_date, tr.started_at::date, tr.created_at::date) AS scheduled_date,
         tr.completed_at::date                                      AS actual_date,
         CASE WHEN LOWER(COALESCE(tr.status,'')) = 'cancelled' THEN 'cancelled'
              WHEN tr.overall_result = 'pass' THEN 'passed'
              WHEN tr.overall_result = 'fail' THEN 'failed'
              WHEN LOWER(COALESCE(tr.status,'')) IN ('in-progress','in_progress') OR tr.overall_result = 'hold' THEN 'in_progress'
              ELSE 'scheduled' END                                  AS status,
         tr.site_location                                           AS test_location,
         tr.customer_witness                                        AS client_witness,
         tr.executed_by_name                                        AS engineer_name,
         NULL::text                                                 AS test_parameters,
         (SELECT COUNT(*)::int FROM punch_points p WHERE p.test_run_id = tr.id
             AND LOWER(COALESCE(p.status,'')) NOT IN ('closed','waived')) AS punch_points,
         tr.notes                                                   AS remarks,
         CASE WHEN tr.overall_result = 'fail' THEN tr.remarks END   AS failure_description,
         NULL::date AS retest_date, NULL::text AS certificate_number, NULL::date AS certificate_date,
         tr.created_by, tr.created_at, tr.updated_at,
         NULL::text AS drive_file_id, NULL::text AS drive_link
    FROM test_runs tr
   WHERE tr.test_stage = 'FAT' AND tr.deleted_at IS NULL`;

const SAT_VIEW = `
  CREATE VIEW sat_trackers AS
  SELECT tr.id, tr.project_id, tr.company_id, NULL::int AS commissioning_report_id,
         COALESCE(tr.run_number, 'SAT-' || tr.id)                  AS sat_number,
         tr.serial_number, tr.product_name,
         tr.site_location AS site_name, NULL::text AS site_address,
         COALESCE(tr.customer_witness_date, tr.started_at::date, tr.created_at::date) AS scheduled_date,
         tr.completed_at::date                                      AS actual_date,
         CASE WHEN LOWER(COALESCE(tr.status,'')) = 'cancelled' THEN 'cancelled'
              WHEN tr.overall_result = 'pass' THEN 'passed'
              WHEN tr.overall_result = 'fail' THEN 'failed'
              WHEN LOWER(COALESCE(tr.status,'')) IN ('in-progress','in_progress') OR tr.overall_result = 'hold' THEN 'in_progress'
              ELSE 'scheduled' END                                  AS status,
         tr.customer_witness AS client_representative, NULL::text AS client_witness_designation,
         tr.executed_by_name AS engineer_name, NULL::text AS test_parameters,
         (SELECT COUNT(*)::int FROM punch_points p WHERE p.test_run_id = tr.id
             AND LOWER(COALESCE(p.status,'')) NOT IN ('closed','waived')) AS punch_points,
         tr.notes AS remarks,
         CASE WHEN tr.overall_result = 'fail' THEN tr.remarks END   AS failure_description,
         NULL::date AS retest_date, NULL::text AS certificate_number, NULL::date AS certificate_date,
         COALESCE(tr.customer_accepted, false)                      AS client_signed_off,
         tr.customer_accepted_at::date                              AS client_signoff_date,
         tr.created_by, tr.created_at, tr.updated_at,
         NULL::text AS drive_file_id, NULL::text AS drive_link
    FROM test_runs tr
   WHERE tr.test_stage = 'SAT' AND tr.deleted_at IS NULL`;

// ISO 2859-1, single sampling, normal inspection, General Inspection Level II,
// AQL 2.5 (arrows resolved: D uses C's plan, E uses F's, P/Q use N's).
// A lot smaller than the sample size is inspected 100 %.
const AQL_25_II = [
  { lot_from: 2,      lot_to: 50,     sample: 5,   accept: 0,  reject: 1 },
  { lot_from: 51,     lot_to: 150,    sample: 20,  accept: 1,  reject: 2 },
  { lot_from: 151,    lot_to: 280,    sample: 32,  accept: 2,  reject: 3 },
  { lot_from: 281,    lot_to: 500,    sample: 50,  accept: 3,  reject: 4 },
  { lot_from: 501,    lot_to: 1200,   sample: 80,  accept: 5,  reject: 6 },
  { lot_from: 1201,   lot_to: 3200,   sample: 125, accept: 7,  reject: 8 },
  { lot_from: 3201,   lot_to: 10000,  sample: 200, accept: 10, reject: 11 },
  { lot_from: 10001,  lot_to: 35000,  sample: 315, accept: 14, reject: 15 },
  { lot_from: 35001,  lot_to: null,   sample: 500, accept: 21, reject: 22 },
];

export async function up(knex) {
  // ── 1. inspection_reports ────────────────────────────────────────────────
  await knex.raw(`
    ALTER TABLE inspection_reports
      ADD COLUMN IF NOT EXISTS inspection_no       VARCHAR(30),
      ADD COLUMN IF NOT EXISTS vendor_id           INT,
      ADD COLUMN IF NOT EXISTS po_id               INT,
      ADD COLUMN IF NOT EXISTS item_id             INT,
      ADD COLUMN IF NOT EXISTS production_order_id INT,
      ADD COLUMN IF NOT EXISTS batch_number        VARCHAR(80),
      ADD COLUMN IF NOT EXISTS lot_qty             NUMERIC(14,3),
      ADD COLUMN IF NOT EXISTS sample_qty          NUMERIC(14,3),
      ADD COLUMN IF NOT EXISTS accepted_qty        NUMERIC(14,3),
      ADD COLUMN IF NOT EXISTS rejected_qty        NUMERIC(14,3),
      ADD COLUMN IF NOT EXISTS defect_type         VARCHAR(80),
      ADD COLUMN IF NOT EXISTS sampling_plan_id    INT,
      ADD COLUMN IF NOT EXISTS accept_number       INT,
      ADD COLUMN IF NOT EXISTS reject_number       INT,
      ADD COLUMN IF NOT EXISTS instrument_id       INT,
      ADD COLUMN IF NOT EXISTS inspection_location VARCHAR(160),
      ADD COLUMN IF NOT EXISTS planned_date        DATE,
      ADD COLUMN IF NOT EXISTS ncr_id              INT,
      ADD COLUMN IF NOT EXISTS created_by          INT,
      ADD COLUMN IF NOT EXISTS completed_at        TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS deleted_at          TIMESTAMPTZ`);
  await knex.raw(`
    UPDATE inspection_reports r SET stage = CASE
        WHEN UPPER(COALESCE(r.stage,'')) IN ('SUPPLIER','IQC','IPQC','FQC') THEN UPPER(r.stage)
        WHEN LOWER(c.type) IN ('inward','incoming','iqc') THEN 'IQC'
        WHEN LOWER(c.type) IN ('in-process','in_process','ipqc') THEN 'IPQC'
        WHEN LOWER(c.type) IN ('final','fqc') THEN 'FQC'
        ELSE 'IQC' END
      FROM inspection_checklists c WHERE c.id = r.checklist_id`);
  await knex.raw(`UPDATE inspection_reports SET inspection_no = 'QI-' || LPAD(id::text, 5, '0') WHERE inspection_no IS NULL`);
  await knex.raw(`UPDATE inspection_reports SET production_order_id = reference_id
                   WHERE production_order_id IS NULL AND reference_type = 'production_order'`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_inspection_reports_stage ON inspection_reports(company_id, stage, inspected_at)`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_inspection_reports_vendor ON inspection_reports(vendor_id) WHERE vendor_id IS NOT NULL`);

  // ── 2. planning ──────────────────────────────────────────────────────────
  await knex.raw(`
    ALTER TABLE inspection_checklists
      ADD COLUMN IF NOT EXISTS company_id  INT,
      ADD COLUMN IF NOT EXISTS description TEXT,
      ADD COLUMN IF NOT EXISTS active      BOOLEAN NOT NULL DEFAULT true,
      ADD COLUMN IF NOT EXISTS updated_at  TIMESTAMPTZ`);
  await knex.raw(`
    UPDATE inspection_checklists SET type = CASE
        WHEN LOWER(type) IN ('inward','incoming','iqc') THEN 'IQC'
        WHEN LOWER(type) IN ('in-process','in_process','ipqc') THEN 'IPQC'
        WHEN LOWER(type) IN ('final','fqc') THEN 'FQC'
        WHEN LOWER(type) = 'fat' THEN 'FAT'
        WHEN LOWER(type) IN ('supplier','source') THEN 'SUPPLIER'
        ELSE type END`);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS quality_sampling_plans (
      id              SERIAL PRIMARY KEY,
      company_id      INT,
      name            VARCHAR(120) NOT NULL,
      method          VARCHAR(20)  NOT NULL CHECK (method IN ('aql','percent','fixed','full')),
      aql             NUMERIC(6,3),
      inspection_level VARCHAR(10),
      sample_percent  NUMERIC(6,2),
      fixed_sample    INT,
      accept_number   INT NOT NULL DEFAULT 0,
      rules           JSONB NOT NULL DEFAULT '[]',
      notes           TEXT,
      active          BOOLEAN NOT NULL DEFAULT true,
      created_by      INT,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at      TIMESTAMPTZ
    )`);
  const { rows: [have] } = await knex.raw(`SELECT COUNT(*)::int n FROM quality_sampling_plans WHERE company_id IS NULL`);
  if (!have.n) {
    await knex.raw(
      `INSERT INTO quality_sampling_plans (company_id, name, method, aql, inspection_level, rules, notes) VALUES
         (NULL, 'AQL 2.5 — General Level II (normal, single)', 'aql', 2.5, 'II', $1::jsonb,
          'ISO 2859-1 single sampling, normal inspection, General Inspection Level II. A lot smaller than the sample is inspected 100 %. Check against your copy of the standard.')`,
      [JSON.stringify(AQL_25_II)]);
    await knex.raw(`
      INSERT INTO quality_sampling_plans (company_id, name, method, sample_percent, accept_number, notes) VALUES
        (NULL, '10 % sample, accept on zero defects', 'percent', 10, 0, 'Inspect 10 % of the lot (at least 1 piece); any defective rejects the lot.')`);
    await knex.raw(`
      INSERT INTO quality_sampling_plans (company_id, name, method, accept_number, notes) VALUES
        (NULL, '100 % inspection', 'full', 0, 'Every piece is inspected; defectives are rejected piece by piece.')`);
  }

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS quality_inspection_plans (
      id               SERIAL PRIMARY KEY,
      company_id       INT NOT NULL,
      stage            VARCHAR(10) NOT NULL CHECK (stage IN ('SUPPLIER','IQC','IPQC','FQC')),
      item_id          INT,
      vendor_id        INT,
      checklist_id     INT REFERENCES inspection_checklists(id) ON DELETE SET NULL,
      sampling_plan_id INT REFERENCES quality_sampling_plans(id) ON DELETE SET NULL,
      mandatory        BOOLEAN NOT NULL DEFAULT true,
      notes            TEXT,
      active           BOOLEAN NOT NULL DEFAULT true,
      created_by       INT,
      created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at       TIMESTAMPTZ
    )`);

  // ── 3. audits ────────────────────────────────────────────────────────────
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS quality_audits (
      id              SERIAL PRIMARY KEY,
      company_id      INT NOT NULL,
      audit_no        VARCHAR(30),
      audit_type      VARCHAR(20) NOT NULL CHECK (audit_type IN ('internal','supplier','process','product','customer')),
      title           VARCHAR(200) NOT NULL,
      vendor_id       INT,
      department      VARCHAR(120),
      standard_ref    VARCHAR(120),
      scope           TEXT,
      lead_auditor_id INT,
      auditors        VARCHAR(250),
      planned_date    DATE,
      actual_date     DATE,
      status          VARCHAR(20) NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','in_progress','completed','closed','cancelled')),
      result          VARCHAR(20) CHECK (result IN ('pass','conditional','fail')),
      score           NUMERIC(5,1),
      summary         TEXT,
      created_by      INT,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at      TIMESTAMPTZ,
      deleted_at      TIMESTAMPTZ
    )`);
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS quality_audit_findings (
      id            SERIAL PRIMARY KEY,
      audit_id      INT NOT NULL REFERENCES quality_audits(id) ON DELETE CASCADE,
      company_id    INT NOT NULL,
      finding_type  VARCHAR(20) NOT NULL CHECK (finding_type IN ('major_nc','minor_nc','observation','improvement')),
      clause        VARCHAR(60),
      description   TEXT NOT NULL,
      owner_id      INT,
      due_date      DATE,
      status        VARCHAR(20) NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
      ncr_id        INT,
      closed_at     TIMESTAMPTZ,
      created_by    INT,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at    TIMESTAMPTZ
    )`);

  // ── 4. quality_tests vocabulary ─────────────────────────────────────────
  await knex.raw(`
    UPDATE quality_tests SET stage = CASE
        WHEN LOWER(stage) IN ('incoming','iqc') THEN 'IQC'
        WHEN LOWER(stage) IN ('in_process','in-process','ipqc') THEN 'IPQC'
        WHEN LOWER(stage) IN ('final','fqc') THEN 'FQC'
        WHEN LOWER(stage) = 'pdi' THEN 'PDI'
        ELSE stage END`);
  await knex.raw(`UPDATE quality_tests SET source_type = 'production_order'
                   WHERE source_type = 'production' AND production_order_id IS NOT NULL AND operation_id IS NULL`);
  await knex.raw(`UPDATE quality_tests SET source_type = 'production_operation'
                   WHERE source_type = 'production' AND operation_id IS NOT NULL`);

  // ── 5. FAT / SAT ─────────────────────────────────────────────────────────
  await knex.raw(`UPDATE test_runs SET test_stage = 'SAT' WHERE UPPER(test_type) = 'SAT' AND test_stage <> 'SAT'`);
  await knex.raw(`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_class WHERE relname = 'fat_trackers' AND relkind = 'r') THEN
        ALTER TABLE fat_trackers RENAME TO fat_trackers_retired_20261212;
      END IF;
      IF EXISTS (SELECT 1 FROM pg_class WHERE relname = 'sat_trackers' AND relkind = 'r') THEN
        ALTER TABLE sat_trackers RENAME TO sat_trackers_retired_20261212;
      END IF;
    END $$`);
  await knex.raw(`DROP VIEW IF EXISTS fat_trackers`);
  await knex.raw(`DROP VIEW IF EXISTS sat_trackers`);
  await knex.raw(FAT_VIEW);
  await knex.raw(SAT_VIEW);

  // ── 6. settings ──────────────────────────────────────────────────────────
  await knex.raw(`
    ALTER TABLE quality_settings
      ADD COLUMN IF NOT EXISTS default_sampling_plan_id INT,
      ADD COLUMN IF NOT EXISTS calibration_overdue_blocks_inspection BOOLEAN NOT NULL DEFAULT false`);
}

export async function down(knex) {
  await knex.raw(`DROP VIEW IF EXISTS fat_trackers`);
  await knex.raw(`DROP VIEW IF EXISTS sat_trackers`);
  await knex.raw(`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_class WHERE relname = 'fat_trackers_retired_20261212') THEN
        ALTER TABLE fat_trackers_retired_20261212 RENAME TO fat_trackers;
      END IF;
      IF EXISTS (SELECT 1 FROM pg_class WHERE relname = 'sat_trackers_retired_20261212') THEN
        ALTER TABLE sat_trackers_retired_20261212 RENAME TO sat_trackers;
      END IF;
    END $$`);
  await knex.raw(`DROP TABLE IF EXISTS quality_audit_findings`);
  await knex.raw(`DROP TABLE IF EXISTS quality_audits`);
  await knex.raw(`DROP TABLE IF EXISTS quality_inspection_plans`);
  await knex.raw(`DROP TABLE IF EXISTS quality_sampling_plans`);
  await knex.raw(`ALTER TABLE quality_settings DROP COLUMN IF EXISTS default_sampling_plan_id, DROP COLUMN IF EXISTS calibration_overdue_blocks_inspection`);
}
