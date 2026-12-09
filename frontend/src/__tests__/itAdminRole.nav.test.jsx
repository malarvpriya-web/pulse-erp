import { describe, it, expect } from 'vitest';
import {
  ROLE_SECTION_ALLOWLIST, IT_ADMIN_HR_SCOPED_PAGES, canItAdminAccessPage, canRoleOpenPage,
} from '@/config/menuCatalog';
import { ROLE_CATALOG_FALLBACK } from '@/config/roleCatalog';

// IT Administrator (migration 20261209000001): company laptops and desktops —
// Employee Records → Asset Management + Laptops & Desktops, nothing else of HR.
describe('the it_admin role', () => {
  it('is in the role catalogue', () => {
    expect(ROLE_CATALOG_FALLBACK.find((r) => r.code === 'it_admin')?.label).toBe('IT Administrator');
  });

  it('holds Home and HR (scoped) — no Finance, Payroll, Employees or Settings', () => {
    expect(ROLE_SECTION_ALLOWLIST.it_admin).toEqual(expect.arrayContaining(['Home', 'HR']));
    for (const s of ['Finance', 'Inventory', 'Procurement', 'Employees', 'Attendance', 'Settings']) {
      expect(ROLE_SECTION_ALLOWLIST.it_admin).not.toContain(s);
    }
  });

  it('opens Employee Records, Asset Management and Laptops & Desktops — not the rest of HR', () => {
    expect(IT_ADMIN_HR_SCOPED_PAGES.has('DeviceInventory')).toBe(true);
    for (const page of ['EmployeeRecords', 'EmployeeAssets', 'DeviceInventory']) {
      expect(canRoleOpenPage('it_admin', page), page).toBe(true);
    }
    for (const page of ['PayrollCenter', 'Probation', 'ExitCenter', 'DepartmentHeads', 'SuccessionCenter', 'Policies', 'Downloads']) {
      expect(canItAdminAccessPage(page), page).toBe(false);
      expect(canRoleOpenPage('it_admin', page), page).toBe(false);
    }
  });
});
