import pool from '../../shared/db.js';
import { assertValidManager } from '../../../shared/employeeHierarchy.js';

/*
 * Org Chart data (reviewed 2026-11-26).
 *
 * ONE source of truth for the hierarchy: employees.reporting_manager_id. It also
 * drives leave/attendance/timesheet approvals, so the chart can never show a
 * line the approvals do not use. org_relationships.manager_id is a dead twin:
 * it used to be read as a COALESCE fallback, so clearing a manager on the
 * employee record left the chart (and the cycle check) following the old one.
 * Nothing reads or writes it any more.
 *
 * org_relationships now holds only chart presentation per employee:
 * display_order (sibling order) and is_active (show in chart). A missing row
 * means "defaults" — every live employee is on the chart.
 *
 * "Head" is the REAL department head (department_heads, ended_at IS NULL — the
 * one HR › Department Heads assigns and probation, gate passes and manager
 * access use). org_relationships.role was a second, unconnected "head" flag
 * typed by hand in Org Setup; it is no longer read or written.
 */

const LIVE = `LOWER(e.status) IN ('active', 'probation', 'notice')`;

// Departments each employee currently heads, as a text[] keyed by employee.
const HEADS_CTE = `
  heads AS (
    SELECT dh.head_employee_id AS emp_id,
           array_agg(DISTINCT d.name ORDER BY d.name) AS heads_departments
      FROM department_heads dh
      JOIN master_departments d ON d.id = dh.department_id
     WHERE dh.ended_at IS NULL
       AND ($1::int IS NULL OR dh.company_id = $1)
     GROUP BY dh.head_employee_id
  )`;

const orgChartRepository = {
  /**
   * Set (or clear, managerId = null) one employee's reporting manager.
   * Scoped to the caller's company and validated by the shared hierarchy
   * validator (self, cycle, other-company, left-the-company), the same one
   * Add/Edit Employee uses. Throws an error carrying statusCode on bad input.
   */
  async setReportingManager(db, { employeeId, managerId, companyId }) {
    const empId = Number(employeeId);
    if (!Number.isInteger(empId) || empId <= 0) {
      const e = new Error('employee_id is required'); e.statusCode = 400; throw e;
    }
    const { rows } = await db.query(
      `SELECT id FROM employees
        WHERE id = $1 AND deleted_at IS NULL
          AND ($2::int IS NULL OR company_id = $2)`,
      [empId, companyId],
    );
    if (!rows.length) { const e = new Error('Employee not found'); e.statusCode = 404; throw e; }

    const mgr = managerId === '' || managerId == null || String(managerId) === 'null' ? null : managerId;
    await assertValidManager(db, { employeeId: empId, managerId: mgr, companyId });
    if (mgr != null) {
      // The shared validator refuses deleted / other-company managers; the
      // chart also refuses someone who has left (Resigned, Terminated…).
      const { rows: [m] } = await db.query(`SELECT status FROM employees e WHERE id = $1 AND ${LIVE}`, [mgr]);
      if (!m) { const e = new Error('That person is no longer a current employee and cannot be a reporting manager.'); e.statusCode = 400; throw e; }
    }

    await db.query(
      `UPDATE employees
          SET reporting_manager_id = $1,
              -- keep the denormalised name in step with the FK
              reporting_manager = (
                SELECT COALESCE(NULLIF(TRIM(m.name), ''),
                                NULLIF(TRIM(COALESCE(m.first_name,'') || ' ' || COALESCE(m.last_name,'')), ''))
                  FROM employees m WHERE m.id = $1
              ),
              updated_at = NOW()
        WHERE id = $2 AND ($3::int IS NULL OR company_id = $3)`,
      [mgr, empId, companyId],
    );
    return { employee_id: empId, manager_id: mgr == null ? null : Number(mgr) };
  },

  // Flat list of live employees with their manager (reporting_manager_id only).
  async getHierarchy(company_id) {
    const result = await pool.query(`
      WITH ${HEADS_CTE}
      SELECT
        e.id,
        e.office_id                                          AS employee_code,
        TRIM(e.first_name || ' ' || COALESCE(e.last_name, '')) AS name,
        COALESCE(e.company_email, e.personal_email)          AS email,
        e.designation,
        e.department,
        e.sub_department,
        e.photo_url                                          AS photo,
        e.status,
        e.reporting_manager_id                               AS manager_id,
        TRIM(m.first_name || ' ' || COALESCE(m.last_name, '')) AS manager_name,
        COALESCE(h.heads_departments, '{}')                  AS heads_departments,
        COALESCE(o.display_order, 0)                         AS display_order,
        COALESCE(o.is_active, TRUE)                          AS show_in_chart
      FROM employees e
      LEFT JOIN employees m ON m.id = e.reporting_manager_id AND m.deleted_at IS NULL
      LEFT JOIN org_relationships o ON o.employee_id = e.id
      LEFT JOIN heads h ON h.emp_id = e.id
      WHERE e.deleted_at IS NULL
        AND ${LIVE}
        AND ($1::int IS NULL OR e.company_id = $1)
      ORDER BY COALESCE(e.department, ''), COALESCE(o.display_order, 0), e.first_name
    `, [company_id]);
    return result.rows;
  },

  async getByDepartment(department, company_id) {
    const all = await this.getHierarchy(company_id);
    return all.filter(r => (r.department || '') === department);
  },

  async getDirectReports(manager_id, company_id) {
    const all = await this.getHierarchy(company_id);
    return all.filter(r => String(r.manager_id) === String(manager_id));
  },

  // Nested tree of the employees shown on the chart. A hidden employee's
  // reports move up to the nearest visible manager instead of vanishing.
  async buildAutoTree(company_id) {
    const rows = (await this.getHierarchy(company_id));
    const byId = new Map(rows.map(r => [String(r.id), r]));
    const visible = rows.filter(r => r.show_in_chart);
    const nodeMap = new Map(visible.map(r => [String(r.id), { ...r, children: [] }]));

    const visibleParent = (r) => {
      const seen = new Set([String(r.id)]);
      let cur = r.manager_id != null ? byId.get(String(r.manager_id)) : null;
      while (cur && !seen.has(String(cur.id))) {
        if (nodeMap.has(String(cur.id))) return nodeMap.get(String(cur.id));
        seen.add(String(cur.id));
        cur = cur.manager_id != null ? byId.get(String(cur.manager_id)) : null;
      }
      return null;
    };

    const tree = [];
    for (const r of visible) {
      const parent = visibleParent(r);
      if (parent) parent.children.push(nodeMap.get(String(r.id)));
      else tree.push(nodeMap.get(String(r.id)));
    }

    // Department heads first, then display order, then name.
    const sortSiblings = (nodes) => {
      nodes.sort((a, b) =>
        ((b.heads_departments.length > 0) - (a.heads_departments.length > 0)) ||
        (a.display_order - b.display_order) ||
        String(a.name).localeCompare(String(b.name))
      );
      nodes.forEach(n => sortSiblings(n.children));
      return nodes;
    };
    return sortSiblings(tree);
  },

  // Kept for the /tree alias.
  async buildTree(company_id) {
    return this.buildAutoTree(company_id);
  },

  async getDepartments(company_id) {
    const { rows } = await pool.query(`
      SELECT DISTINCT department FROM employees e
      WHERE deleted_at IS NULL
        AND ${LIVE}
        AND department IS NOT NULL AND department != ''
        AND ($1::int IS NULL OR company_id = $1)
      ORDER BY department
    `, [company_id]);
    return rows.map(r => r.department);
  },
};

export default orgChartRepository;
