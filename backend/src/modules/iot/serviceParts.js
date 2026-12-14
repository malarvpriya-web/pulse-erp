/**
 * serviceParts.js — the missing half of the §74 chain.
 *
 * WHAT THIS CLOSES
 * ----------------
 * Phase 4 delivered the left-hand half of the business loop:
 *
 *     telemetry -> alert -> incident -> service ticket -> technician
 *
 * and stopped. The right-hand half — what the technician actually DID, what it
 * consumed, what it cost and what it changed about the machine — existed nowhere.
 * A ticket could be closed with a fan replaced and Pulse would show: no stock
 * movement, no change to the equipment's component history, and no cost. The
 * spare simply evaporated from inventory's point of view.
 *
 * This module completes it:
 *
 *     ... -> technician -> PART REPLACED
 *                            |
 *          +-----------------+------------------+---------------+
 *          |                 |                  |               |
 *    spare_parts       stock_ledger       serial_events   journal_entries
 *    (issue, stock      (item-level        (genealogy:     (Dr warranty or
 *     decremented)       ledger line)       component       repairs expense
 *                                           replaced on     Cr stores & spares
 *                                           this serial)    inventory)
 *          |                 |                  |               |
 *          +-----------------+------------------+---------------+
 *                            |
 *              iot_service_parts (the join row, holding every id above)
 *                            |
 *              iot_device_events PART_REPLACED  -> equipment history
 *              support_tickets.parts_cost       -> job costing
 *
 * NOTHING HERE IS A PARALLEL INVENTORY. Every write lands in the table that
 * module already owns, using its own vocabulary: `spare_parts_movements` with
 * movement_type 'issue', `stock_ledger` with a quantity_out line,
 * `serial_events` against the equipment's own serial, and a balanced
 * `journal_entries` + `journal_lines` pair using the existing chart of accounts.
 *
 * ACCOUNTING
 *   Consuming a spare on a service job moves value out of inventory into expense:
 *
 *     Dr  5052 Warranty Cost            (cover = warranty | amc)
 *     Dr  5024 Repairs & Maintenance    (cover = chargeable | goodwill)
 *         Cr  1034 Stores & Spares Inventory
 *
 *   Which expense account is used depends on who bears the cost, and that is
 *   decided by the equipment's cover at the time of the job — not by a default.
 *   The entry is created as `draft`, exactly like every other auto-entry in
 *   accounting.routes.js, so finance posts it rather than having IoT post
 *   directly into the ledger.
 *
 * ATOMICITY
 *   All of it in ONE transaction. A part issue that decremented stock but failed
 *   to write genealogy would be worse than one that failed entirely: the second
 *   is visible, the first is a silent divergence between two sources of truth.
 */

import pool from '../../config/db.js';
import { recordEvent } from './deviceEvents.js';
import { nextAccountingJournalNumber } from '../../shared/docNumber.js';

/** Which expense account bears the cost, by cover type. */
const EXPENSE_ACCOUNT = {
  warranty: '5052',    // Warranty Cost — the company bears it
  amc: '5052',         // AMC is a pre-sold warranty; same treatment
  goodwill: '5024',    // Repairs & Maintenance — a discretionary write-off
  chargeable: '5024',  // Repairs & Maintenance — recovered on the service invoice
};
const INVENTORY_ACCOUNT = '1034';   // Stores & Spares Inventory

/**
 * Decide the cover for a job from the equipment's own contract state.
 * Explicitly passed cover wins, because a service manager can legitimately
 * declare a goodwill repair on an out-of-warranty unit.
 */
export function resolveCover(equipment, requested = null) {
  if (requested) return requested;
  if (String(equipment?.amc_status || '').toLowerCase() === 'active') return 'amc';
  if (String(equipment?.warranty_status || '').toLowerCase() === 'active') return 'warranty';
  return 'chargeable';
}

async function accountsByCode(db, companyId, codes) {
  const { rows } = await db.query(
    `SELECT id, code, name FROM chart_of_accounts
      WHERE code = ANY($1) AND deleted_at IS NULL
        AND (company_id = $2 OR company_id IS NULL)
      ORDER BY company_id NULLS LAST`,
    [codes, companyId],
  );
  const map = {};
  for (const a of rows) if (!map[a.code]) map[a.code] = a;   // company row wins
  return map;
}

/**
 * Issue a spare part against an IoT-originated service job.
 *
 * @param {object} opts
 * @param {number} opts.companyId
 * @param {number} opts.equipmentId
 * @param {number} opts.partId
 * @param {number} opts.quantity
 * @param {number|null} opts.ticketId
 * @param {number|null} opts.alertId
 * @param {string|null} opts.removedSerial   serial of the component coming OUT
 * @param {string|null} opts.fittedSerial    serial of the component going IN
 * @param {string|null} opts.cover           warranty | amc | chargeable | goodwill
 * @param {string|null} opts.reason
 * @param {number|null} opts.userId
 * @returns {Promise<object>} the iot_service_parts row with every downstream id
 */
