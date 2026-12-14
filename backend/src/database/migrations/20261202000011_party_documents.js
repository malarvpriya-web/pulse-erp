/**
 * 20261202000011 — Finance → Customers & Suppliers (2 Dec 26).
 *
 * 1. party_documents. The party view has always had a Documents tab whose
 *    Upload posted to /finance/parties/:id/documents — a route that never
 *    existed. The error was swallowed, so every upload "worked" and nothing was
 *    kept; the tab always said "No documents uploaded yet". This is the table
 *    the new routes keep them in (GST certificate, PAN, cancelled cheque, MSME
 *    certificate, agreement, …).
 *
 * 2. One GSTIN per company. GSTIN is a legal identity, yet two parties in one
 *    company could carry the same one (only an ordinary index existed), which
 *    splits one supplier's bills or one customer's invoices across two ledgers.
 *    The API now refuses it; this index makes the database agree. No live row
 *    has a GSTIN yet, so nothing conflicts.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS party_documents (
      id           SERIAL PRIMARY KEY,
      company_id   INTEGER REFERENCES companies(id) ON DELETE CASCADE,
      party_id     UUID NOT NULL REFERENCES parties(id) ON DELETE CASCADE,
      doc_type     VARCHAR(60) NOT NULL DEFAULT 'Other',
      file_name    VARCHAR(255) NOT NULL,
      file_url     TEXT NOT NULL,
      mime_type    VARCHAR(120),
      file_size    INTEGER,
      notes        TEXT,
      uploaded_by  INTEGER,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      deleted_at   TIMESTAMPTZ
    )`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_party_documents_party
    ON party_documents (party_id) WHERE deleted_at IS NULL`);

  await knex.raw(`CREATE UNIQUE INDEX IF NOT EXISTS parties_company_gstin_unique
    ON parties (COALESCE(company_id, 0), gstin)
    WHERE gstin IS NOT NULL AND deleted_at IS NULL`);
}

export async function down(knex) {
  await knex.raw(`DROP INDEX IF EXISTS parties_company_gstin_unique`);
  await knex.raw(`DROP TABLE IF EXISTS party_documents`);
}
