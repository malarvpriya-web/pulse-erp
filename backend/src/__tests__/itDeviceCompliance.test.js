/**
 * Laptops & Desktops — compliance rules (pure, no database). 8 Dec 26.
 */
import { describe, it, expect } from 'vitest';
import { evaluate } from '../modules/assets/itDeviceCompliance.js';

const NOW = Date.parse('2026-12-08T06:00:00Z');
const healthy = {
  device_type: 'Laptop', antivirus_on: true, antivirus_updated: true, firewall_on: true,
  bitlocker_on: true, last_os_update: '2026-12-01', disk_total_gb: 500, disk_free_gb: 200, pending_reboot: false,
};
const rule = (o) => ({ id: 1, is_active: true, applies_to: 'All', winget_id: null, ...o });

describe('evaluate()', () => {
  it('a healthy machine with every required program is compliant', () => {
    const r = evaluate(healthy, ['Google Chrome', '7-Zip 24.08 (x64)'], [
      rule({ id: 1, name: 'Chrome', match_text: 'google chrome', rule_type: 'required' }),
      rule({ id: 2, name: '7-Zip', match_text: '7-Zip', rule_type: 'required' }),
    ], NOW);
    expect(r).toEqual({ status: 'compliant', issues: [] });
  });

  it('missing required program → non_compliant, carries the winget id', () => {
    const r = evaluate(healthy, ['Google Chrome'], [
      rule({ id: 7, name: 'Zoom', match_text: 'Zoom', rule_type: 'required', winget_id: 'Zoom.Zoom' }),
    ], NOW);
    expect(r.status).toBe('non_compliant');
    expect(r.issues).toEqual([{ code: 'missing', severity: 'high', text: 'Not installed: Zoom', rule_id: 7, winget_id: 'Zoom.Zoom' }]);
  });

  it('a not-allowed program that is installed → non_compliant (case-insensitive substring)', () => {
    const r = evaluate(healthy, ['µTorrent', 'UTORRENT Web'], [rule({ id: 3, name: 'uTorrent', match_text: 'utorrent', rule_type: 'blocked' })], NOW);
    expect(r.status).toBe('non_compliant');
    expect(r.issues[0]).toMatchObject({ code: 'blocked', rule_id: 3 });
  });

  it('skips inactive rules and rules for the other device type', () => {
    const r = evaluate(healthy, [], [
      rule({ name: 'Off', match_text: 'X', rule_type: 'required', is_active: false }),
      rule({ name: 'Desk only', match_text: 'Y', rule_type: 'required', applies_to: 'Desktop' }),
    ], NOW);
    expect(r.status).toBe('compliant');
  });

  it('BitLocker off is high on a laptop, medium on a desktop', () => {
    expect(evaluate({ ...healthy, bitlocker_on: false }, [], [], NOW).status).toBe('non_compliant');
    expect(evaluate({ ...healthy, device_type: 'Desktop', bitlocker_on: false }, [], [], NOW).status).toBe('attention');
  });

  it('unknown (null) security values are not treated as failures', () => {
    const r = evaluate({ device_type: 'Laptop', antivirus_on: null, firewall_on: null, bitlocker_on: null }, [], [], NOW);
    expect(r).toEqual({ status: 'compliant', issues: [] });
  });

  it('old Windows update, low disk and pending restart → attention', () => {
    const r = evaluate({ ...healthy, last_os_update: '2026-10-01', disk_free_gb: 20, pending_reboot: true }, [], [], NOW);
    expect(r.status).toBe('attention');
    expect(r.issues.map((i) => i.code)).toEqual(['os_updates', 'low_disk', 'reboot']);
  });

  it('antivirus off outranks out-of-date definitions', () => {
    const r = evaluate({ ...healthy, antivirus_on: false, antivirus_updated: false }, [], [], NOW);
    expect(r.issues.map((i) => i.code)).toEqual(['antivirus_off']);
  });
});
