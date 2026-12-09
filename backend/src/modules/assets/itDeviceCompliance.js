// backend/src/modules/assets/itDeviceCompliance.js
/**
 * Laptops & Desktops: compliance rules for one machine (8 Dec 26).
 * Pure: no database, so it can be unit-tested and re-run from stored data
 * whenever a software rule changes. Used by itDevices.routes.js.
 */
export const OS_UPDATE_MAX_DAYS = 35;
export const LOW_DISK_PCT = 10;

/**
 * Compare one machine against the company's rules and security baseline.
 * @returns {{ status, issues: Array<{code,severity,text,winget_id?}> }}
 *   severity: high | medium | low. Any high → non_compliant; any other → attention.
 */
export function evaluate(device, softwareNames, rules, now = Date.now()) {
  const names = softwareNames.map((n) => String(n).toLowerCase());
  const has = (match) => {
    const m = String(match).toLowerCase().trim();
    return m && names.some((n) => n.includes(m));
  };
  const issues = [];
  for (const r of rules) {
    if (!r.is_active) continue;
    if (r.applies_to !== 'All' && r.applies_to !== device.device_type) continue;
    if (r.rule_type === 'required' && !has(r.match_text)) {
      issues.push({ code: 'missing', severity: 'high', text: `Not installed: ${r.name}`, rule_id: r.id, winget_id: r.winget_id || null });
    } else if (r.rule_type === 'blocked' && has(r.match_text)) {
      issues.push({ code: 'blocked', severity: 'high', text: `Not allowed, remove it: ${r.name}`, rule_id: r.id });
    }
  }
  if (device.antivirus_on === false) issues.push({ code: 'antivirus_off', severity: 'high', text: 'Antivirus is off' });
  else if (device.antivirus_updated === false) issues.push({ code: 'antivirus_old', severity: 'medium', text: 'Antivirus definitions are out of date' });
  if (device.firewall_on === false) issues.push({ code: 'firewall_off', severity: 'high', text: 'Windows Firewall is off' });
  if (device.bitlocker_on === false) {
    issues.push({
      code: 'bitlocker_off',
      severity: device.device_type === 'Laptop' ? 'high' : 'medium',
      text: 'Disk is not encrypted (BitLocker off)',
    });
  }
  if (device.last_os_update) {
    const age = Math.floor((now - new Date(`${String(device.last_os_update).slice(0, 10)}T00:00:00Z`).getTime()) / 86400000);
    if (age > OS_UPDATE_MAX_DAYS) issues.push({ code: 'os_updates', severity: 'medium', text: `No Windows update for ${age} days` });
  }
  const total = Number(device.disk_total_gb);
  const free = Number(device.disk_free_gb);
  if (total > 0 && Number.isFinite(free) && (free / total) * 100 < LOW_DISK_PCT) {
    issues.push({ code: 'low_disk', severity: 'medium', text: `Low disk space: ${free} GB free of ${total} GB` });
  }
  if (device.pending_reboot === true) issues.push({ code: 'reboot', severity: 'low', text: 'Restart needed to finish updates' });

  const status = issues.some((i) => i.severity === 'high') ? 'non_compliant'
    : issues.length ? 'attention' : 'compliant';
  return { status, issues };
}

