import pool from '../db.js';
import { nextCustPartyCode, nextSuppPartyCode } from '../../../shared/docNumber.js';

/**
 * Writes for the party master. Reads — with balances, ledger and ageing — live
 * in services/parties.service.js (02 Dec 26). The old findAll()/findById()
 * here summed only invoice balances, so every supplier showed ₹0 owed, and
 * findById()/update() took any id with no company check.
 */
class PartiesRepository {
  async create(data, client) {
    const {
      party_code, party_type, name, contact_person, designation, email, phone, mobile,
      address, city, state, pincode, country, website,
      gstin, pan, msme_number, industry,
      tax_id, credit_limit, payment_terms, currency,
      bank_name, bank_account, ifsc,
      opening_balance, notes, is_active,
      company_id,
    } = data;

    const result = await (client || pool).query(
      `INSERT INTO parties (
         party_code, party_type, name, contact_person, designation,
         email, phone, mobile, address, city, state, pincode, country, website,
         gstin, pan, msme_number, industry,
         tax_id, credit_limit, payment_terms, currency,
         bank_name, bank_account, ifsc,
         opening_balance, notes, is_active, company_id
       )
       VALUES (
         $1,  $2,  $3,  $4,  $5,
         $6,  $7,  $8,  $9,  $10, $11, $12, $13, $14,
         $15, $16, $17, $18,
         $19, $20, $21, $22,
         $23, $24, $25,
         $26, $27, $28, $29
       ) RETURNING *`,
      [
        party_code, party_type, name, contact_person ?? null, designation ?? null,
        email ?? null, phone ?? null, mobile ?? null, address ?? null,
        city ?? null, state ?? null, pincode ?? null, country ?? 'India', website ?? null,
        gstin ?? null, pan ?? null, msme_number ?? null, industry ?? null,
        tax_id ?? null, credit_limit ?? null, payment_terms ?? 30, currency ?? 'INR',
        bank_name ?? null, bank_account ?? null, ifsc ?? null,
        opening_balance ?? 0, notes ?? null, is_active !== false,
        company_id ?? null,
      ]
    );
    return result.rows[0];
  }

  /**
   * A genuine PATCH (02 Dec 26). The old update() rewrote all 26 columns from
   * whatever was sent, so the Activate/Deactivate toggle had to resend the whole
   * row (computed balances included) and anything a caller left out was nulled
   * or reset — payment terms to 30, country to India. party_type was not in the
   * SET list at all, so the type buttons on Edit silently did nothing. Only the
   * keys in `patch` change; callers pass the output of parties.service
   * cleanParty(), which allows only the editable columns.
   */
  async update(id, patch, client) {
    const db = client || pool;
    const keys = Object.keys(patch || {});
    if (!keys.length) {
      const { rows } = await db.query('SELECT * FROM parties WHERE id = $1 AND deleted_at IS NULL', [id]);
      return rows[0];
    }
    const sets = keys.map((k, i) => `${k} = $${i + 1}`);
    const { rows } = await db.query(
      `UPDATE parties SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP
        WHERE id = $${keys.length + 1} AND deleted_at IS NULL RETURNING *`,
      [...keys.map(k => patch[k]), id]
    );
    return rows[0];
  }

  async softDelete(id, client) {
    const result = await (client || pool).query(
      `UPDATE parties SET deleted_at = CURRENT_TIMESTAMP, is_active = false
        WHERE id = $1 AND deleted_at IS NULL RETURNING *`,
      [id]
    );
    return result.rows[0];
  }

  // Customer and Both run the CUST- series, Supplier the SUPP- series ('Both'
  // used to fall into SUPP-). One generator for the whole app: docNumber.js.
  async getNextCode(partyType, client) {
    return String(partyType).toLowerCase() === 'supplier'
      ? nextSuppPartyCode(client)
      : nextCustPartyCode(client);
  }
}

export default new PartiesRepository();
