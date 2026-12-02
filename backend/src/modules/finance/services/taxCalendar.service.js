// Tax & Compliance settings + statutory due dates (1 Dec 26).
//
// Settings live in company_settings module 'tax_compliance' (finance-gated —
// see settings-status.routes.js). Before this, the due days on the settings
// page were saved and never read: the Finance Dashboard calendar hard-coded the
// 11th / 20th and the TDS calendar the 7th.

export const TAX_SETTING_DEFAULTS = {
  gst_filing_frequency: 'Monthly',
  gstr1_due_day: 11,
  gstr3b_due_day: 20,
  tds_payment_due_day: 7,
  einvoice_enabled: false,
  alert_gst_due: true,
  alert_tds_due: true,
};

export async function taxSettings(db, companyId) {
  try {
    const { rows } = await db.query(
      `SELECT settings FROM company_settings WHERE company_id = $1 AND module = 'tax_compliance' LIMIT 1`, [companyId ?? 0]);
    return { ...TAX_SETTING_DEFAULTS, ...(rows[0]?.settings || {}) };
  } catch {
    return { ...TAX_SETTING_DEFAULTS };
  }
}

const pad = (n) => String(n).padStart(2, '0');
const ymd = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const next = (y, m) => (m === 12 ? [y + 1, 1] : [y, m + 1]);

/**
 * Due date for an obligation arising in month `m` of year `y` (calendar month).
 *  tds_deposit — the configured day of the next month; March deductions by 30 April.
 *  gstr1 / gstr3b — monthly: the configured day of the next month.
 *                   quarterly (QRMP): only quarter-end months (Jun/Sep/Dec/Mar)
 *                   carry a return — GSTR-1 on the 13th, GSTR-3B on the 22nd of
 *                   the month after the quarter (22nd/24th by state; 22nd shown).
 *  Returns null when nothing is due for that month (QRMP non-quarter months).
 */
export function dueDateFor(kind, y, m, settings = TAX_SETTING_DEFAULTS) {
  const [ny, nm] = next(y, m);
  if (kind === 'tds_deposit') {
    if (m === 3) return ymd(y, 4, 30);
    return ymd(ny, nm, Number(settings.tds_payment_due_day) || 7);
  }
  const quarterly = settings.gst_filing_frequency === 'Quarterly';
  if (quarterly) {
    if (![3, 6, 9, 12].includes(m)) return null;
    return ymd(ny, nm, kind === 'gstr1' ? 13 : 22);
  }
  if (kind === 'gstr1') return ymd(ny, nm, Number(settings.gstr1_due_day) || 11);
  if (kind === 'gstr3b') return ymd(ny, nm, Number(settings.gstr3b_due_day) || 20);
  return null;
}

/** 'MMYYYY' GST period for (y, m) */
export const gstPeriod = (y, m) => `${pad(m)}${y}`;