export async function issuePart(opts) {
  const {
    companyId, equipmentId, partId, quantity,
    ticketId = null, alertId = null,
    removedSerial = null, fittedSerial = null,
    cover: requestedCover = null, reason = null, userId = null,
  } = opts;

  const qty = Number(quantity);
  if (!Number.isFinite(qty) || qty <= 0) {
    return { ok: false, code: 'BAD_QUANTITY', error: 'quantity must be a positive number' };
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // ── 1. Lock the equipment and the part, in a fixed order ──────────────────
    // Equipment first, then part — the same ordering discipline the ingest path
    // uses, so a concurrent part issue and a concurrent telemetry batch on the
    // same device cannot deadlock against each other.
    const { rows: eqRows } = await client.query(
      `SELECT id, company_id, equipment_name, serial_number, project_id, crm_account_id,
              amc_contract_id, amc_status, warranty_status
         FROM customer_equipment WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [equipmentId, companyId],
    );
    const equipment = eqRows[0];
    if (!equipment) {
      await client.query('ROLLBACK');
      return { ok: false, code: 'EQUIPMENT_NOT_FOUND', error: 'equipment not found in this company' };
    }

    const { rows: partRows } = await client.query(
      `SELECT id, part_code, name, stock_qty, unit_cost, unit, company_id
         FROM spare_parts WHERE id = $1 AND (company_id = $2 OR company_id IS NULL) FOR UPDATE`,
      [partId, companyId],
    );
    const part = partRows[0];
    if (!part) {
      await client.query('ROLLBACK');
      return { ok: false, code: 'PART_NOT_FOUND', error: 'spare part not found in this company' };
    }

    const stockBefore = Number(part.stock_qty) || 0;
    if (stockBefore < qty) {
      // Refused, not allowed to go negative. A negative spare stock is the kind of
      // number that gets explained away for months.
      await client.query('ROLLBACK');
      return {
        ok: false, code: 'INSUFFICIENT_STOCK',
        error: `only ${stockBefore} ${part.unit || 'unit(s)'} of ${part.part_code} in stock, ${qty} requested`,
      };
    }
    const stockAfter = stockBefore - qty;
    const unitCost = Number(part.unit_cost) || 0;
    const totalCost = Number((unitCost * qty).toFixed(4));
    const cover = resolveCover(equipment, requestedCover);

    // ── 2. Spare-parts stock movement ─────────────────────────────────────────
    const { rows: movRows } = await client.query(
      `INSERT INTO spare_parts_movements
         (part_id, movement_type, quantity, reference_type, reference_id,
          unit_cost, total_cost, stock_before, stock_after, remarks, done_by, company_id)
       VALUES ($1,'issue',$2,'iot_service',$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING id`,
      [part.id, qty, ticketId, unitCost, totalCost, stockBefore, stockAfter,
       `IoT service on ${equipment.equipment_name}${reason ? ' — ' + reason : ''}`.slice(0, 500),
       userId != null ? String(userId) : null, companyId],
    );
    await client.query(`UPDATE spare_parts SET stock_qty = $2, updated_at = NOW() WHERE id = $1`, [part.id, stockAfter]);

    // ── 3. Stock ledger line ──────────────────────────────────────────────────
    // spare_parts and inventory_items are separate registries in this schema, so
    // the ledger line is written only when the spare maps to an inventory item by
    // code. Where it does not, that is stated on the returned row rather than
    // being silently skipped.
    let stockLedgerId = null;
    let ledgerNote = null;
    const { rows: itemRows } = await client.query(
      `SELECT id, current_stock FROM inventory_items
        WHERE (item_code = $1 OR item_name = $2) AND company_id = $3 AND deleted_at IS NULL
        LIMIT 1`,
      [part.part_code, part.name, companyId],
    ).catch(() => ({ rows: [] }));

    if (itemRows.length) {
      const balance = Number(itemRows[0].current_stock ?? 0) - qty;
      const { rows: slRows } = await client.query(
        `INSERT INTO stock_ledger
           (item_id, transaction_type, quantity_in, quantity_out, balance_qty, rate, value,
            reference_type, reference_id, transaction_date, remarks, created_by, company_id)
         VALUES ($1,'issue',0,$2,$3,$4,$5,'iot_service',$6,CURRENT_DATE,$7,$8,$9)
         RETURNING id`,
        [itemRows[0].id, qty, balance, unitCost, totalCost, ticketId,
         `IoT service part issue for ${equipment.equipment_name}`, userId, companyId],
      );
      stockLedgerId = slRows[0].id;
    } else {
      ledgerNote = `spare '${part.part_code}' has no matching inventory_items row, so no stock_ledger line was written`;
    }

    // ── 4. Serial genealogy ───────────────────────────────────────────────────
    // The equipment's serial is the parent record; a component swap is an event
    // on it. Without this, "what is inside this unit today" is unanswerable.
    let serialEventId = null;
    let genealogyNote = null;
    if (equipment.serial_number) {
      const { rows: snRows } = await client.query(
        `SELECT id FROM serial_numbers
          WHERE serial_number = $1 AND company_id = $2 AND deleted_at IS NULL LIMIT 1`,
        [equipment.serial_number, companyId],
      );
      if (snRows.length) {
        const description = [
          `Component replaced during IoT-originated service`,
          `Part: ${part.part_code} (${part.name}) x${qty}`,
          removedSerial ? `Removed: ${removedSerial}` : null,
          fittedSerial ? `Fitted: ${fittedSerial}` : null,
          `Cover: ${cover}`,
          reason || null,
        ].filter(Boolean).join('. ');
        const { rows: seRows } = await client.query(
          `INSERT INTO serial_events
             (serial_id, event_type, event_date, description, performed_by, reference_type, reference_id)
           VALUES ($1,'COMPONENT_REPLACED',CURRENT_DATE,$2,$3,'iot_service',$4)
           RETURNING id`,
          [snRows[0].id, description.slice(0, 2000), userId, ticketId],
        );
        serialEventId = seRows[0].id;
      } else {
        genealogyNote = `equipment serial '${equipment.serial_number}' has no serial_numbers master row, so no genealogy event was written`;
      }
    } else {
      genealogyNote = 'equipment has no serial number recorded, so genealogy cannot be updated';
    }

    // ── 5. Financial posting ──────────────────────────────────────────────────
    let journalEntryId = null;
    let financeNote = null;
    if (totalCost > 0) {
      const expenseCode = EXPENSE_ACCOUNT[cover] || EXPENSE_ACCOUNT.chargeable;
      const accts = await accountsByCode(client, companyId, [expenseCode, INVENTORY_ACCOUNT]);
      if (accts[expenseCode] && accts[INVENTORY_ACCOUNT]) {
        const entryNumber = await nextAccountingJournalNumber(client);
        const narration = `IoT service: ${part.part_code} x${qty} on ${equipment.equipment_name}${ticketId ? ` (ticket #${ticketId})` : ''}`;
        const { rows: jeRows } = await client.query(
          `INSERT INTO journal_entries
             (entry_number, entry_date, description, entry_type, reference_type, reference_id,
              status, total_debit, total_credit, company_id, created_by)
           VALUES ($1, CURRENT_DATE, $2, 'auto', 'iot_service', $3, 'draft', $4, $4, $5, $6)
           RETURNING id`,
          [entryNumber, narration.slice(0, 500), ticketId != null ? String(ticketId) : null, totalCost, companyId, userId],
        );
        journalEntryId = jeRows[0].id;
        for (const line of [
          { acct: accts[expenseCode], debit: totalCost, credit: 0 },
          { acct: accts[INVENTORY_ACCOUNT], debit: 0, credit: totalCost },
        ]) {
          await client.query(
            `INSERT INTO journal_lines
               (entry_id, account_id, account_code, account_name, debit, credit, narration, project_id, company_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [journalEntryId, line.acct.id, line.acct.code, line.acct.name,
             line.debit, line.credit, narration.slice(0, 500), equipment.project_id, companyId],
          );
        }
      } else {
        financeNote = `chart of accounts is missing ${expenseCode} or ${INVENTORY_ACCOUNT}, so no journal entry was created`;
      }
    } else {
      financeNote = 'part has no unit cost recorded, so there is nothing to post';
    }

    // ── 6. Ticket job costing ─────────────────────────────────────────────────
    if (ticketId) {
      await client.query(
        `UPDATE support_tickets
            SET parts_cost = COALESCE(parts_cost, 0) + $2, updated_at = NOW()
          WHERE id = $1 AND company_id = $3`,
        [ticketId, totalCost, companyId],
      ).catch(() => {});
    }

    // ── 7. Equipment history ──────────────────────────────────────────────────
    const deviceEventId = await recordEvent(client, {
      companyId, equipmentId: equipment.id, eventType: 'PART_REPLACED',
      source: 'service', alertId, ticketId,
      detail: {
        part_code: part.part_code, part_name: part.name, quantity: qty,
        unit_cost: unitCost, total_cost: totalCost, cover,
        removed_serial: removedSerial, fitted_serial: fittedSerial, reason,
      },
    });

    // ── 8. The join row that ties all of it together ──────────────────────────
    const { rows: spRows } = await client.query(
      `INSERT INTO iot_service_parts
         (company_id, equipment_id, ticket_id, alert_id, part_id, quantity, unit_cost, total_cost,
          removed_serial, fitted_serial, cover, reason, issued_by,
          movement_id, stock_ledger_id, serial_event_id, journal_entry_id, device_event_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       RETURNING *`,
      [companyId, equipment.id, ticketId, alertId, part.id, qty, unitCost, totalCost,
       removedSerial, fittedSerial, cover, reason, userId,
       movRows[0].id, stockLedgerId, serialEventId, journalEntryId, deviceEventId],
    );

    await client.query('COMMIT');

    console.log(JSON.stringify({
      ts: new Date().toISOString(), level: 'INFO', event: 'iot_service_part_issued',
      company_id: companyId, equipment_id: equipment.id, ticket_id: ticketId, alert_id: alertId,
      part_code: part.part_code, quantity: qty, total_cost: totalCost, cover,
      movement_id: movRows[0].id, stock_ledger_id: stockLedgerId,
      serial_event_id: serialEventId, journal_entry_id: journalEntryId,
    }));

    return {
      ok: true,
      row: spRows[0],
      part: { code: part.part_code, name: part.name, stock_before: stockBefore, stock_after: stockAfter },
      // Gaps in the chain are REPORTED, not hidden. A part issued against a spare
      // with no inventory item and no serial master still succeeds — but the
      // caller is told which links were not made, so nobody believes a chain that
      // is only three-quarters there.
      chain: {
        stock_movement: true,
        stock_ledger: stockLedgerId != null,
        genealogy: serialEventId != null,
        finance: journalEntryId != null,
        equipment_history: deviceEventId != null,
        ticket_costed: ticketId != null,
      },
      notes: [ledgerNote, genealogyNote, financeNote].filter(Boolean),
    };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(JSON.stringify({
      ts: new Date().toISOString(), level: 'ERROR', event: 'iot_service_part_failed',
      company_id: companyId, equipment_id: equipmentId, part_id: partId, message: e.message,
    }));
    return { ok: false, code: 'ISSUE_FAILED', error: e.message };
  } finally {
    client.release();
  }
}

