/**
 * costCentres.service.js — every income and expense line carries a department
 * (Finance review, 2 Dec 26; owner: "department required on bills, invoices
 * and journals — keep it easy").
 *
 * Why: Budget vs Actual, the Forecast, Cost Centre P&L and the department
 * filters on the dashboard and reports all read journal_lines.cost_center_id.
 * Not one of the 226 ledger lines had it, so every department showed ₹0 spent.
 *
 * How it stays easy:
 *   - People pick a DEPARTMENT (the list they already know). Each department has
 *     its own cost centre, created on first use (departmentCostCentre()).
 *   - Documents carry it: bills, invoices and journal entries have
 *     cost_center_id; a fixed asset has its department.
 *   - journalRepo.postEntry() calls stampEntryCostCentre() for every posting in
 *     the system, so a Revenue / Expense line with no cost centre gets the
 *     document's — or "General" when the document has none (payroll, forex,
 *     bank charges). Balance-sheet lines are never tagged.
 *   - A MANUAL journal must name its department (POST /journal-entries); that
 *     is the one place a person types the lines, so the rule is enforced there.
 */

const GENERAL = 'General';
const codeFor = (name) => `DEPT-${String(name).toUpperCase().replace(/[^A-Z0-9]+/g, '').slice(0, 20) || 'X'}`;

/** The active cost centre of a department in this company; created when it has none. */
export async function departmentCostCentre(client, companyId, departmentName) {
  const name = String(departmentName || '').trim();
  if (!name || companyId == null) return null;
  const { rows: [hit] } = await client.query(
    `SELECT id FROM cost_centers
      WHERE company_id = $1 AND is_active = true AND LOWER(TRIM(department)) = LOWER($2)
      ORDER BY (code LIKE 'DEPT-%') DESC, id LIMIT 1`, [companyId, name]);
  if (hit) return hit.id;
  const { rows: [dept] } = await client.query(
    `SELECT id FROM master_departments WHERE LOWER(TRIM(name)) = LOWER($1) LIMIT 1`, [name]);
  const base = codeFor(name);
  const { rows: [made] } = await client.query(
    `INSERT INTO cost_centers (company_id, code, name, department, department_id, category, description, is_active)
     SELECT $1::int, $2::text || CASE WHEN n = 0 THEN '' ELSE '-' || n END, $3::text, $3::text, $4::int, 'Departments',
            'Created automatically — every department has its own cost centre', true
       FROM (SELECT COUNT(*)::int AS n FROM cost_centers WHERE company_id = $1::int AND code LIKE $2::text || '%') c
     ON CONFLICT (company_id, code) DO NOTHING
     RETURNING id`, [companyId, base, name, dept?.id ?? null]);
  if (made) return made.id;
  const { rows: [again] } = await client.query(
    `SELECT id FROM cost_centers WHERE company_id = $1 AND LOWER(TRIM(department)) = LOWER($2) ORDER BY id LIMIT 1`, [companyId, name]);
  return again?.id ?? null;
}

/**
 * The cost centre a document names: an explicit cost_center_id (must be this
 * company's and active) or a department name. Returns null when neither is given.
 */
export async function resolveCostCentre(client, companyId, { cost_center_id, department } = {}) {
  if (cost_center_id != null && cost_center_id !== '') {
    if (!/^\d+$/.test(String(cost_center_id))) throw Object.assign(new Error('Choose a valid department / cost centre'), { status: 422 });
    const { rows: [cc] } = await client.query(
      `SELECT id FROM cost_centers WHERE id = $1 AND is_active = true AND ($2::int IS NULL OR company_id = $2)`,
      [Number(cost_center_id), companyId ?? null]);
    if (!cc) throw Object.assign(new Error('That department / cost centre is not active in this company'), { status: 422 });
    return cc.id;
  }
  if (department) return departmentCostCentre(client, companyId, department);
  return null;
}

