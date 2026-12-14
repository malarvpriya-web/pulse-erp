import { useReducer, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { Zap, FolderOpen } from 'lucide-react';
import { FaTachometerAlt, FaIdCard, FaFileInvoiceDollar } from 'react-icons/fa';

// Icons for the HR rows an employee-only login sees as top-level rows.
const EMPLOYEE_HR_ROW_ICONS = {
  EmployeeDashboard: <FaTachometerAlt />,
  MyEmployeeRecord:  <FaIdCard />,
  MyGatePasses:      <FaDoorOpen />,
  MyLearning:        <FaGraduationCap />,
  PayslipViewer:     <FaFileInvoiceDollar />,
};
import {
  FaTags, FaBalanceScale, FaBroadcastTower, FaFlask, FaGavel, FaDoorOpen, FaGraduationCap,
} from 'react-icons/fa';
import './Sidebar.css';
import { useAuth } from '@/context/AuthContext';
import { NAV_ITEMS } from '@/config/routes';
import { ORPHAN_NAV_ITEMS, MERGED_ROUTES } from '@/config/autoRouter';
import { useMentorStatus } from '@/features/internships/mentorStatus';
import { useProbationReviewerStatus } from '@/features/hr/probationReviewerStatus';
import { useApproverStatus } from '@/features/approvals/approverStatus';
import { useTimesheetEligibility } from '@/features/timesheets/timesheetEligibility';
import {
  EMPLOYEE_SELF_SERVICE_PAGES, REPORTING_MANAGER_PAGES, ADMIN_ONLY_PAGES, SUPER_ADMIN_ONLY_PAGES,
  ROLE_SECTION_ALLOWLIST, roleHasSectionAllowlist, HR_SCOPED_PAGES,
  FINANCE_RESTRICTED_SECTIONS, FINANCE_SELF_SERVICE_PAGES,
  FINANCE_ANALYTICS_SCOPED_PAGES, MANAGER_ANALYTICS_SCOPED_PAGES,
  HR_EXEC_EXCLUDED_PAGES, MANAGER_HR_SCOPED_PAGES, SECURITY_HR_SCOPED_PAGES, IT_ADMIN_HR_SCOPED_PAGES, ALWAYS_VISIBLE,
  canOpenEmployeeMaster, EMPLOYEE_DIRECTORY_PAGE, EMPLOYEE_MASTER_PAGE, holdsModuleGrant, OWN_LEAVE_PAGES,
} from '@/config/menuCatalog';

// Orphan groups are named "<Label> · More". Where the label doesn't match a
// curated top-level name verbatim, map it to the right parent here.
const ORPHAN_PARENT_ALIAS = {
  Analytics:     'Analytics & AI',
  Audit:         'Audit Logs',
  Documents:     'e-Signatures',
  Admin:         'Settings',
  Warehouse:     'Inventory',
  Logistics:     'Inventory',
  Maintenance:   'Operations',
  'HR Analytics':'HR',
};

// The orphan groups with no curated parent to fold into — real business modules
// (Asset Register, Compliance, IoT Fleet, R&D, Tenders) that simply never got a
// hand-written NAV_ITEMS entry. They were appended to the very bottom of the
// rail carrying no `icon`, so they rendered with the generic folder fallback,
// and after the domain-banding they read as part of 'Administration'. They now
// get a real icon and their own 'More' band, placed above Administration.
//
// `name` is deliberately NOT touched — eight role allowlists in menuCatalog.js
// match these groups by exact name ('R&D · More', 'IoT Fleet · More', …), and
// renaming one silently revokes the section for those roles. `label` is
// display-only, and drops the "· More" suffix, which exists solely to
// disambiguate an orphan group from its curated parent — these five have none.
const ORPHAN_META = {
  'Asset Register': { icon: <FaTags />,           label: 'Asset Register' },
  'Compliance':     { icon: <FaBalanceScale />,   label: 'Compliance' },
  'IoT Fleet':      { icon: <FaBroadcastTower />, label: 'IoT Fleet' },
  'R&D':            { icon: <FaFlask />,          label: 'R&D' },
  'Tenders':        { icon: <FaGavel />,          label: 'Tenders' },
};

// Band the leftovers are inserted above. Falls back to appending at the end if
// this band is ever renamed or removed.
const ORPHAN_BAND_ANCHOR = 'Administration';

// Fold the auto-discovered "<Module> · More" orphan groups INTO their curated
// parent menu (deduped, under a "More" divider) instead of rendering them as
// separate folder-icon top-level items. This removes the duplicate module rows
// and the placeholder folder icons while keeping every page reachable.
function buildNavItems(curated, orphans) {
  const byName = new Map();
  const merged = curated.map(item => {
    if (item.divider) return item;   // band label — carries no pages to merge into
    const copy = { ...item, submenu: item.submenu ? [...item.submenu] : undefined };
    byName.set(copy.name, copy);
    return copy;
  });

  const leftover = [];
  for (const orphan of orphans) {
    const base = orphan.name.replace(/\s*·\s*More$/, '').trim();
    const target = byName.get(ORPHAN_PARENT_ALIAS[base] || base);
    if (!target) { leftover.push({ ...orphan, ...(ORPHAN_META[base] || { label: base }) }); continue; }

    // A plain page-link parent (no submenu) becomes expandable, seeded with itself.
    if (!target.submenu) {
      target.submenu = target.page ? [{ name: target.name, page: target.page }] : [];
    }
    const seenPages = new Set(target.submenu.filter(s => s.page).map(s => s.page));
    const seenNames = new Set(target.submenu.filter(s => !s.separator).map(s => s.name));
    const additions = [];
    for (const s of (orphan.submenu || [])) {
      if (!s.page || seenPages.has(s.page) || seenNames.has(s.name)) continue;
      seenPages.add(s.page);
      seenNames.add(s.name);
      additions.push(s);
    }
    if (additions.length) {
      if (target.submenu.some(s => !s.separator)) {
        target.submenu.push({ name: 'More', separator: true });
      }
      target.submenu.push(...additions);
    }
  }

  if (!leftover.length) return merged;

  // Give the leftovers their own band rather than letting them trail off the
  // bottom of whatever band happens to be last.
  const band = [{ divider: true, section: 'More' }, ...leftover];
  const at = merged.findIndex(i => i.divider && i.section === ORPHAN_BAND_ANCHOR);
  if (at === -1) return [...merged, ...band];
  return [...merged.slice(0, at), ...band, ...merged.slice(at)];
}

/**
 * Drop the rows that live inside a hub page.
 *
 * The 2026-09-16 IA pass collapsed ~130 submenu rows into 34 tabbed hubs. Each
 * absorbed page KEEPS its NAV_ITEMS entry, marked `inHub: '<HubKey>'`, because
 * getSectionForPage() walks NAV_ITEMS to decide which section a page belongs
 * to — delete the entry and the page resolves to `null`, which makes
 * canRoleAccessPageBySection wave it through for every role. So the entry
 * stays for permission resolution and is simply not drawn here.
 */
function stripHubbedRows(items) {
  return items.map(item => {
    if (item.divider || !Array.isArray(item.submenu)) return item;
    const submenu = item.submenu.filter(sub => !sub.inHub);
    return submenu.length === item.submenu.length ? item : { ...item, submenu };
  });
}

const ALL_NAV_ITEMS = stripHubbedRows(buildNavItems(NAV_ITEMS, ORPHAN_NAV_ITEMS));

/**
 * Drop `separator` rows that no longer head anything.
 *
 * Every role filter below removes pages but deliberately keeps separators
 * (`sub.separator || …`), because a filter can't know whether a later item in
 * the same group survives. Once filtering is done, a separator whose whole
 * group was stripped is left labelling empty space — e.g. finance keeps only
 * 'My Attendance'/'QR Attendance' out of Attendance, so 'Team & Monitoring',
 * 'Approvals', 'Reporting' and 'Configuration' would all render as headings
 * with nothing under them. Collapsing runs of separators keeps the last one
 * (the heading that actually precedes the surviving items) and trailing ones
 * are dropped outright.
 */
function stripDanglingSeparators(submenu) {
  const out = [];
  for (const entry of submenu) {
    if (entry.separator && out.length && out[out.length - 1].separator) out.pop();
    out.push(entry);
  }
  while (out.length && out[out.length - 1].separator) out.pop();
  return out;
}

function sidebarReducer(state, action) {
  switch (action.type) {
    case 'EXPAND':
      return { ...state, expanded: true };
    case 'COLLAPSE':
      return { expanded: false, openMenu: null };
    case 'OPEN_MENU':
      return { expanded: true, openMenu: action.name };
    default:
      return state;
  }
}

export default function Sidebar() {
  const [state, dispatch] = useReducer(sidebarReducer, { expanded: false, openMenu: null });
  const [panelVisible, setPanelVisible] = useState(false);
  const [panelTop, setPanelTop] = useState(0);
  const panelRef = useRef(null);
  const menuRefs = useRef({});
  const collapseTimerRef = useRef(null);

  const navigate = useNavigate();
  const setPage = (pg) => navigate(pg === 'Home' ? '/' : `/${pg}`);

  // Roles are many-to-many — gate on the whole set, never on the primary role
  // alone, or a member's extra roles grant them nothing in the menu.
  const { user, role, roles, hasAnyRole, isEmployeeOnly, hasPermission, menuAccess } = useAuth();
  // Whether this login is CURRENTLY an intern's assigned mentor — drives the
  // `mentorOnly` entry (My Intern Evaluations). From the server, never the role.
  const mentor = useMentorStatus();
  // Whether this login CURRENTLY heads a department — drives the
  // `probationReviewerOnly` entry (My Probation Reviews). From the server.
  const reviewer = useProbationReviewerStatus();
  // Employee-only logins see Approvals only when they approve something (a team
  // lead with reports). Asked of the server; other roles make no request.
  const approver = useApproverStatus(isEmployeeOnly);
  // Employee-only logins see My Timesheet only while they are on a project.
  const timesheet = useTimesheetEligibility(isEmployeeOnly);

  const isMenuVisible = (item) => {
    // Mentor-only entries follow the ASSIGNMENT, not the role allowlists: shown
    // to a current mentor whatever their role, hidden from a manager/employee who
    // mentors nobody. Admins see every menu, this one included.
    if (item.mentorOnly) return mentor.is_mentor === true || hasAnyRole('super_admin', 'admin');
    if (item.probationReviewerOnly) return reviewer.is_head === true || hasAnyRole('super_admin', 'admin');
    if (hasAnyRole('super_admin')) return true;
    // An employee who approves nothing has no use for Approvals (2026-11-11):
    // their own requests are tracked on My Leaves / My Travel / My Tickets.
    if (item.name === 'Approvals' && isEmployeeOnly) return approver.is_approver === true;
    // Home and Approvals (everyone's My Requests) — see ALWAYS_VISIBLE.
    if (ALWAYS_VISIBLE.has(item.name)) return true;

    // Admin-configured Page Access override wins for both grant and revoke.
    const override = menuAccess(item.name);
    if (override === 'hidden') return false;
    if (override === 'view' || override === 'edit') return true;

    if (hasAnyRole('admin')) return true;

    // Roles governed by an explicit section allowlist (manager/hr/finance/
    // employee). With several roles the allowlists UNION — the most permissive
    // role wins, matching requirePermission's BOOL_OR on the server.
    const allowlistRoles = roles.filter(roleHasSectionAllowlist);
    if (allowlistRoles.some(r => ROLE_SECTION_ALLOWLIST[r].includes(item.name))) return true;
    // Allowlists are authoritative only when EVERY role held has one; otherwise
    // the remaining roles still get their permission-driven check below.
    if (allowlistRoles.length === roles.length && roles.length > 0) return false;

    // Any other role → permission-driven, hidden by default when there is no
    // module grant (never fall through to "show everything").
    if (item.module) return hasPermission(item.module, 'view');
    return false;
  };

  const isAdminRole = hasAnyRole('super_admin', 'admin');

  const visibleItems = ALL_NAV_ITEMS.reduce((acc, rawItem) => {
    // Band labels carry no pages and no permissions — keep them here and drop
    // the ones left empty for this role in the pass after the reduce.
    if (rawItem.divider) { acc.push(rawItem); return acc; }
    // Own leave for everyone (owner, 2026-11-25): a login linked to an
    // employee whose roles hold no Leaves menu (sales_exec, store_keeper,
    // qc_engineer …) still gets its own three rows — the same pages Layout
    // opens for it (OWN_LEAVE_PAGES in menuCatalog.js).
    // A department head with no Finance rights still gets Budgets → Department
    // Budget, and only that (owner, 2-3 Dec 26). The server decides who is a head.
    if (rawItem.name === 'Budgets' && !isMenuVisible(rawItem) && reviewer.is_head === true && Array.isArray(rawItem.submenu)) {
      const own = rawItem.submenu.filter(sub => sub.departmentHeadOnly);
      if (own.length) acc.push(own.length === 1 ? { name: own[0].name, icon: rawItem.icon, page: own[0].page } : { ...rawItem, submenu: own });
      return acc;
    }
    if (!isMenuVisible(rawItem)) {
      if (rawItem.name === 'Leaves' && user?.employee_id != null && menuAccess('Leaves') !== 'hidden' && Array.isArray(rawItem.submenu)) {
        acc.push({ ...rawItem, submenu: rawItem.submenu.filter(sub => !sub.separator && OWN_LEAVE_PAGES.has(sub.page)) });
      }
      return acc;
    }
    // One employee list per person: whoever can open All Employees gets that
    // row and not the read-only phonebook (Layout.jsx redirects its URL the same
    // way). canOpenEmployeeMaster() runs Layout's own route gate against the
    // PRIMARY role, as Layout does, so a hidden row always means a working
    // All Employees page — never an Access Denied one.
    if (rawItem.page === EMPLOYEE_DIRECTORY_PAGE &&
        canOpenEmployeeMaster(role, { route: MERGED_ROUTES[EMPLOYEE_MASTER_PAGE], menuAccess, hasPermission })) {
      return acc;
    }

    let item = rawItem;
    // Head-only rows (Finance → Department Budget): a current head, and the super
    // admin, who picks any department to see it as its head does (3 Dec 26).
    if (Array.isArray(item.submenu) && item.submenu.some(sub => sub.departmentHeadOnly) && reviewer.is_head !== true && !hasAnyRole('super_admin')) {
      item = { ...item, submenu: item.submenu.filter(sub => !sub.departmentHeadOnly) };
    }

    // Super-admin-only pages (roles/users/security/system tooling) are hidden
    // from EVERY role except super_admin — admin included.
    if (!hasAnyRole('super_admin')) {
      if (SUPER_ADMIN_ONLY_PAGES.has(item.page)) return acc;
      if (Array.isArray(item.submenu)) {
        const submenu = item.submenu.filter(
          sub => sub.separator || !SUPER_ADMIN_ONLY_PAGES.has(sub.page)
        );
        if (submenu.length !== item.submenu.length) {
          const remaining = submenu.filter(sub => !sub.separator);
          // A submenu stripped down to one surviving page reads as a broken
          // folder (opens a flyout just to reveal a single row) — collapse it
          // into a flat, directly-clickable item named for what's left.
          item = remaining.length === 1
            ? { name: remaining[0].name, icon: item.icon, page: remaining[0].page }
            : { ...item, submenu };
        }
      }
    }

    // employeeLinkOnly rows (Self Service) are the caller's own records — not
    // drawn for a login with no linked employee, whatever its role.
    if (user?.employee_id == null && Array.isArray(item.submenu) && item.submenu.some(sub => sub.employeeLinkOnly)) {
      item = { ...item, submenu: item.submenu.filter(sub => !sub.employeeLinkOnly) };
    }

    // Admin-only pages (e.g. Knowledge Base) are hidden from every non-admin role.
    if (!isAdminRole && Array.isArray(item.submenu)) {
      const submenu = item.submenu.filter(
        sub => sub.separator || !ADMIN_ONLY_PAGES.has(sub.page)
      );
      if (submenu.length !== item.submenu.length) item = { ...item, submenu };
    }

    // 'Analytics & AI' is a shared menu where hr/finance/manager can each
    // reach only their own purpose-built dashboard — HR Dashboard + HR
    // Benchmarking for hr, CFO Dashboard for finance, Executive Dashboard for
    // manager — never the CEO/Ops/ERP-Intelligence/System-Health pages that
    // live alongside them, and never each other's dashboard. Built as a union
    // across every restricting role the member holds (not sequential
    // filters), so a dual-role member (e.g. hr + finance) sees both
    // dashboards, not their intersection. Skipped when an explicit admin
    // override has granted the section outright (that unlocks it in full).
    if (
      item.name === 'Analytics & AI' && !isAdminRole &&
      menuAccess(item.name) !== 'view' && menuAccess(item.name) !== 'edit' &&
      Array.isArray(item.submenu) &&
      (hasAnyRole('hr') || hasAnyRole('finance') || hasAnyRole('manager'))
    ) {
      const allowedPages = new Set();
      if (hasAnyRole('hr'))      for (const p of HR_SCOPED_PAGES) allowedPages.add(p);
      if (hasAnyRole('finance')) for (const p of FINANCE_ANALYTICS_SCOPED_PAGES) allowedPages.add(p);
      if (hasAnyRole('manager')) for (const p of MANAGER_ANALYTICS_SCOPED_PAGES) allowedPages.add(p);
      const submenu = item.submenu.filter(
        sub => sub.separator || allowedPages.has(sub.page)
      );
      // Finance's only page here (CFO Dashboard) moved into the Finance
      // Dashboard's Executive tab (30 Nov 26) — a menu of bare separators is hidden.
      if (!submenu.some(sub => !sub.separator)) return acc;
      if (submenu.length !== item.submenu.length) item = { ...item, submenu };
    }

    // Finance (and the granular finance_manager/accounts_exec roles) sees
    // only self-service items inside the shared Leaves/Attendance menus —
    // never leave approvals, team views, or attendance admin/config screens.
    // Its own 'Finance' section (not in FINANCE_RESTRICTED_SECTIONS) stays
    // untouched. Mirrors the Analytics & AI scoping above.
    if (
      FINANCE_RESTRICTED_SECTIONS.has(item.name) &&
      hasAnyRole('finance', 'finance_manager', 'accounts_exec') && !isAdminRole &&
      menuAccess(item.name) !== 'view' && menuAccess(item.name) !== 'edit' &&
      Array.isArray(item.submenu)
    ) {
      const submenu = item.submenu.filter(
        sub => sub.separator || FINANCE_SELF_SERVICE_PAGES.has(sub.page)
      );
      if (submenu.length !== item.submenu.length) item = { ...item, submenu };
    }

    // manager holds the 'HR' section only for Employee Directory and its own
    // dashboard (MANAGER_HR_SCOPED_PAGES / canManagerAccessPage). Layout.jsx
    // has always enforced that at the route, but the sidebar had no matching
    // filter — so a manager was shown six HR rows that every one of them
    // dead-ended on "Access Denied". Same shape as the 'Analytics & AI' and
    // hr_exec filters either side of this one; measured in the browser sweep,
    // 2026-09-16.
    if (
      item.name === 'HR' && hasAnyRole('manager') && !isAdminRole &&
      menuAccess(item.name) !== 'view' && menuAccess(item.name) !== 'edit' &&
      Array.isArray(item.submenu)
    ) {
      const submenu = item.submenu.filter(
        sub => sub.separator || MANAGER_HR_SCOPED_PAGES.has(sub.page)
      );
      if (submenu.length !== item.submenu.length) item = { ...item, submenu };
    }

    // Security / Gate Desk holds 'HR' only for the gate register and its own
    // rows (SECURITY_HR_SCOPED_PAGES / canSecurityAccessPage, §273). Applies
    // when every role held is security or employee — a guard who is also HR
    // keeps the full menu.
    if (
      item.name === 'HR' && hasAnyRole('security') && !isAdminRole &&
      (roles || []).every(r => ['security', 'employee'].includes(String(r).toLowerCase())) &&
      menuAccess(item.name) !== 'view' && menuAccess(item.name) !== 'edit' &&
      Array.isArray(item.submenu)
    ) {
      const submenu = item.submenu.filter(
        sub => sub.separator || SECURITY_HR_SCOPED_PAGES.has(sub.page)
      );
      if (submenu.length !== item.submenu.length) item = { ...item, submenu };
    }

    // IT Administrator holds 'HR' only for Employee Records (Asset Management,
    // Laptops & Desktops) and its own rows — when every role held is it_admin
    // or employee. Someone who is also HR keeps the full menu.
    if (
      item.name === 'HR' && hasAnyRole('it_admin') && !isAdminRole &&
      (roles || []).every(r => ['it_admin', 'employee'].includes(String(r).toLowerCase())) &&
      menuAccess(item.name) !== 'view' && menuAccess(item.name) !== 'edit' &&
      Array.isArray(item.submenu)
    ) {
      const submenu = item.submenu.filter(
        sub => sub.separator || IT_ADMIN_HR_SCOPED_PAGES.has(sub.page)
      );
      if (submenu.length !== item.submenu.length) item = { ...item, submenu };
    }

    // hr_exec sees the full 'HR' menu except Payroll Center — role_permissions
    // grants it no payroll access (unlike hr_manager/payroll_admin, who hold
    // it in full or view-only respectively).
    if (
      item.name === 'HR' && hasAnyRole('hr_exec') && !isAdminRole &&
      menuAccess(item.name) !== 'view' && menuAccess(item.name) !== 'edit' &&
      Array.isArray(item.submenu)
    ) {
      const submenu = item.submenu.filter(
        sub => sub.separator || !HR_EXEC_EXCLUDED_PAGES.has(sub.page)
      );
      if (submenu.length !== item.submenu.length) item = { ...item, submenu };
    }

    // A row that carries its OWN `module` (HR: Internships, BGV, Workforce
    // Analytics; Operations: Lifecycle Tracker) is shown only to a caller who
    // can view that module. The group's gate above only decides whether the
    // group appears at all, and a group can be held by roles without the row's
    // grant (payroll_admin has no internships:view; a manager has no
    // servicedesk:view) — without this they were offered a row that dead-ends
    // on Access Denied at the route. Rows without their own module are untouched.
    if (!isAdminRole && Array.isArray(item.submenu)) {
      const submenu = item.submenu.filter(
        // A row on its group's own module still filters when it names stricter
        // moduleActions (Attendance → Punch Import needs attendance:edit, §272).
        sub => sub.separator || !sub.module || (sub.module === item.module && !sub.moduleActions) || holdsModuleGrant(hasPermission, sub.module, sub.moduleActions)
      );
      if (submenu.length !== item.submenu.length) item = { ...item, submenu };
    }

    // Employees see only self-service items inside each menu group. Applies
    // only when `employee` is the ONLY role held — a member who is also a
    // manager keeps the full submenu.
    if (isEmployeeOnly && Array.isArray(item.submenu)) {
      const submenu = item.submenu.filter(
        sub => !sub.separator && (EMPLOYEE_SELF_SERVICE_PAGES.has(sub.page)
            // A team lead with only the employee role still decides their
            // reports' leave at the manager step (2026-11-24).
            || (approver.has_direct_reports === true && REPORTING_MANAGER_PAGES.has(sub.page)))
          && (sub.page !== 'MyTimesheet' || timesheet.on_project === true)
      );
      if (submenu.length === 0) return acc; // nothing self-service left → hide menu
      // HR → its rows (My Dashboard, My Details) become top-level rows of their
      // own: an employee has no "HR" to browse, only their own record
      // (owner's instruction, 2026-11-11).
      if (item.name === 'HR') {
        for (const sub of submenu) {
          acc.push({ name: sub.name, icon: EMPLOYEE_HR_ROW_ICONS[sub.page] || item.icon, page: sub.page });
        }
        return acc;
      }
      // One row left (Service Desk → My Tickets, Attendance → My Attendance,
      // Timesheets → My Timesheet): a flat, directly-clickable row named for
      // that page, not a folder that opens to show a single entry.
      if (submenu.length === 1) {
        acc.push({ name: submenu[0].name, icon: item.icon, page: submenu[0].page });
        return acc;
      }
      acc.push({ ...item, submenu });
      return acc;
    }

    if (Array.isArray(item.submenu)) {
      const cleaned = stripDanglingSeparators(item.submenu);
      if (cleaned.length !== item.submenu.length) item = { ...item, submenu: cleaned };
    }

    acc.push(item);
    return acc;
  }, []);

  // A band label is only meaningful when a menu follows it — hide the ones
  // whose whole domain is gated away for this role (e.g. 'Supply Chain' for
  // an employee), and any label left at the very bottom of the rail.
  // Employee-only: My Dashboard and My Details sit directly under Home.
  if (isEmployeeOnly) {
    const mine = visibleItems.filter(r => !r.divider && EMPLOYEE_HR_ROW_ICONS[r.page] && !r.submenu);
    if (mine.length) {
      const rest = visibleItems.filter(r => !mine.includes(r));
      const home = rest.findIndex(r => r.page === 'Home');
      rest.splice(home + 1, 0, ...mine);
      visibleItems.splice(0, visibleItems.length, ...rest);
    }
  }

  const navRows = visibleItems.filter((row, i) => {
    if (!row.divider) return true;
    const next = visibleItems[i + 1];
    return !!next && !next.divider;
  });

  useEffect(() => {
    if (state.openMenu) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPanelVisible(true);
      const el = menuRefs.current[state.openMenu];
      if (el) setPanelTop(el.getBoundingClientRect().top);
    } else {
      const t = setTimeout(() => setPanelVisible(false), 250);
      return () => clearTimeout(t);
    }
  }, [state.openMenu]);

  // After panelTop is applied to DOM, clamp if panel overflows viewport bottom
  useEffect(() => {
    if (!panelRef.current || !state.openMenu) return;
    const rect = panelRef.current.getBoundingClientRect();
    if (rect.bottom > window.innerHeight - 10) {
      setPanelTop(prev => Math.max(10, prev - (rect.bottom - window.innerHeight + 10)));
    }
  }, [panelTop]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    function handleClickOutside(e) {
      if (panelRef.current && !panelRef.current.contains(e.target)) {
        cancelCollapse();
        dispatch({ type: 'COLLAPSE' });
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      if (collapseTimerRef.current) clearTimeout(collapseTimerRef.current);
    };
  }, []);

  const scheduleCollapse = () => {
    collapseTimerRef.current = setTimeout(() => dispatch({ type: 'COLLAPSE' }), 200);
  };

  const cancelCollapse = () => {
    if (collapseTimerRef.current) {
      clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
  };

  const handleSidebarLeave = (e) => {
    if (e.relatedTarget instanceof Node && panelRef.current?.contains(e.relatedTarget)) {
      cancelCollapse();
      return;
    }
    scheduleCollapse();
  };

  const handlePanelLeave = (e) => {
    const sidebarEl = document.querySelector('.sidebar');
    if (sidebarEl?.contains(e.relatedTarget)) {
      cancelCollapse();
      return;
    }
    scheduleCollapse();
  };

  const sideWidth = state.expanded ? 260 : 70;

  const activeSubmenu = navRows.find(m => !m.divider && m.name === state.openMenu);

  const submenuPanel = panelVisible && (
    <div
      ref={panelRef}
      className={`submenu-panel ${state.openMenu ? 'panel--visible' : ''}`}
      style={{ left: `${sideWidth}px`, top: `${panelTop}px` }}
      onMouseEnter={cancelCollapse}
      onMouseLeave={handlePanelLeave}
    >
      {activeSubmenu && (
        <div className="submenu-header">
          <span className="submenu-header-icon">{activeSubmenu.icon || <FolderOpen size={16} />}</span>
          <span className="submenu-header-name">{activeSubmenu.label || activeSubmenu.name}</span>
        </div>
      )}
      {/* `separator` rows still group the submenu in NAV_ITEMS — they set the
          order pages appear in — but they are no longer drawn as headings. */}
      {activeSubmenu?.submenu?.filter(sub => !sub.separator).map(sub => (
        <button
          key={sub.name}
          className="nav-item"
          onClick={() => { sub.tab ? navigate(`/${sub.page}?tab=${sub.tab}`) : setPage(sub.page); dispatch({ type: 'COLLAPSE' }); }}
        >
          {sub.name}
        </button>
      ))}
    </div>
  );

  return (
    <>
      <div
        className={`sidebar ${state.expanded ? 'expanded' : ''}`}
        onMouseEnter={() => { cancelCollapse(); dispatch({ type: 'EXPAND' }); }}
        onMouseLeave={handleSidebarLeave}
      >
        <div className="sidebar-brand">
          <div className="sidebar-brand-btn">
            <Zap size={13} fill="#fff" color="#fff" />
            <span className="sidebar-brand-name">Pulse</span>
          </div>
        </div>
        <ul>
          {navRows.map(item => item.divider ? (
            <li key={`band-${item.section}`} className="sidebar-band">
              <span className="sidebar-band-rule" />
              <span className="sidebar-band-label">{item.section}</span>
            </li>
          ) : (
            <li
              key={item.name}
              ref={el => { if (el) menuRefs.current[item.name] = el; }}
              onMouseEnter={() => { item.submenu ? dispatch({ type: 'OPEN_MENU', name: item.name }) : dispatch({ type: 'COLLAPSE' }); }}
            >
              <button
                className="nav-item"
                aria-haspopup={item.submenu ? 'menu' : undefined}
                aria-expanded={item.submenu ? state.openMenu === item.name : undefined}
                onClick={() => {
                  // Touch devices fire no mouseenter, so the hover handler
                  // that opens the flyout never runs: a submenu parent was an
                  // inert row on every phone and tablet. Tapping now toggles
                  // its panel. A parent that has BOTH (Settings, Approvals) opens its
                  // panel rather than navigating: its own page is always the
                  // first row inside, so the panel loses nothing and is the
                  // only way to reach the other rows on a touch device.
                  if (item.submenu) {
                    cancelCollapse();
                    dispatch(state.openMenu === item.name
                      ? { type: 'COLLAPSE' }
                      : { type: 'OPEN_MENU', name: item.name });
                    return;
                  }
                  if (item.page) { setPage(item.page); dispatch({ type: 'COLLAPSE' }); }
                }}
              >
                <span className="icon">{item.icon || <FolderOpen size={16} />}</span>
                <span className="label">{item.label || item.name}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
      {createPortal(submenuPanel, document.body)}
    </>
  );
}