/**
 * Reverse a part issue — a wrong part fitted, or a part returned unused.
 *
 * Writes the inverse of the stock side: a 'return' movement, a stock_ledger
 * quantity_in line against the recorded original, and a PART_RETURNED event —
 * and of the money side: a journal entry that mirrors the issue's journal
 * (each line's debit and credit swapped), linked to it by reversal_of_id, the
 * convention accounting.routes.js uses for every reversal. Like the issue's
 * own entry it is created as a DRAFT: IoT never posts into the ledger, finance
 * does (see ACCOUNTING above). The original is identified only by the id the
 * issue recorded, and verified; if it cannot be, nothing at all is reversed.
 * It does NOT delete the original rows, because an audit trail that can be
 * edited is not an audit trail.
 */
export async function reverseIssue({ servicePartId, companyId, userId = null, reason = null }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT * FROM iot_service_parts WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [servicePartId, companyId],
    );
    const orig = rows[0];
    if (!orig) { await client.query('ROLLBACK'); return { ok: false, code: 'NOT_FOUND', error: 'service part record not found' }; }
    if (orig.reversed_at) { await client.query('ROLLBACK'); return { ok: false, code: 'ALREADY_REVERSED', error: 'this issue has already been reversed' }; }

    // ── The original journal, verified before anything is written ─────────────
    // It is the entry this issue recorded (journal_entry_id) — its
    // reference_id is the ticket, so searching for it would be a guess. It must
    // be this company's, live, an IoT service entry, not itself a reversal,
    // balanced with lines totalling the issue's cost, and not reversed already.
    // An issue that posted no journal (no cost, or accounts missing) has none
    // to reverse.
    let journal = null;
    if (orig.journal_entry_id != null) {
      const { rows: [je] } = await client.query(
        `SELECT * FROM journal_entries WHERE id = $1 FOR UPDATE`, [orig.journal_entry_id]);
      const { rows: lines } = je ? await client.query(
        `SELECT * FROM journal_lines WHERE entry_id = $1 ORDER BY id`, [je.id]) : { rows: [] };
      const dr = lines.reduce((t, l) => t + Number(l.debit || 0), 0);
      const cr = lines.reduce((t, l) => t + Number(l.credit || 0), 0);
      const cost = Number(orig.total_cost || 0);
      const reliable = je && String(je.company_id) === String(companyId) && je.deleted_at == null
        && je.reference_type === 'iot_service' && je.reversal_of_id == null && lines.length > 0
        && Math.abs(dr - cr) < 0.005 && Math.abs(dr - cost) < 0.005
        && Math.abs(Number(je.total_debit) - cost) < 0.005 && Math.abs(Number(je.total_credit) - cost) < 0.005;
      if (!reliable) {
        await client.query('ROLLBACK');
        return {
          ok: false, code: 'JOURNAL_ORIGINAL_UNVERIFIED',
          error: `the journal entry this issue recorded (${orig.journal_entry_id}) is missing, deleted, of another company, `
               + "unbalanced or does not match the issue's cost, so it cannot be reversed reliably; nothing was changed",
        };
      }
      const { rows: [prior] } = await client.query(
        `SELECT entry_number FROM journal_entries WHERE reversal_of_id = $1 AND deleted_at IS NULL LIMIT 1`, [je.id]);
      if (prior) {
        await client.query('ROLLBACK');
        return { ok: false, code: 'JOURNAL_ALREADY_REVERSED',
                 error: `the issue's journal entry ${je.entry_number} has already been reversed by ${prior.entry_number}; nothing was changed` };
      }
      journal = { entry: je, lines };
    }

    const { rows: partRows } = await client.query(
      `SELECT id, part_code, name, stock_qty FROM spare_parts WHERE id = $1 FOR UPDATE`, [orig.part_id]);
    const part = partRows[0];
    const stockBefore = Number(part.stock_qty) || 0;
    const qty = Number(orig.quantity);
    const stockAfter = stockBefore + qty;

    // ── The item-level ledger line ───────────────────────────────────────────
    // This reversal used to restore spare_parts and write NO stock_ledger row,
    // although this function's header said it did: the item's ledger stock
    // stayed deducted and the issue went on counting as demand for ever.
    //
    // The original line is identified by the id the issue recorded
    // (iot_service_parts.stock_ledger_id) — never by searching for a likely
    // match. It must still exist, belong to this company and be an outward
    // movement of exactly the issued quantity; anything else is refused rather
    // than reversed on a guess. An issue that never reached the ledger (a spare
    // with no inventory item) has nothing to reverse there.
    //
    // The inverse is posted under the SAME transaction type with quantity_in,
    // which ledgerSemantics reads as an issue reversal — so ledger stock comes
    // back and demand nets to zero. reversed_at under the row lock above stops
    // a repeat; a unique index on (reference_type, reference_id) for these
    // lines (migration 20261027000001) stops a second line even if that guard
    // were ever bypassed.
    let ledgerReversalId = null;
    if (orig.stock_ledger_id != null) {
      const { rows: [sl] } = await client.query(
        `SELECT * FROM stock_ledger WHERE id = $1 FOR UPDATE`, [orig.stock_ledger_id]);
      const reliable = sl && String(sl.company_id) === String(companyId)
        && Number(sl.quantity_out) === qty && !(Number(sl.quantity_in) > 0);
      if (!reliable) {
        await client.query('ROLLBACK');
        return {
          ok: false, code: 'LEDGER_ORIGINAL_UNVERIFIED',
          error: `the stock ledger line this issue recorded (#${orig.stock_ledger_id}) is missing or does not match `
               + 'the issue, so its stock movement cannot be reversed reliably; nothing was changed',
        };
      }
      const { rows: [bal] } = await client.query(
        `SELECT COALESCE(SUM(quantity_in - quantity_out), 0) AS q FROM stock_ledger WHERE item_id = $1`, [sl.item_id]);
      const { rows: [rev] } = await client.query(
        `INSERT INTO stock_ledger
           (item_id, warehouse_id, transaction_type, quantity_in, quantity_out, balance_qty, rate, value,
            reference_type, reference_id, transaction_date, remarks, created_by, company_id)
         VALUES ($1,$2,$3,$4,0,$5,$6,$7,'iot_service_reversal',$8,CURRENT_DATE,$9,NULL,$10)
         RETURNING id`,
        [sl.item_id, sl.warehouse_id, sl.transaction_type, qty, Number(bal.q) + qty, sl.rate, sl.value,
         orig.id, `Reversal of IoT service issue #${orig.id} (ledger #${sl.id})`.slice(0, 500), companyId]);
      ledgerReversalId = rev.id;
    }

    await client.query(
      `INSERT INTO spare_parts_movements
         (part_id, movement_type, quantity, reference_type, reference_id,
          unit_cost, total_cost, stock_before, stock_after, remarks, done_by, company_id)
       VALUES ($1,'return',$2,'iot_service_reversal',$3,$4,$5,$6,$7,$8,$9,$10)`,
      [part.id, qty, orig.id, orig.unit_cost, orig.total_cost, stockBefore, stockAfter,
       `Reversal of IoT service issue #${orig.id}${reason ? ' — ' + reason : ''}`.slice(0, 500),
       userId != null ? String(userId) : null, companyId],
    );
    await client.query(`UPDATE spare_parts SET stock_qty = $2, updated_at = NOW() WHERE id = $1`, [part.id, stockAfter]);

    if (orig.ticket_id) {
      await client.query(
        `UPDATE support_tickets SET parts_cost = GREATEST(0, COALESCE(parts_cost,0) - $2) WHERE id = $1`,
        [orig.ticket_id, orig.total_cost],
      ).catch(() => {});
    }

    await recordEvent(client, {
      companyId, equipmentId: orig.equipment_id, eventType: 'PART_RETURNED',
      source: 'service', ticketId: orig.ticket_id,
      detail: { reverses: orig.id, part_code: part.part_code, quantity: qty, reason },
    });

    const { rows: newRows } = await client.query(
      `INSERT INTO iot_service_parts
         (company_id, equipment_id, ticket_id, alert_id, part_id, quantity, unit_cost, total_cost,
          cover, reason, issued_by, reversal_of_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [companyId, orig.equipment_id, orig.ticket_id, orig.alert_id, orig.part_id,
       qty, orig.unit_cost, orig.total_cost, orig.cover,
       `Reversal: ${reason || 'no reason given'}`, userId, orig.id],
    );
    await client.query(`UPDATE iot_service_parts SET reversed_at = NOW() WHERE id = $1`, [orig.id]);

    // ── The mirror journal ────────────────────────────────────────────────────
    // Each line of the original with debit and credit swapped, same accounts,
    // same project; balanced because the original is. Draft, like the issue's
    // entry. ux_journal_entries_single_reversal (migration 20261028000003)
    // refuses a second reversal of the same entry even past the checks above.
    let journalReversalId = null;
    if (journal) {
      const { entry: je, lines } = journal;
      const entryNumber = await nextAccountingJournalNumber(client);
      const narration = `Reversal of IoT service issue #${orig.id}${reason ? ' — ' + reason : ''}`.slice(0, 500);
      const { rows: [rev] } = await client.query(
        `INSERT INTO journal_entries
           (entry_number, entry_date, description, entry_type, reference_type, reference_id,
            status, reversal_of_id, total_debit, total_credit, company_id, created_by)
         VALUES ($1, CURRENT_DATE, $2, 'auto', 'iot_service_reversal', $3, 'draft', $4, $5, $6, $7, $8)
         RETURNING id`,
        [entryNumber, narration, String(newRows[0].id), je.id, je.total_credit, je.total_debit, companyId, userId]);
      for (const l of lines) {
        await client.query(
          `INSERT INTO journal_lines
             (entry_id, account_id, account_code, account_name, debit, credit, narration, cost_centre, project_id, company_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [rev.id, l.account_id, l.account_code, l.account_name, Number(l.credit || 0), Number(l.debit || 0),
           `Reversal: ${l.narration || ''}`.slice(0, 500), l.cost_centre, l.project_id, companyId]);
      }
      journalReversalId = rev.id;
      await client.query(`UPDATE iot_service_parts SET journal_entry_id = $2 WHERE id = $1`, [newRows[0].id, rev.id]);
    }

    await client.query('COMMIT');
    // The reversing entry is a DRAFT, so the accounting reversal is not done
    // until finance posts it (after the original — accounting.routes.js
    // refuses the other order). journal_reversed says only that.
    return { ok: true, row: { ...newRows[0], journal_entry_id: journalReversalId }, stock_after: stockAfter,
             stock_ledger_reversal_id: ledgerReversalId,
             journal_reversed: false,
             journal_reversal_id: journalReversalId,
             ...(journal
               ? { journal_reversal: { id: journalReversalId, status: 'draft', posting_required: true,
                                       original_journal_id: journal.entry.id, original_status: journal.entry.status } }
               : { journal_note: 'the issue posted no journal entry, so there was none to reverse' }) };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    return { ok: false, code: 'REVERSAL_FAILED', error: e.message };
  } finally {
    client.release();
  }
}

/**
 * Equipment 360 — the whole chain for one installed unit, top to bottom:
 *
 *   installed unit → factory serial → production order (sales order / project)
 *     → components fitted (who, where, when) or, where nobody recorded a fitting,
 *       material issued to this unit / shared with its order
 *     → each component's lot → supplier lot → GRN → PO → supplier
 *       → supplier warranty on that lot
 *     → tests run on this serial (who ran / approved, readings, calibration)
 *     → product warranty (registration, equipment, serial)
 *     → spares replaced in service, with cost
 *
 * The factory serial is found by customer_equipment.serial_id (the real link);
 * an exact serial-number text match in the same company is only a fallback.
 * Every gap is returned as a sentence, never as an empty list to be guessed at.
 */
const COMPONENT_LOT_COLS = `
  b.batch_number, b.supplier_batch_no, b.received_date AS lot_received_date,
  b.supplier_warranty_months, b.supplier_warranty_end,
  (b.supplier_warranty_end IS NOT NULL AND b.supplier_warranty_end >= CURRENT_DATE) AS under_supplier_warranty,
  g.grn_number, g.received_date AS grn_date, g.quality_status AS iqc_status,
  po.id AS po_id, po.po_number, po.order_date AS po_date,
  v.vendor_name AS supplier_name`;
const COMPONENT_LOT_JOINS = `
  LEFT JOIN goods_receipt_notes g ON g.id = b.grn_id
  LEFT JOIN purchase_orders po    ON po.id = g.po_id
  LEFT JOIN vendors v             ON v.id = COALESCE(b.supplier_id, po.supplier_id)`;

const issueSelect = (where) => `
  SELECT mil.id AS issue_log_id, mil.item_id, COALESCE(ii.item_name, mil.item_name) AS item_name,
         ii.item_code, ii.manufacturer, ii.manufacturer_part_no,
         mil.batch_id, cs.serial_number AS component_serial,
         mil.qty_issued AS quantity, mil.unit, mil.issued_at, mil.issued_by_name,
         wc.name AS work_centre_name, op.operation AS operation_name,
         ${COMPONENT_LOT_COLS}
    FROM material_issue_logs mil
    LEFT JOIN inventory_items ii ON ii.id = mil.item_id
    LEFT JOIN inventory_batches b ON b.id = mil.batch_id
    LEFT JOIN serial_numbers cs ON cs.id = mil.component_serial_id
    LEFT JOIN work_centres wc ON wc.id = mil.work_centre_id
    LEFT JOIN production_operations op ON op.id = mil.operation_id
    ${COMPONENT_LOT_JOINS}
   WHERE ${where} AND mil.qty_issued > 0
   ORDER BY mil.issued_at, mil.id`;

const monthsBetween = (a, b) => {
  if (!a || !b) return null;
  const s = new Date(a), e = new Date(b);
  return (e.getFullYear() - s.getFullYear()) * 12 + (e.getMonth() - s.getMonth());
};
const safe = (p) => p.catch((e) => { console.error('[equipment360]', e.message); return { rows: [] }; });

export async function equipmentGenealogy(db, { equipmentId, companyId }) {
  const { rows: eq } = await db.query(
    `SELECT id, equipment_name, serial_number, serial_id, model_number, installation_date,
            warranty_status, warranty_expiry, company_id, project_id
       FROM customer_equipment WHERE id = $1 AND company_id = $2`,
    [equipmentId, companyId],
  );
  if (!eq.length) return null;
  const equipment = eq[0];

  // ── factory serial: the real link first, text match only as a fallback ──
  const serialSelect = `
    SELECT sn.id, sn.serial_number, sn.status, sn.manufactured_date, sn.warranty_expiry,
           sn.production_order_id, sn.batch_id, sn.shipped_at,
           i.item_name, i.item_code, b.batch_number
      FROM serial_numbers sn
      LEFT JOIN inventory_items i ON i.id = sn.item_id
      LEFT JOIN inventory_batches b ON b.id = sn.batch_id
     WHERE sn.company_id = $2 AND sn.deleted_at IS NULL`;
  let linkMethod = 'none';
  let serial = [];
  if (equipment.serial_id) {
    ({ rows: serial } = await safe(db.query(`${serialSelect} AND sn.id = $1`, [equipment.serial_id, companyId])));
    if (serial.length) linkMethod = 'linked';
  }
  if (!serial.length && equipment.serial_number) {
    ({ rows: serial } = await safe(db.query(`${serialSelect} AND sn.serial_number = $1 LIMIT 1`,
      [equipment.serial_number, companyId])));
    if (serial.length) linkMethod = 'serial_text_match';
  }
  const sn = serial[0] || null;

  const { rows: events } = sn
    ? await db.query(
        `SELECT se.id, se.event_type, se.event_date, se.description,
                se.reference_type, se.reference_id, u.name AS performed_by_name
           FROM serial_events se
           LEFT JOIN users u ON u.id = se.performed_by
          WHERE se.serial_id = $1 ORDER BY se.event_date DESC, se.id DESC LIMIT 200`,
        [sn.id])
    : { rows: [] };

  // ── production order, and who did each stage ──
  let productionOrder = null;
  let operations = [];
  if (sn?.production_order_id) {
    const { rows: [po] } = await safe(db.query(
      `SELECT po.id, po.production_order_no, po.status, po.quantity_planned, po.quantity_completed,
              po.planned_start_date, po.planned_end_date, po.actual_start_at, po.actual_end_at,
              po.released_by_name, po.bom_version,
              so.id AS sales_order_id, so.order_number AS sales_order_number, so.order_date AS sales_order_date,
              so.customer_name AS sales_customer,
              pr.id AS project_id, pr.project_code, pr.project_name
         FROM production_orders po
         LEFT JOIN sales_orders so ON so.id = po.sales_order_id
         LEFT JOIN projects pr ON pr.id = po.project_id
        WHERE po.id = $1`, [sn.production_order_id]));
    productionOrder = po || null;
    ({ rows: operations } = await safe(db.query(
      `SELECT op.id, op.step_no, op.operation, COALESCE(op.work_centre_name, wc.name) AS work_centre_name,
              op.status, op.started_at, op.completed_at, op.assigned_to_name, op.is_inspection,
              op.quality_status, (op.serial_id IS NOT NULL) AS this_unit_only
         FROM production_operations op
         LEFT JOIN work_centres wc ON wc.id = op.work_centre_id
        WHERE op.production_order_id = $1 AND (op.serial_id IS NULL OR op.serial_id = $2)
        ORDER BY op.step_no NULLS LAST, op.id`, [sn.production_order_id, sn.id])));
  }

  // ── components: fitted (assembly record) → issued to unit → shared with order ──
  let installs = [];
  let attributedIssues = [];
  let sharedIssues = [];
  let unitsOnOrder = 1;
  if (sn) {
    ({ rows: installs } = await safe(db.query(
      `SELECT ci.id, ci.item_id, ii.item_name, ii.item_code, ii.manufacturer, ii.manufacturer_part_no,
              ci.quantity, ci.unit, ci.installed_at, ci.started_at, ci.completed_at,
              ci.installed_by_name, ci.station_code, ci.work_instruction_ref, ci.deviation_reference,
              ci.status, ci.removed_at, ci.removal_reason,
              cs.serial_number AS component_serial,
              wc.name AS work_centre_name, op.operation AS operation_name,
              ${COMPONENT_LOT_COLS}
         FROM component_installations ci
         LEFT JOIN inventory_items ii ON ii.id = ci.item_id
         LEFT JOIN inventory_batches b ON b.id = ci.batch_id
         LEFT JOIN serial_numbers cs ON cs.id = ci.component_serial_id
         LEFT JOIN work_centres wc ON wc.id = ci.work_centre_id
         LEFT JOIN production_operations op ON op.id = ci.operation_id
         ${COMPONENT_LOT_JOINS}
        WHERE ci.serial_id = $1
        ORDER BY ci.installed_at, ci.id`, [sn.id])));
    ({ rows: attributedIssues } = await safe(db.query(issueSelect('mil.serial_id = $1'), [sn.id])));
    if (sn.production_order_id) {
      ({ rows: sharedIssues } = await safe(db.query(
        issueSelect('mil.production_order_id = $1 AND mil.serial_id IS NULL'), [sn.production_order_id])));
      const { rows: [c] } = await safe(db.query(
        `SELECT COUNT(*)::int AS n FROM serial_numbers WHERE production_order_id = $1 AND deleted_at IS NULL`,
        [sn.production_order_id]));
      unitsOnOrder = c?.n || 1;
    }
  }
  const fitted = installs.filter((r) => !r.removed_at);
  const removed = installs.filter((r) => r.removed_at);
  const componentsNote = !sn
    ? null
    : fitted.length
      ? (sharedIssues.length
        ? `${fitted.length} component(s) recorded as fitted. ${sharedIssues.length} further line(s) were issued to the order without naming a unit.`
        : null)
      : attributedIssues.length || sharedIssues.length
        ? `No assembly (fitting) record exists for this unit, so WHO fitted each component is not known. `
          + `${attributedIssues.length} line(s) were issued to this unit; ${sharedIssues.length} line(s) were issued to `
          + `order ${productionOrder?.production_order_no || sn.production_order_id} and shared across ${unitsOnOrder} unit(s) — they may or may not be in this one.`
        : 'No components are recorded against this unit or its production order.';

  // Who built it: fitters, issuers and stage operators, deduplicated.
  const people = new Map();
  const addPerson = (name, role) => {
    if (!name) return;
    const p = people.get(name) || { name, roles: new Set() };
    p.roles.add(role); people.set(name, p);
  };
  fitted.forEach((r) => addPerson(r.installed_by_name, 'Assembled'));
  operations.forEach((o) => addPerson(o.assigned_to_name, o.is_inspection ? 'Inspected' : `Stage: ${o.operation}`));

  // ── tests on this serial ──
  const { rows: tests } = sn
    ? await safe(db.query(
        `SELECT tr.id, tr.run_number, tr.test_stage, tr.test_type, tr.test_spec_revision, tr.station_name,
                tr.overall_result, tr.started_at, tr.completed_at, tr.executed_by_name,
                tr.approved_by_name, tr.approved_at, tr.customer_witness, tr.customer_accepted,
                (SELECT COUNT(*)::int FROM test_run_measurements m WHERE m.test_run_id = tr.id) AS measurement_count,
                (SELECT COUNT(*)::int FROM test_run_measurements m
                  WHERE m.test_run_id = tr.id AND LOWER(COALESCE(m.result,'')) = 'fail') AS failed_measurements,
                (SELECT COUNT(*)::int FROM test_run_measurements m
                  WHERE m.test_run_id = tr.id AND m.instrument_id IS NOT NULL) AS instrumented_count
           FROM test_runs tr
          WHERE tr.serial_id = $1 AND tr.deleted_at IS NULL
          ORDER BY tr.started_at NULLS LAST, tr.id`, [sn.id]))
    : { rows: [] };
  tests.forEach((t) => {
    addPerson(t.executed_by_name, 'Tested');
    addPerson(t.approved_by_name, 'Approved test');
  });
  const builtBy = [...people.values()].map((p) => ({ name: p.name, roles: [...p.roles] }));

  // ── product warranty: registration first, then equipment, then serial ──
  const serialTexts = [equipment.serial_number, sn?.serial_number].filter(Boolean);
  const { rows: registrations } = await safe(db.query(
    `SELECT id, warranty_number, warranty_type, warranty_start, warranty_end, warranty_months,
            manufacturer_warranty_months, extended_warranty_months, commissioning_date,
            coverage_parts, coverage_labour, coverage_travel, coverage_description, exclusions, status
       FROM warranty_registrations
      WHERE company_id = $1 AND (equipment_id = $2 OR serial_number = ANY($3::text[]))
      ORDER BY warranty_end DESC NULLS LAST, id DESC`,
    [companyId, equipment.id, serialTexts]));
  const reg = registrations[0] || null;
  const start = reg?.warranty_start || reg?.commissioning_date || equipment.installation_date || sn?.shipped_at || null;
  const end = reg?.warranty_end || equipment.warranty_expiry || sn?.warranty_expiry || null;
  const months = reg?.warranty_months
    ?? ((reg?.manufacturer_warranty_months || 0) + (reg?.extended_warranty_months || 0) || null)
    ?? monthsBetween(start, end);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const warranty = {
    source: reg ? 'registration' : equipment.warranty_expiry ? 'equipment' : sn?.warranty_expiry ? 'serial' : null,
    start, end,
    months: months ?? monthsBetween(start, end),
    status: end ? (new Date(end) >= today ? 'active' : 'expired') : 'not recorded',
    days_left: end ? Math.round((new Date(end) - today) / 86400000) : null,
    stored_status: equipment.warranty_status || null,
    registrations,
    note: end
      ? null
      : 'No warranty end date is recorded for this unit — register a warranty (Service › Warranty) or set the expiry on the equipment.',
  };

  // ── service parts ──
  const { rows: parts } = await db.query(
    `SELECT sp.*, p.part_code, p.name AS part_name, p.unit,
            t.ticket_number, t.status AS ticket_status,
            je.entry_number, je.status AS journal_status,
            u.name AS issued_by_name
       FROM iot_service_parts sp
       JOIN spare_parts p ON p.id = sp.part_id
       LEFT JOIN support_tickets t ON t.id = sp.ticket_id
       LEFT JOIN journal_entries je ON je.id = sp.journal_entry_id
       LEFT JOIN users u ON u.id = sp.issued_by
      WHERE sp.equipment_id = $1 AND sp.company_id = $2
      ORDER BY sp.issued_at DESC LIMIT 200`,
    [equipmentId, companyId],
  );
  const spend = parts
    .filter((p) => !p.reversal_of_id && !p.reversed_at)
    .reduce((s, p) => s + Number(p.total_cost || 0), 0);

  const allComponentRows = [...fitted, ...attributedIssues, ...sharedIssues];
  return {
    equipment,
    serial: sn,
    serial_link: {
      method: linkMethod,
      note: linkMethod === 'serial_text_match'
        ? 'Matched by serial-number text only. Confirm the link so it cannot drift.'
        : null,
    },
    // Stated plainly rather than left as an empty array the reader has to interpret
    serial_note: sn
      ? null
      : equipment.serial_number
        ? `Serial '${equipment.serial_number}' is not registered in serial_numbers, so production genealogy (batch, production order, as-built components) is NOT AVAILABLE for this unit. Link it to its factory serial to see the full chain.`
        : 'No serial number is recorded against this equipment, so genealogy cannot be linked. Link it to its factory serial to see the full chain.',
    production_order: productionOrder,
    operations,
    production_events: events,
    components: {
      source: fitted.length ? 'installation' : (attributedIssues.length || sharedIssues.length) ? 'issue' : 'none',
      note: componentsNote,
      installed: fitted,
      removed,
      issued_to_unit: attributedIssues,
      shared_with_order: sharedIssues,
      units_on_order: unitsOnOrder,
      gaps: {
        without_lot: allComponentRows.filter((r) => !r.batch_number).length,
        without_supplier_lot: allComponentRows.filter((r) => r.batch_number && !r.supplier_batch_no).length,
        without_po: allComponentRows.filter((r) => !r.po_number).length,
        without_supplier_warranty: allComponentRows.filter((r) => r.supplier_warranty_end == null).length,
      },
      under_supplier_warranty: allComponentRows.filter((r) => r.under_supplier_warranty).length,
    },
    built_by: builtBy,
    tests,
    tests_note: sn && !tests.length ? 'No test run is linked to this serial.' : null,
    warranty,
    service_parts: parts,
    totals: {
      parts_issued: parts.filter((p) => !p.reversal_of_id).length,
      reversals: parts.filter((p) => p.reversal_of_id).length,
      lifetime_parts_cost: Number(spend.toFixed(2)),
    },
  };
}

/** Factory serials this unit could be linked to (same company, not linked elsewhere). */
export async function serialLinkCandidates(db, { equipmentId, companyId, q }) {
  const params = [companyId, equipmentId];
  let where = '';
  if (q) { params.push(`%${q}%`); where = `AND (sn.serial_number ILIKE $3 OR i.item_name ILIKE $3 OR po.production_order_no ILIKE $3)`; }
  const { rows } = await db.query(
    `SELECT sn.id, sn.serial_number, sn.status, sn.manufactured_date, sn.warranty_expiry,
            i.item_name, po.production_order_no
       FROM serial_numbers sn
       LEFT JOIN inventory_items i ON i.id = sn.item_id
       LEFT JOIN production_orders po ON po.id = sn.production_order_id
      WHERE sn.company_id = $1 AND sn.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM customer_equipment ce WHERE ce.serial_id = sn.id AND ce.id <> $2)
        ${where}
      ORDER BY sn.created_at DESC NULLS LAST, sn.id DESC LIMIT 100`, params);
  return rows;
}

/** Link (or unlink, serialId = null) an installed unit to its factory serial. */
export async function linkEquipmentSerial(db, { equipmentId, companyId, serialId }) {
  if (serialId == null) {
    const { rows } = await db.query(
      `UPDATE customer_equipment SET serial_id = NULL, updated_at = NOW()
        WHERE id = $1 AND company_id = $2 RETURNING id, serial_id, serial_number`, [equipmentId, companyId]);
    return rows[0] ? { ok: true, row: rows[0] } : { ok: false, code: 'NOT_FOUND' };
  }
  const { rows: [sn] } = await db.query(
    `SELECT id, serial_number FROM serial_numbers WHERE id = $1 AND company_id = $2 AND deleted_at IS NULL`,
    [serialId, companyId]);
  if (!sn) return { ok: false, code: 'SERIAL_NOT_FOUND' };
  const { rows: [taken] } = await db.query(
    `SELECT id, equipment_name FROM customer_equipment WHERE serial_id = $1 AND id <> $2`, [serialId, equipmentId]);
  if (taken) return { ok: false, code: 'SERIAL_TAKEN', detail: `Serial ${sn.serial_number} is already linked to ${taken.equipment_name}.` };
  // The equipment's serial_number text is set to the factory serial when it was
  // blank; an existing different value is kept (it may be a customer tag).
  const { rows } = await db.query(
    `UPDATE customer_equipment
        SET serial_id = $3, serial_number = COALESCE(NULLIF(serial_number, ''), $4), updated_at = NOW()
      WHERE id = $1 AND company_id = $2 RETURNING id, serial_id, serial_number`,
    [equipmentId, companyId, sn.id, sn.serial_number]);
  return rows[0] ? { ok: true, row: rows[0], serial: sn } : { ok: false, code: 'NOT_FOUND' };
}