/** Cost centre of the document an entry was posted from, if it has one. */
async function costCentreOfReference(client, entry) {
  const ref = entry.reference_id == null ? null : String(entry.reference_id);
  if (!ref || !/^\d+$/.test(ref)) return null;
  const one = async (sql) => (await client.query(sql, [Number(ref)])).rows[0] || null;
  switch (String(entry.reference_type || '').toLowerCase()) {
    case 'invoice': return (await one(`SELECT cost_center_id AS id FROM invoices WHERE id = $1`))?.id ?? null;
    case 'bill':    return (await one(`SELECT cost_center_id AS id FROM bills WHERE id = $1`))?.id ?? null;
    case 'credit_note':
      return (await one(`SELECT i.cost_center_id AS id FROM credit_notes cn JOIN invoices i ON i.id = cn.original_invoice_id WHERE cn.id = $1`))?.id ?? null;
    case 'debit_note':
      return (await one(`SELECT b.cost_center_id AS id FROM debit_notes dn JOIN bills b ON b.id = dn.original_bill_id WHERE dn.id = $1`))?.id ?? null;
    // Travel and expense claims (3 Dec 26): the claim's department, else the
    // claiming employee's — so travel cost lands on the department that travelled.
    case 'expense_claim': {
      const c = await one(`SELECT NULLIF(TRIM(c.department), '') AS dept, NULLIF(TRIM(e.department), '') AS emp_dept
                             FROM expense_claims c LEFT JOIN employees e ON e.id = c.employee_id WHERE c.id = $1`);
      const d = c?.dept || c?.emp_dept;
      return d ? departmentCostCentre(client, entry.company_id, d) : null;
    }
    case 'depreciation': case 'fixed_asset': case 'asset_disposal': {
      const a = await one(`SELECT cost_center_id, department FROM fixed_assets WHERE id = $1`);
      if (!a) return null;
      return a.cost_center_id ?? (a.department ? departmentCostCentre(client, entry.company_id, a.department) : null);
    }
    default: return null;
  }
}

/** True when the entry has a Revenue / Expense line with no cost centre. */
export async function hasUntaggedPnlLines(client, entryId) {
  const { rows: [r] } = await client.query(
    `SELECT EXISTS (SELECT 1 FROM journal_lines jl JOIN chart_of_accounts c ON c.id = jl.account_id
                     WHERE jl.entry_id = $1 AND jl.cost_center_id IS NULL
                       AND LOWER(c.account_type) IN ('revenue', 'expense')) AS untagged`, [entryId]);
  return !!r?.untagged;
}

/**
 * Give every untagged Revenue / Expense line of the entry a cost centre:
 * the entry's own, else its document's, else the company's "General".
 * Called inside the posting transaction by journalRepo.postEntry().
 */
export async function stampEntryCostCentre(client, entryId) {
  if (!(await hasUntaggedPnlLines(client, entryId))) return null;
  const { rows: [entry] } = await client.query(
    `SELECT id, company_id, reference_type, reference_id, cost_center_id FROM journal_entries WHERE id = $1`, [entryId]);
  if (!entry || entry.company_id == null) return null;
  const cc = entry.cost_center_id
    ?? await costCentreOfReference(client, entry)
    ?? await departmentCostCentre(client, entry.company_id, GENERAL);
  if (!cc) return null;
  await client.query(
    `UPDATE journal_lines jl SET cost_center_id = $2
       FROM chart_of_accounts c
      WHERE jl.entry_id = $1 AND jl.cost_center_id IS NULL AND c.id = jl.account_id
        AND LOWER(c.account_type) IN ('revenue', 'expense')`, [entryId, cc]);
  return cc;
}

const DOC_TABLES = new Set(['bills', 'invoices']);
/**
 * Store the department a bill / invoice belongs to (data.cost_center_id or
 * data.department). Leaves it unchanged when the request names neither, so an
 * automated caller (GRN → bill, sales order → invoice) keeps working; its
 * posting falls back to "General".
 */
export async function setDocumentCostCentre(client, table, id, companyId, data = {}) {
  if (!DOC_TABLES.has(table) || id == null) return null;
  if (data.cost_center_id === undefined && data.department === undefined) return null;
  const cc = await resolveCostCentre(client, companyId, { cost_center_id: data.cost_center_id, department: data.department });
  await client.query(`UPDATE ${table} SET cost_center_id = $2 WHERE id = $1`, [id, cc]);
  return cc;
}

/**
 * A bill raised against a purchase order belongs to the department that asked
 * for it (3 Dec 26): the PO's cost centre, else its purchase request's
 * department, else the requester's. Fills bills.cost_center_id only when the
 * bill has none, so a department picked on the bill wins.
 */
export async function billDepartmentFromPo(client, billId, companyId) {
  const { rows: [r] } = await client.query(
    `SELECT b.cost_center_id AS bill_cc, po.cost_center_id AS po_cc,
            COALESCE(NULLIF(TRIM(pr.department), ''), NULLIF(TRIM(re.department), '')) AS dept
       FROM bills b JOIN purchase_orders po ON po.id = b.po_id
       LEFT JOIN purchase_requests pr ON pr.id = po.pr_id
       LEFT JOIN employees re ON re.id = pr.requested_by_employee_id
      WHERE b.id = $1`, [billId]);
  if (!r || r.bill_cc) return null;
  const cc = r.po_cc ?? (r.dept ? await departmentCostCentre(client, companyId, r.dept) : null);
  if (cc) await client.query('UPDATE bills SET cost_center_id = $2 WHERE id = $1 AND cost_center_id IS NULL', [billId, cc]);
  return cc;
}

export default { billDepartmentFromPo, departmentCostCentre, resolveCostCentre, stampEntryCostCentre, hasUntaggedPnlLines, setDocumentCostCentre };
