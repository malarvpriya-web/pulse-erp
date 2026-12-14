/**
 * What a service ticket is about: the installed machine and, through it, the
 * project, AMC contract and customer (2 Dec 26, end-to-end order trace).
 *
 * Tickets carried a free-text serial number and nothing else (live: 0 of 16
 * linked to a machine, project or AMC), so service history could not be
 * followed back to the order. resolveTicketLinks() fills the gaps from the
 * machine register: an explicit equipment_id, else the ONE machine in the
 * company with that serial. Anything the caller names explicitly wins; every
 * id is held to the ticket's company — a foreign or unknown AMC / machine is
 * dropped, never stored (amc_contract_id used to be a typed-in number).
 */
const intOrNull = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
};

export async function resolveTicketLinks(db, companyId, input = {}) {
  const co = companyId ?? null;
  const serial = input.serial_number ? String(input.serial_number).trim() : null;
  let equipmentId = intOrNull(input.equipment_id);
  let projectId   = intOrNull(input.project_id);
  let amcId       = intOrNull(input.amc_contract_id);
  let customerId  = intOrNull(input.customer_id);
  let serialOut   = serial || null;

  let eq = null;
  if (equipmentId) {
    ({ rows: [eq] } = await db.query(
      `SELECT id, serial_number, project_id, amc_contract_id, crm_account_id
         FROM customer_equipment WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`,
      [equipmentId, co]));
  } else if (serial) {
    const { rows } = await db.query(
      `SELECT id, serial_number, project_id, amc_contract_id, crm_account_id
         FROM customer_equipment WHERE serial_number = $1 AND ($2::int IS NULL OR company_id = $2)
        LIMIT 2`, [serial, co]);
    if (rows.length === 1) eq = rows[0];
  }
  equipmentId = eq?.id ?? null;
  if (eq) {
    serialOut  = serialOut || eq.serial_number || null;
    projectId  = projectId  ?? eq.project_id ?? null;
    amcId      = amcId      ?? eq.amc_contract_id ?? null;
    customerId = customerId ?? eq.crm_account_id ?? null;
  }

  if (amcId) {
    const { rows: [a] } = await db.query(
      `SELECT id FROM amc_contracts WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`, [amcId, co]);
    amcId = a?.id ?? null;
  }
  if (projectId) {
    const { rows: [p] } = await db.query(
      `SELECT id FROM projects WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`, [projectId, co]);
    projectId = p?.id ?? null;
  }
  if (customerId) {
    const { rows: [c] } = await db.query(
      `SELECT id FROM accounts WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`, [customerId, co]);
    customerId = c?.id ?? null;
  }

  return {
    equipment_id: equipmentId,
    serial_number: serialOut,
    project_id: projectId,
    amc_contract_id: amcId,
    customer_id: customerId,
  };
}
