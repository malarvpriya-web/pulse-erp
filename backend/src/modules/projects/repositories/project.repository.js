import pool from '../../shared/db.js';
import { nextProjectCode } from '../../../shared/docNumber.js';
import { pickUpdatable } from '../../../shared/safeUpdate.js';
import { projectLifecycleJoinSql, projectStageColumnsSql } from '../../../shared/projectStages.js';

const projectRepository = {
  // Called only by projectCreation.service.js ensureProject(), inside its
  // transaction (`db` = that client). start_date defaults to today, as the
  // conversion and order paths always did.
  async create(data, db = pool) {
    const { project_code, project_name, customer_name, start_date, end_date, project_manager_id, status, budget_amount, description, created_by, company_id, opportunity_id,
      project_type, zone, site_address, site_city, site_state, latitude, longitude,
      target_date, forecast_date, product_type, product_line_id, billing_type, sales_order_ref, account_id } = data;
    const result = await db.query(
      `INSERT INTO projects (project_code, project_name, customer_name, start_date, end_date, project_manager_id, status, budget_amount, description, created_by, company_id, opportunity_id,
         project_type, zone, site_address, site_city, site_state, latitude, longitude,
         production_stage, target_date, forecast_date, product_type, product_line_id, billing_type, sales_order_ref, account_id)
       VALUES ($1, $2, $3, COALESCE($4::date, CURRENT_DATE), $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27) RETURNING *`,
      [project_code, project_name, customer_name || null, start_date || null, end_date || null, project_manager_id || null, status, budget_amount || null, description || null, created_by || null, company_id || null, opportunity_id || null,
        project_type || 'EPC', zone || null, site_address || null, site_city || null, site_state || null,
        (latitude === '' || latitude === undefined ? null : latitude),
        (longitude === '' || longitude === undefined ? null : longitude),
        // production_stage is never stored by a create: the stage is derived
        // from the project's lifecycle (Phase 5), whatever a form sends.
        null, target_date || null, forecast_date || null,
        // product_type is the legacy LV/MV/HV class; product_line_id supersedes it
        // and reads COALESCE the two. Both are accepted so older callers still work.
        product_type || null,
        (product_line_id === '' || product_line_id === undefined ? null : product_line_id),
        billing_type || 'fixed', sales_order_ref || null,
        (account_id === '' || account_id === undefined ? null : account_id)]
    );
    return result.rows[0];
  },

  async findAll(filters = {}) {
    const cid = filters.company_id ?? null;
    let query = `
      SELECT p.*,
        CONCAT(e.first_name, ' ', e.last_name) as manager_name,
        COUNT(DISTINCT t.id) as total_tasks,
        COUNT(DISTINCT CASE WHEN t.status = 'done' THEN t.id END) as completed_tasks,
        COALESCE(pcs.total_cost, p.actual_cost, 0) AS actual_cost,
        ${projectStageColumnsSql('p', 'plc')}
      FROM projects p
      LEFT JOIN employees e ON p.project_manager_id = e.id
      LEFT JOIN tasks t ON p.id = t.project_id AND t.deleted_at IS NULL
      LEFT JOIN project_cost_summary pcs ON pcs.project_id = p.id
      ${projectLifecycleJoinSql('p', 'plc')}
      WHERE p.deleted_at IS NULL
        AND ($1::int IS NULL OR p.company_id = $1)
    `;
    const params = [cid];
    let paramCount = 2;

    if (filters.status) {
      query += ` AND p.status = $${paramCount}`;
      params.push(filters.status);
      paramCount++;
    }

    if (filters.project_manager_id) {
      query += ` AND p.project_manager_id = $${paramCount}`;
      params.push(filters.project_manager_id);
      paramCount++;
    }

    // Dashboard dimensions (see shared/dashboardFilters.js). Bound, never
    // interpolated — these arrive straight off req.query.
    if (filters.zone) {
      query += ` AND p.zone = $${paramCount}`;
      params.push(filters.zone);
      paramCount++;
    }

    if (filters.project_type) {
      query += ` AND p.project_type = $${paramCount}`;
      params.push(filters.project_type);
      paramCount++;
    }

    // Business line. Bound as an integer id, never the display name: the name
    // lives in product_lines and is editable, so filtering on it would silently
    // stop matching the moment someone renames a line.
    if (filters.product_line_id) {
      query += ` AND p.product_line_id = $${paramCount}`;
      params.push(filters.product_line_id);
      paramCount++;
    }

    // Period filter: a project belongs to the window if its run overlaps it, not
    // if it merely started inside it — an 18-month EPC job is still "in" Q3.
    // An open-ended project (no end_date) counts as running indefinitely.
    if (filters.date_from) {
      query += ` AND (p.end_date IS NULL OR p.end_date >= $${paramCount}::date)`;
      params.push(filters.date_from);
      paramCount++;
    }

    if (filters.date_to) {
      query += ` AND (p.start_date IS NULL OR p.start_date <= $${paramCount}::date)`;
      params.push(filters.date_to);
      paramCount++;
    }

    query += ` GROUP BY p.id, e.first_name, e.last_name, pcs.total_cost, plc.id, plc.current_stage, plc.status ORDER BY p.created_at DESC`;

    const result = await pool.query(query, params);
    return result.rows;
  },

  async findById(id, company_id = null) {
    const result = await pool.query(
      `SELECT p.*,
        CONCAT(e.first_name, ' ', e.last_name) as manager_name,
        ${projectStageColumnsSql('p', 'plc')}
       FROM projects p
       LEFT JOIN employees e ON p.project_manager_id = e.id
       ${projectLifecycleJoinSql('p', 'plc')}
       WHERE p.id = $1 AND p.deleted_at IS NULL
         AND ($2::int IS NULL OR p.company_id = $2)`,
      [id, company_id]
    );
    return result.rows[0];
  },

  /**
   * @param {number|string} id
   * @param {object} data          caller-supplied payload; filtered by pickUpdatable
   * @param {number|null} company_id  tenant scope. NULL = unscoped, matching
   *   findById and the app-wide `($n::int IS NULL OR company_id = $n)` convention
   *   that lets super_admin (whose req.scope.company_id is null) reach every row.
   *   Callers holding a request MUST pass cid(req) — omitting it updates across
   *   tenants by id.
   */
  async update(id, data, company_id = null) {
    const fields = [];
    const values = [];
    let paramCount = 1;

    // The route calls update(req.params.id, req.body), and `key` is interpolated
    // into the SET clause below rather than bound — so unfiltered it allows both
    // mass assignment (company_id, created_by, deleted_at) and injection of extra
    // assignments. pickUpdatable validates every key against the live `projects`
    // columns minus the protected set. Schema-derived rather than a hand-written
    // list because this table is wide and drifts: a static list silently drops
    // legitimate fields the moment a migration adds one.
    // production_stage is derived from the lifecycle (Phase 5): an edit form that
    // still sends the old value must not overwrite anything, so it is refused
    // here for every caller of update().
    const safe = await pickUpdatable('projects', data, { protect: ['production_stage'] });

    Object.keys(safe).forEach(key => {
      fields.push(`${key} = $${paramCount}`);
      values.push(safe[key]);
      paramCount++;
    });

    // Every key was rejected — do not emit `SET updated_at=…` alone, which would
    // silently report success for a write that changed nothing.
    if (!fields.length) return this.findById(id, company_id);

    fields.push(`updated_at = CURRENT_TIMESTAMP`);
    values.push(id);          // $paramCount
    values.push(company_id);  // $paramCount + 1

    // Scoped in the statement itself, not only by a findById check in the route:
    // a check-then-act guard is easy to omit (PUT /projects/:id did exactly that)
    // and leaves the write reachable across tenants by id.
    const result = await pool.query(
      `UPDATE projects SET ${fields.join(', ')}
        WHERE id = $${paramCount}
          AND ($${paramCount + 1}::int IS NULL OR company_id = $${paramCount + 1})
        RETURNING id`,
      values
    );
    // Re-read so the caller gets the same shape as a GET, with the derived stage.
    return result.rows[0] ? this.findById(result.rows[0].id, company_id) : undefined;
  },

  /** company_id: NULL = unscoped (super_admin). See update() above. */
  async delete(id, company_id = null) {
    const result = await pool.query(
      `UPDATE projects SET deleted_at = CURRENT_TIMESTAMP
        WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)
        RETURNING id`,
      [id, company_id]
    );
    return result.rows[0];
  },

  async getNextProjectCode(client) {
    return nextProjectCode(client);
  },

  async getDashboard(company_id = null) {
    const cid = company_id ?? null;
    const stats = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE status = 'active') as active_projects,
        COUNT(*) FILTER (WHERE status = 'completed') as completed_projects,
        COUNT(*) FILTER (WHERE status = 'on_hold') as on_hold_projects,
        SUM(budget_amount) as total_budget
      FROM projects
      WHERE deleted_at IS NULL
        AND ($1::int IS NULL OR company_id = $1)
    `, [cid]);

    const overdueTasks = await pool.query(`
      SELECT COUNT(*) as count
      FROM tasks t
      LEFT JOIN projects p ON t.project_id = p.id
      WHERE t.due_date < CURRENT_DATE
        AND t.status NOT IN ('done')
        AND t.deleted_at IS NULL
        AND p.deleted_at IS NULL
        AND ($1::int IS NULL OR p.company_id = $1)
    `, [cid]);

    return {
      ...stats.rows[0],
      overdue_tasks: overdueTasks.rows[0].count
    };
  }
};

export default projectRepository;
