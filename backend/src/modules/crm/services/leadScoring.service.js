/**
 * leadScoring.service.js — ONE rule for an enquiry's score (8 Dec 26).
 *
 * CRM Settings → Lead scoring holds the rules (field / operator / value /
 * points). They used to be applied once, on create, inside the POST route, so
 * editing an enquiry or changing a rule never re-scored anything. Create, edit
 * and Settings → "Re-score all enquiries" now share this function.
 */
import pool from '../../shared/db.js';

export async function loadScoringRules(companyId, db = pool) {
  const { rows } = await db.query(
    `SELECT * FROM crm_lead_scoring_rules WHERE company_id = $1 AND is_active = true`, [companyId]);
  return rows;
}

/** Apply rules to one enquiry. base = the score to start from (0 = rules only). */
export function applyScoringRules(rules, lead, base = 0) {
  let score = Number(base) || 0;
  for (const rule of rules) {
    const fieldVal = (lead[rule.field] ?? '').toString().toLowerCase();
    const ruleVal  = (rule.value ?? '').toString().toLowerCase();
    let match = false;
    if (rule.operator === 'equals')         match = fieldVal === ruleVal;
    else if (rule.operator === 'contains')  match = ruleVal !== '' && fieldVal.includes(ruleVal);
    else if (rule.operator === 'not_empty') match = fieldVal.length > 0;
    else if (rule.operator === 'greater_than') match = Number(fieldVal) > Number(ruleVal);
    else if (rule.operator === 'less_than')    match = fieldVal !== '' && Number(fieldVal) < Number(ruleVal);
    if (match) score += parseInt(rule.score_delta, 10) || 0;
  }
  return Math.max(0, Math.min(100, score));
}

export async function autoScoringOn(companyId, db = pool) {
  if (companyId == null) return false;
  const { rows } = await db.query(`SELECT auto_score_on_create FROM crm_settings WHERE company_id = $1`, [companyId]);
  return !!rows[0]?.auto_score_on_create;
}

/** Re-score every open enquiry of a company. Returns how many changed. */
export async function rescoreAll(companyId, db = pool) {
  const rules = await loadScoringRules(companyId, db);
  const { rows } = await db.query(
    `SELECT * FROM leads WHERE company_id = $1 AND deleted_at IS NULL AND status <> 'Converted'`, [companyId]);
  let changed = 0;
  for (const l of rows) {
    const s = applyScoringRules(rules, l);
    if (s !== Number(l.lead_score)) {
      await db.query(`UPDATE leads SET lead_score = $1, updated_at = NOW() WHERE id = $2`, [s, l.id]);
      changed++;
    }
  }
  return { checked: rows.length, changed };
}
