import { lazy } from 'react';
import { Navigate, useLocation } from 'react-router-dom';

// Old page → the hub tab it became, keeping the rest of the address
// (?open=…, ?campaign=…) so deep links still land on the right record.
function HubRedirect({ to, tab, map }) {
  const { search } = useLocation();
  const sp = new URLSearchParams(search);
  const target = map ? map(sp) : { to, tab };
  if (target.tab) sp.set('tab', target.tab); else sp.delete('tab');
  const q = sp.toString();
  return <Navigate to={`${target.to}${q ? `?${q}` : ''}`} replace />;
}
const hub = (to, tab) => () => <HubRedirect to={to} tab={tab} />;

export const ROUTES = {
  // ── Core pages ────────────────────────────────────────────────────────────
  Home:                  { component: lazy(() => import('@/pages/Home')),                props: ctx => ({ setPage: ctx.setPage }) },
  AdminDashboard:        { component: lazy(() => import('@/pages/AdminDashboard')),      props: ctx => ({ setPage: ctx.setPage }) },
  EmployeeDashboard:     { component: lazy(() => import('@/pages/EmployeeDashboard')),   props: ctx => ({ setPage: ctx.setPage }) },
  // HR > Self Service > My Details: View Employee on the caller's OWN record in
  // self view (read-only) with "Request change" → a Record correction ticket.
  MyEmployeeRecord:      { component: lazy(() => import('@/pages/MyEmployeeRecord')), props: ctx => ({ setPage: ctx.setPage }) },
  // Retired 2026-11-25 (Timesheet audit): repeated My Timesheet / My Dashboard
  // and its "missed timesheet days" no longer apply to a self-filling week.
  // Old links land on My Dashboard, like EmployeeSelfService below.
  MyAnalytics:           { component: () => <Navigate to="/EmployeeDashboard" replace /> },
  ExecutiveDashboard:    { component: lazy(() => import('@/pages/ExecutiveDashboard')),  props: ctx => ({ setPage: ctx.setPage }) },
  HRDashboard:           { component: lazy(() => import('@/pages/HRDashboard')),         props: ctx => ({ setPage: ctx.setPage }) },
  Unauthorized:          { component: lazy(() => import('@/pages/Unauthorized')),         props: ctx => ({ setPage: ctx.setPage }) },

  // ── Account / Profile ─────────────────────────────────────────────────────
  ProfileSettings:  { component: lazy(() => import('@/features/account/pages/ProfileSettings')) },
  UserPreferences:  { component: lazy(() => import('@/features/account/pages/UserPreferences')) },

  // ── Admin ─────────────────────────────────────────────────────────────────
  // Hub pages — merged submenus
  AccessControl:            { component: lazy(() => import('@/features/admin/pages/AccessControl')),            props: ctx => ({ setPage: ctx.setPage }) },
  SetupCenter:              { component: lazy(() => import('@/features/admin/pages/SetupCenter')),              props: ctx => ({ setPage: ctx.setPage }) },

  // Phase 35 — Enterprise Productization
  SystemSettings:           { component: lazy(() => import('@/features/admin/pages/SystemSettings')) },
  AttendanceSetupWizard:    { component: lazy(() => import('@/features/admin/pages/AttendanceSetupWizard')), props: ctx => ({ setPage: ctx.setPage }) },
  InventorySetupWizard:     { component: lazy(() => import('@/features/admin/pages/InventorySetupWizard')), props: ctx => ({ setPage: ctx.setPage }) },
  EngineeringSetupWizard:   { component: lazy(() => import('@/features/admin/pages/EngineeringSetupWizard')), props: ctx => ({ setPage: ctx.setPage }) },
  // Payroll is configured in one place. Old links land there.
  PayrollSetupWizard:       { component: () => <Navigate to="/PayrollCenter?tab=settings" replace /> },
  APIDocumentation:      { component: lazy(() => import('@/features/admin/pages/APIDocumentation')) },
  ApproverSetup:         { component: lazy(() => import('@/features/admin/pages/ApproverSetup')), props: ctx => ({ setPage: ctx.setPage }) },
  AssetMaintenance:      { component: lazy(() => import('@/features/admin/pages/AssetMaintenance')) },
  BrandVault:            { component: lazy(() => import('@/features/admin/pages/BrandVault')) },
  DatabaseTest:          { component: lazy(() => import('@/features/admin/pages/DatabaseTest')) },
  DocumentSetup:         { component: lazy(() => import('@/features/admin/pages/DocumentSetup')) },
  IntegrationsHub:       { component: lazy(() => import('@/features/admin/pages/IntegrationsHub')), props: ctx => ({ setPage: ctx.setPage }) },
  OrderPolicy:           { component: lazy(() => import('@/features/admin/pages/OrderPolicy')) },
  ProductSetup:          { component: lazy(() => import('@/features/admin/pages/ProductSetup')) },
  RolesSetup:            { component: lazy(() => import('@/features/admin/pages/RolesSetup')) },
  SecurityCenter:        { component: lazy(() => import('@/features/admin/pages/SecurityCenter')) },
  SettingsCenter:        { component: lazy(() => import('@/features/admin/pages/SettingsCenter')), props: ctx => ({ setPage: ctx.setPage }) },
  SetupNotifications:    { component: lazy(() => import('@/features/admin/pages/SetupNotifications')) },
  MasterSetup:           { component: lazy(() => import('@/features/admin/views/SettingsMasterSetup')), props: ctx => ({ setPage: ctx.setPage, urlParams: ctx.urlParams }) },
  SetupWizard:           { component: lazy(() => import('@/features/settings/pages/SetupWizard')),     props: ctx => ({ setPage: ctx.setPage }) },
  SetupDashboard:        { component: lazy(() => import('@/features/settings/pages/SetupDashboard')),  props: ctx => ({ setPage: ctx.setPage }) },
  MasterConfig:          { component: lazy(() => import('@/features/admin/pages/MasterConfig')) },
  SystemHealth:          { component: lazy(() => import('@/features/admin/pages/SystemHealth')) },
  TallyIntegration:      { component: lazy(() => import('@/features/admin/pages/TallyIntegration')) },
  UserSetup:             { component: lazy(() => import('@/features/admin/pages/UserSetup')) },
  WorkflowBuilder:       { component: lazy(() => import('@/features/admin/pages/WorkflowBuilder')), props: ctx => ({ setPage: ctx.setPage }) },
  // Who approves what (approval engine steps). Was Workflow Center → Configuration (15 Dec 26).
  ApprovalWorkflows:     { component: lazy(() => import('@/features/admin/pages/ApprovalWorkflows')), props: ctx => ({ setPage: ctx.setPage }) },

  // NOTE: nine of these carry NO `module` on purpose. A hub must be no
  // stricter than the pages it absorbs, and those nine each hold at least one
  // child that was routed without a module gate — EmployeeRecords with
  // module:'hr' locked an employee out of Documents/Assets/Policies/Downloads,
  // all four of which they could open individually (caught in the browser
  // pass, not by any unit test). TabHub applies each TAB's own module gate,
  // so the per-page protection is unchanged.
  // ── IA consolidation hubs (2026-09-16) ─────────────────────────
  // Tabbed hub pages that collapsed ~136 sidebar rows into 34 destinations.
  // Registered manually (rather than left to autoRouter) so each carries its
  // module key: an auto-discovered route has `route.module` undefined, and
  // Layout.jsx's module gate would then never fire for the hub, leaving it
  // open by direct URL to any role outside ROLE_SECTION_ALLOWLIST.
  StockControl:             { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/StockControl')), props: ctx => ({ setPage: ctx.setPage }) },
  InventoryPlanning:        { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/InventoryPlanning')), props: ctx => ({ setPage: ctx.setPage }) },
  WarehouseCenter:          { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/WarehouseCenter')), props: ctx => ({ setPage: ctx.setPage }) },
  InventoryDashboardHub:    { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/InventoryDashboardHub')), props: ctx => ({ setPage: ctx.setPage }) },
  StockTransfers:           { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/StockTransfers')), props: ctx => ({ setPage: ctx.setPage }) },
  LogisticsCenter:          { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/LogisticsCenter')), props: ctx => ({ setPage: ctx.setPage }) },
  InventoryInsights:        { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/InventoryInsights')), props: ctx => ({ setPage: ctx.setPage }) },
  ServiceFieldCenter:       { component: lazy(() => import('@/features/servicedesk/pages/ServiceFieldCenter')), props: ctx => ({ setPage: ctx.setPage }) },
  ServiceCustomerCenter:    { component: lazy(() => import('@/features/servicedesk/pages/ServiceCustomerCenter')), props: ctx => ({ setPage: ctx.setPage }) },
  ServiceCatalogCenter:     { component: lazy(() => import('@/features/servicedesk/pages/ServiceCatalogCenter')), props: ctx => ({ setPage: ctx.setPage }) },
  CompanySetup:             { component: lazy(() => import('@/features/admin/pages/CompanySetup')), props: ctx => ({ setPage: ctx.setPage }) },
  MasterDataCenter:         { component: lazy(() => import('@/features/admin/pages/MasterDataCenter')), props: ctx => ({ setPage: ctx.setPage }) },
  PlatformCenter:           { component: lazy(() => import('@/features/admin/pages/PlatformCenter')), props: ctx => ({ setPage: ctx.setPage }) },
  // Owner's review of company e-mail IDs — super admin only (SUPER_ADMIN_ONLY_PAGES), 8 Dec 26.
  MailReview:               { component: lazy(() => import('@/features/admin/pages/MailReview')) },
  MyTravel:                 { component: lazy(() => import('@/features/travel/pages/MyTravel')), props: ctx => ({ setPage: ctx.setPage }) },
  TravelExpenseCenter:      { component: lazy(() => import('@/features/travel/pages/TravelExpenseCenter')), props: ctx => ({ setPage: ctx.setPage }) },
  TravelVisits:             { component: lazy(() => import('@/features/travel/pages/TravelVisits')), props: ctx => ({ setPage: ctx.setPage }) },
  TravelInsights:           { component: lazy(() => import('@/features/travel/pages/TravelInsights')), props: ctx => ({ setPage: ctx.setPage }) },
  CRMCustomers:             { component: lazy(() => import('@/features/crm/pages/CRMCustomers')), props: ctx => ({ setPage: ctx.setPage }) },
  // CRM → Analysis held one tab (Won/Lost deals); it is Opportunities → Closed since 8 Dec 26.
  CRMInsights:              { component: hub('/Opportunities', 'closed') },
  SalesEnablement:          { component: lazy(() => import('@/features/sales/pages/SalesEnablement')), props: ctx => ({ setPage: ctx.setPage }) },
  SalesPerformance:         { component: lazy(() => import('@/features/sales/pages/SalesPerformance')), props: ctx => ({ setPage: ctx.setPage }) },
  FinanceAccounting:        { module: 'finance', component: lazy(() => import('@/features/finance/pages/FinanceAccounting')), props: ctx => ({ setPage: ctx.setPage }) },
  EmployeeRecords:          { component: lazy(() => import('@/features/hr/pages/EmployeeRecords')), props: ctx => ({ setPage: ctx.setPage }) },
  ExitCenter:               { module: 'exit', component: lazy(() => import('@/features/hr/pages/ExitCenter')), props: ctx => ({ setPage: ctx.setPage }) },
  InterviewCenter:          { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/InterviewCenter')), props: ctx => ({ setPage: ctx.setPage }) },
  HiringAdmin:              { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/HiringAdmin')), props: ctx => ({ setPage: ctx.setPage }) },
  OnboardingCenter:         { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/OnboardingCenter')), props: ctx => ({ setPage: ctx.setPage }) },
  ProductionPlanningHub:    { module: 'production', component: lazy(() => import('@/features/production/pages/ProductionPlanningHub')), props: ctx => ({ setPage: ctx.setPage }) },
  // 12 Dec 26: Batch Genealogy + Component Traceability became the two tabs of one Traceability row.
  TraceabilityHub:          { module: 'production', component: lazy(() => import('@/features/production/pages/TraceabilityHub')), props: ctx => ({ setPage: ctx.setPage }) },
  BOMCenter:                { component: lazy(() => import('@/features/production/pages/BOMCenter')), props: ctx => ({ setPage: ctx.setPage }) },
  ProjectBoards:            { module: 'projects', component: lazy(() => import('@/features/projects/pages/ProjectBoards')), props: ctx => ({ setPage: ctx.setPage }) },
  AttendanceConfig:         { component: lazy(() => import('@/features/attendance/pages/AttendanceConfig')), props: ctx => ({ setPage: ctx.setPage }) },
  AttendanceApprovals:      { module: 'attendance', component: lazy(() => import('@/features/attendance/pages/AttendanceApprovals')), props: ctx => ({ setPage: ctx.setPage }) },
  SourcingCenter:           { component: lazy(() => import('@/features/procurement/pages/SourcingCenter')), props: ctx => ({ setPage: ctx.setPage }) },
  PerformanceManage:        { module: 'performance', component: lazy(() => import('@/features/performance/pages/PerformanceManage')), props: ctx => ({ setPage: ctx.setPage }) },
  TalentDecisions:          { module: 'performance', component: lazy(() => import('@/features/performance/pages/TalentDecisions')), props: ctx => ({ setPage: ctx.setPage }) },
  PerformanceInsights:      { component: lazy(() => import('@/features/performance/pages/PerformanceInsights')), props: ctx => ({ setPage: ctx.setPage }) },

  // ── AI ────────────────────────────────────────────────────────────────────
  ERPIntelligence:       { component: lazy(() => import('@/features/ai/pages/ERPIntelligence')), props: ctx => ({ setPage: ctx.setPage }) },

  // ── Analytics ────────────────────────────────────────────────────────────
  // The single executive hub. `CeoDashboard` was retired 2026-08-17 once this page
  // reached feature parity with it — see manual §108/§108.1/§108.2.
  CEOIntelligenceDashboard: { component: lazy(() => import('@/features/analytics/pages/CEOIntelligenceDashboard')), props: ctx => ({ setPage: ctx.setPage }) },
  // Self-service authoring over the metric registry. The backend for this
  // existed as four CRUD routes behind a 501 with no table and no callers; the
  // page was the missing half. See shared/metricRegistry.js.
  DashboardBuilder:         { component: lazy(() => import('@/features/analytics/pages/DashboardBuilder')) },
  PowerQualityAnalytics:    { module: 'engineering', component: lazy(() => import('@/features/engineering/pages/PowerQualityAnalytics')) },

  // ── Documents ────────────────────────────────────────────────────────────
  // e-Signatures (rebuilt 26 Nov 26). The NativeSignature alias was a second
  // door onto this page and is gone; other pages open it with
  // setPage('DocumentSigning', { prefill | open }) to send a linked record.
  DocumentSigning:       { component: lazy(() => import('@/features/documents/pages/DocumentSigning')), props: ctx => ({ setPage: ctx.setPage, pageParams: ctx.pageParams }) },
  DocumentMaster:        { component: lazy(() => import('@/features/documents/pages/DocumentMaster')), props: ctx => ({ setPage: ctx.setPage, pageParams: ctx.pageParams }) },
  // Every login's own saved signature + what is waiting for them (PERSONAL_PAGES).
  MySignature:           { component: lazy(() => import('@/features/documents/pages/MySignature')), props: ctx => ({ setPage: ctx.setPage }) },
  QRCodeStudio:          { component: lazy(() => import('@/features/tools/pages/QRCodeStudio')) },

  // ── Approvals / Notifications ────────────────────────────────────────────
  // One page, three tabs (My Pending Approvals / My Requests / Approval
  // History). Every role may open it (PERSONAL_PAGES): the approver tabs only
  // appear for people who approve something, and every decision runs the
  // originating module's own endpoint. `MyRequests` is kept as a page key —
  // the account menu, notifications and old links use it — and opens the same
  // page on the My Requests tab.
  ApprovalCenter:        { component: lazy(() => import('@/features/approvals/pages/ApprovalCenter')) },
  MyRequests:            { component: lazy(() => import('@/features/approvals/pages/ApprovalCenter')), props: () => ({ initialTab: 'my-requests' }) },
  NotificationCenter:    { component: lazy(() => import('@/features/notifications/pages/NotificationCenter')) },

  // ── Employees ────────────────────────────────────────────────────────────
  // module: 'employees' to match EmployeesData below. Without it Layout.jsx's
  // `if (route.module)` gate never fires for this page, so a role inside the
  // People section allowlist but holding no employees:view grant could open
  // the dashboard — including its headcount, department and salary-adjacent
  // breakdowns — while being correctly blocked from the list it links to.
  EmployeesDashboard:    { module: 'employees', component: lazy(() => import('@/features/employees/pages/EmployeesDashboard')), props: ctx => ({ setPage: ctx.setPage, setSelectedEmployee: ctx.setSelectedEmployee }) },
  EmployeesData:         { module: 'employees', component: lazy(() => import('@/features/employees/pages/EmployeesData')),      props: ctx => ({ setPage: ctx.setPage, setSelectedEmployee: ctx.setSelectedEmployee }) },
  ExEmployees:           { module: 'employees', component: lazy(() => import('@/features/employees/pages/ExEmployees')),        props: ctx => ({ setPage: ctx.setPage, setSelectedEmployee: ctx.setSelectedEmployee }) },
  EmployeeProfile:       { module: 'employees', component: lazy(() => import('@/features/employees/pages/EmployeeProfile')),    props: ctx => ({ employee: ctx.selectedEmployee, setPage: ctx.setPage, setSelectedEmployee: ctx.setSelectedEmployee, urlParams: ctx.urlParams }) },
  // ── Background Verification ───────────────────────────────────────────────
  // `module: 'bgv'` deliberately, NOT 'employees'. Layout.jsx's route gate is
  // `hasPermission(route.module, 'view')`, so gating these on 'employees' would
  // open them to every role that can see the employee register — an `employee`
  // and a `manager` both hold employees:can_view. BGV holds criminal-record and
  // reference-check findings; its own permission row is the whole point.
  //
  // ⚠ Registered by hand even though autoRouter would discover both files.
  // AUTO_ROUTES infers `module` from FOLDER_CONFIG, which maps this folder to
  // 'employees' — i.e. auto-discovery would silently apply the WRONG (looser)
  // gate. A manual entry wins because MERGED_ROUTES spreads it last.
  BackgroundVerification: { module: 'bgv', component: lazy(() => import('@/features/employees/pages/BackgroundVerification')), props: ctx => ({ setPage: ctx.setPage, urlParams: ctx.urlParams }) },
  EmployeeBGV:            { module: 'bgv', component: lazy(() => import('@/features/employees/pages/EmployeeBGV')),            props: ctx => ({ setPage: ctx.setPage, urlParams: ctx.urlParams, employee: ctx.selectedEmployee }) },
  EmployeeMasters:       { module: 'employees', component: lazy(() => import('@/features/employees/pages/EmployeeMasters')), props: ctx => ({ setPage: ctx.setPage, urlParams: ctx.urlParams }) },
  AddEmployee:           { module: 'employees', component: lazy(() => import('@/features/employees/pages/AddEmployee')),        props: ctx => ({ setPage: ctx.setPage, employee: null, setSelectedEmployee: ctx.setSelectedEmployee, urlParams: ctx.urlParams }) },  // always a NEW hire — editing goes through EditEmployee, which loads the full record; ?fromIntern=<id> = Convert to Employee
  EditEmployee:          { module: 'employees', component: lazy(() => import('@/features/employees/pages/EditEmployee')),       props: ctx => ({ employee: ctx.selectedEmployee, setPage: ctx.setPage, setSelectedEmployee: ctx.setSelectedEmployee }) },

  // ── Internships ─────────────────────────────────────────────────────────
  // A separate workforce population (own table, INTxxx codes). `module:
  // 'internships'` — NOT 'employees', which `employee` and `manager` both hold:
  // gating on it would open every intern's personal data to them. Registered by
  // hand so the gate is explicit rather than inferred from the folder. The
  // selected intern travels as `?id=` in the URL, so View/Edit survive refresh.
  Internships:           { module: 'internships', component: lazy(() => import('@/features/internships/pages/Internships')), props: ctx => ({ setPage: ctx.setPage, urlParams: ctx.urlParams }) },
  AddIntern:             { module: 'internships', component: lazy(() => import('@/features/internships/pages/AddIntern')),   props: ctx => ({ setPage: ctx.setPage }) },
  EditIntern:            { module: 'internships', component: lazy(() => import('@/features/internships/pages/EditIntern')),  props: ctx => ({ setPage: ctx.setPage, urlParams: ctx.urlParams }) },
  ViewIntern:            { module: 'internships', component: lazy(() => import('@/features/internships/pages/ViewIntern')),  props: ctx => ({ setPage: ctx.setPage, urlParams: ctx.urlParams }) },
  // The MENTOR's page. Deliberately NO `module`: a mentor holds no internships
  // permission and must not be given one. The API decides access by identity
  // (the intern's current mentor), and the page shows a non-mentor a notice, no
  // data. Listed in PERSONAL_PAGES so a mentor in ANY role can open it; the menu
  // entry is `mentorOnly` (see NAV_ITEMS).
  MyInternEvaluations:   { component: lazy(() => import('@/features/internships/pages/MyInternEvaluations')) },
  // Department heads' probation reviews. Registered manually WITHOUT a module so
  // the auto-router's folder default (features/hr → module 'hr') cannot apply:
  // department heads hold no hr permission and must still reach it. The entry
  // is `probationReviewerOnly` (see NAV_ITEMS); the API decides what is shown.
  MyProbationReviews:    { component: lazy(() => import('@/features/hr/pages/MyProbationReviews')) },
  // Interviewer self-service (2026-11-17): no `module` on purpose — interviewers
  // usually hold no Recruitment access; /my-interviews returns only the caller's
  // own interviews. In PERSONAL_PAGES; reached from the bell and Home's approvals card.
  MyInterviews:          { component: lazy(() => import('@/features/recruitment/pages/MyInterviews')) },
  // Open to every role (PERSONAL_PAGES, no module): the bell's destination for
  // an announcement. The API returns only what is addressed to the caller.
  MyAnnouncements:       { component: lazy(() => import('@/features/hr/pages/MyAnnouncements')) },

  // ── HR ────────────────────────────────────────────────────────────────────
  // Hub pages — merged submenus
  // PC-01 closure: the payroll pages are payroll:view, as their APIs are (Form 24Q:
  // payroll_tds_extract:export). Layout refuses the URL and Sidebar drops the row.
  PayrollCenter:            { module: 'payroll', component: lazy(() => import('@/features/hr/pages/PayrollCenter')),              props: ctx => ({ setPage: ctx.setPage }) },
  SuccessionCenter:         { module: 'succession', component: lazy(() => import('@/features/hr/pages/SuccessionCenter')) },

  PayrollSettings:       { module: 'payroll', component: lazy(() => import('@/features/hr/pages/PayrollSettings')),           props: ctx => ({ setPage: ctx.setPage }) },
  PayrollForm16:         { module: 'payroll', component: lazy(() => import('@/features/hr/pages/PayrollForm16')),              props: ctx => ({ setPage: ctx.setPage }) },
  PayrollForm24Q:        { module: 'payroll_tds_extract', moduleActions: ['export'], component: lazy(() => import('@/features/hr/pages/PayrollForm24Q')),             props: ctx => ({ setPage: ctx.setPage }) },
  Announcements:         { component: lazy(() => import('@/features/hr/pages/Announcements')) },
  // Gate Pass & Visitors (§272): the register is gated on the gate_access
  // module; My Gate Passes is every employee's own (the server scopes it). The
  // old BiometricAccess key redirects, so bookmarks and Page Access grants
  // still resolve; its attendance import is Attendance → Punch Import now.
  GatePassVisitors:      { module: 'gate_access', component: lazy(() => import('@/features/hr/pages/GatePassVisitors')) },
  MyGatePasses:          { component: lazy(() => import('@/features/hr/pages/MyGatePasses')), props: ctx => ({ setPage: ctx.setPage }) },
  BiometricAccess:       { module: 'gate_access', component: () => <Navigate to="/GatePassVisitors" replace /> },
  // attendance:edit — the import and sync write punches (biometric.routes.js).
  PunchImport:           { module: 'attendance', moduleActions: ['edit'], component: lazy(() => import('@/features/attendance/pages/PunchImport')) },
  Downloads:             { component: lazy(() => import('@/features/hr/pages/Downloads')) },
  EmployeeDirectory:     { component: lazy(() => import('@/features/hr/pages/EmployeeDirectory')) },
  // The HR register across employees (§207). Everyone's OWN documents live in
  // Self Service → Document Vault, so the register is for employee_documents
  // holders only — the gate also hides the Employee Records tab (TabHub).
  // Employee Documents register removed 11 Nov 26 — documents live on Add Employee.
  EmployeeDocuments:     { component: () => <Navigate to="/EmployeeRecords" replace />, module: 'employee_documents' },
  // Employee Self-Service was removed (owner decision 2026-11-11): IT
  // declarations are entered by Finance (Payroll Center → Tax & Statutory → IT
  // declarations), documents and profile changes by HR, expense claims stay in
  // Travel Desk → Expense Claims. Old links land on My Dashboard.
  EmployeeSelfService:   { component: () => <Navigate to="/EmployeeDashboard" replace /> },
  // Reviewer side of Self-Service IT declarations (§203); the matrix grant decides.
  ITDeclarationReview:   { component: lazy(() => import('@/features/hr/pages/ITDeclarationReview')), module: 'it_declarations' },
  // Checker side of the bank-detail maker-checker (§204); the matrix grant decides.
  // §266: no separate page — a waiting change is decided on Edit Employee or in the Approval Center.
  BankChangeApprovals:   { component: () => <Navigate to="/ApprovalCenter" replace /> },
  // F&F review / approve / pay (HR audit 2026-11-16). Opened from the Approval
  // Center and Exit Management; not a menu row. fnf:view — Finance holds it.
  // Finance's view of intern stipends (HR audit 2026-11-16); HR uses Internships → Stipends.
  InternStipends:        { module: 'payroll_payment', moduleActions: ['approve'], component: lazy(() => import('@/features/internships/pages/InternStipends')) },
  SettlementReview:      { module: 'fnf', component: lazy(() => import('@/features/hr/pages/SettlementReview')), props: ctx => ({ setPage: ctx.setPage }) },
  ExitManagement:        { module: 'exit', component: lazy(() => import('@/features/hr/pages/ExitManagement')), props: ctx => ({ setPage: ctx.setPage }) },
  HolidayCalendar:       { component: lazy(() => import('@/features/hr/pages/HolidayCalendar')) },
  // Learning Center (consolidated 2026-11-18): HR pages gated on the `training` module.
  LearningDevelopment:   { module: 'training', component: lazy(() => import('@/features/hr/pages/LearningDevelopment')) },
  LearningDashboard:     { module: 'training', component: lazy(() => import('@/features/hr/pages/LearningDashboard')), props: ctx => ({ setPage: ctx.setPage }) },
  CertificationManagement: { module: 'training', component: lazy(() => import('@/features/hr/pages/CertificationManagement')) },
  LearningPaths:         { module: 'training', component: lazy(() => import('@/features/hr/pages/LearningPaths')) },
  AssessmentCenter:      { module: 'training', component: lazy(() => import('@/features/hr/pages/AssessmentCenter')) },
  // Trainers is a tab of L&D Setup; the key stays so bookmarks and grants resolve.
  TrainerManagement:     { module: 'training', component: () => <Navigate to="/LNDSettings?tab=trainers" replace /> },
  TrainingReports:       { module: 'training', component: lazy(() => import('@/features/hr/pages/TrainingReports')) },
  // Skill Matrix + Competency Framework kept two skill registers; one page now.
  SkillsCompetencies:    { module: 'training', component: lazy(() => import('@/features/hr/pages/SkillsCompetencies')) },
  CompetencyFramework:   { module: 'training', component: () => <Navigate to="/SkillsCompetencies" replace /> },
  // Every employee's own learning — scoped to the caller by /my-learning.
  MyLearning:            { component: lazy(() => import('@/features/hr/pages/MyLearning')) },
  LNDSettings:           { module: 'training', component: lazy(() => import('@/features/hr/pages/LNDSettings')), props: ctx => ({ setPage: ctx.setPage }) },
  // `exit` like its hub (exit review 2026-11-17): the URL had no module gate, and the API now checks exit:view/edit too.
  Offboarding:           { module: 'exit', component: lazy(() => import('@/features/hr/pages/Offboarding')), props: ctx => ({ setPage: ctx.setPage }) },
  Payroll:               { module: 'payroll', component: lazy(() => import('@/features/hr/pages/Payroll')), props: ctx => ({ setPage: ctx.setPage }) },
  PayslipGenerator:      { module: 'payroll', component: lazy(() => import('@/features/hr/pages/PayslipGenerator')) },
  PayslipViewer:         { component: lazy(() => import('@/features/hr/pages/PayslipViewer')) },
  Policies:              { component: lazy(() => import('@/features/hr/pages/Policies')) },
  Probation:             { component: lazy(() => import('@/features/hr/pages/Probation')), props: ctx => ({ setPage: ctx.setPage }) },
  DepartmentHeads:       { component: lazy(() => import('@/features/hr/pages/DepartmentHeads')) },
  SalaryStructure:       { module: 'payroll', component: lazy(() => import('@/features/hr/pages/SalaryStructure')) },
  // The six Succession sections live only inside the Succession Center
  // (2026-11-12). Each used to be a page of its own as well, with its own
  // hero, so a bookmark opened a second copy of the same screen. Old links
  // land on the matching hub tab; succession:view still guards them.
  SuccessionPlanning:        { module: 'succession', component: () => <Navigate to="/SuccessionCenter?tab=planning" replace /> },
  LeadershipPipeline:        { module: 'succession', component: () => <Navigate to="/SuccessionCenter?tab=pipeline" replace /> },
  DevelopmentPlans:          { module: 'succession', component: () => <Navigate to="/SuccessionCenter?tab=plans" replace /> },
  EmployeeSuccessionPools:   { module: 'succession', component: () => <Navigate to="/SuccessionCenter?tab=pools" replace /> },
  SuccessionReports:         { module: 'succession', component: () => <Navigate to="/SuccessionCenter?tab=reports" replace /> },
  SuccessionSettings:        { module: 'succession', component: () => <Navigate to="/SuccessionCenter?tab=settings" replace /> },
  SkillMatrix:               { module: 'training', component: () => <Navigate to="/SkillsCompetencies" replace /> },
  // hr:view — every number on the page comes from GET /analytics/workforce, which
  // requires it. Drill-through additionally checks employees:view in the page.
  EmployeeReports:       { module: 'hr', component: lazy(() => import('@/features/hr/pages/EmployeeReports')), props: ctx => ({ setPage: ctx.setPage }) },
  HRBenchmarkingDashboard: { component: lazy(() => import('@/features/hr/pages/HRBenchmarkingDashboard')) },
  EmployeeAssets:        { component: lazy(() => import('@/features/hr/pages/EmployeeAssets')) },
  DeviceInventory:       { component: lazy(() => import('@/features/hr/pages/DeviceInventory')) },

  // ── Attendance ───────────────────────────────────────────────────────────
  // Hub page — merged report submenus
  AttendanceReportsHub:     { module: 'attendance', component: lazy(() => import('@/features/attendance/pages/AttendanceReportsHub')), props: ctx => ({ setPage: ctx.setPage }) },

  AttendanceDashboard:         { module: 'attendance', component: lazy(() => import('@/features/attendance/pages/AttendanceDashboard')) },
  TeamAttendance:              { module: 'attendance', component: lazy(() => import('@/features/attendance/pages/TeamAttendance')) },
  LateArrivals:                { module: 'attendance', component: lazy(() => import('@/features/attendance/pages/LateArrivals')) },
  // Phase 32 — Enterprise Attendance Platform
  LiveWorkforceDashboard:      { module: 'attendance', component: lazy(() => import('@/features/attendance/pages/LiveWorkforceDashboard')) },
  RegularizationApprovals:     { module: 'attendance', component: lazy(() => import('@/features/attendance/pages/RegularizationApprovals')) },
  OvertimeApprovals:           { module: 'attendance', component: lazy(() => import('@/features/attendance/pages/OvertimeApprovals')) },
  AttendanceAnalytics:         { module: 'attendance', component: lazy(() => import('@/features/attendance/pages/AttendanceAnalytics')) },
  AttendanceAuditLogs:         { module: 'attendance', component: lazy(() => import('@/features/attendance/pages/AttendanceAuditLogs')) },
  ShiftCalendar:               { module: 'attendance', component: lazy(() => import('@/features/attendance/pages/ShiftCalendar')) },
  MonthlyAttendanceReport:     { module: 'attendance', component: lazy(() => import('@/features/attendance/pages/MonthlyAttendanceReport')) },
  // Phase 33 — Enterprise Attendance Configuration + Control Center
  GeoFencing:                  { module: 'attendance', component: lazy(() => import('@/features/attendance/pages/GeoFencing')) },
  WorkCentres:                 { module: 'attendance', component: lazy(() => import('@/features/attendance/pages/WorkCentres')) },
  ContractLabour:              { module: 'attendance', component: lazy(() => import('@/features/attendance/pages/ContractLabour')) },
  PayrollSync:                 { module: 'attendance', component: lazy(() => import('@/features/attendance/pages/PayrollSync')), props: ctx => ({ setPage: ctx.setPage }) },
  AttendanceReports:           { module: 'attendance', component: lazy(() => import('@/features/attendance/pages/AttendanceReports')) },
  GeoViolationsReport:         { module: 'attendance', component: lazy(() => import('@/features/attendance/pages/GeoViolationsReport')) },
  GeneralSettings:             { module: 'attendance', component: lazy(() => import('@/features/attendance/pages/settings/GeneralSettings')) },
  ApprovalDelegation:          { module: 'attendance', component: lazy(() => import('@/features/attendance/pages/ApprovalDelegation')) },
  ShiftChangeApprovals:        { module: 'attendance', component: lazy(() => import('@/features/attendance/pages/ShiftChangeApprovals')) },

  // ── Leaves ───────────────────────────────────────────────────────────────
  ApplyLeave:            { module: 'leaves', component: lazy(() => import('@/features/leaves/pages/ApplyLeave')), props: ctx => ({ setPage: ctx.setPage }) },
  MyLeaves:              { module: 'leaves', component: lazy(() => import('@/features/leaves/pages/MyLeaves')),   props: ctx => ({ setPage: ctx.setPage }) },
  AllLeaves:             { module: 'leaves', component: lazy(() => import('@/features/leaves/pages/AllLeaves')), props: ctx => ({ setPage: ctx.setPage }) },
  LeaveSettings:         { module: 'leaves', component: lazy(() => import('@/features/leaves/pages/LeaveSettings')), props: ctx => ({ setPage: ctx.setPage }) },
  LeaveApprovals:        { module: 'leaves', component: lazy(() => import('@/features/leaves/pages/LeaveApprovals')) },
  LeaveCalendar:         { module: 'leaves', component: lazy(() => import('@/features/leaves/pages/LeaveCalendar')) },
  LeaveReports:          { module: 'leaves', component: lazy(() => import('@/features/leaves/pages/LeaveReports')) },
  // In Attendance → Approvals (owner, 2026-11-19); the /comp-off API still checks leaves permissions.
  CompOff:               { module: 'attendance', component: lazy(() => import('@/features/leaves/pages/CompOffPage')) },
  LeaveEncashment:       { module: 'leaves', component: lazy(() => import('@/features/leaves/pages/LeaveEncashmentPage')) },
  // Legacy page keys — redirect to unified LeaveApprovals with pre-selected queue
  HRApprovalLeave:       { module: 'leaves', component: lazy(() => import('@/features/leaves/pages/LeaveApprovals')), props: () => ({ initialQueue: 'hr' }) },
  ManagerApprovalLeave:  { module: 'leaves', component: lazy(() => import('@/features/leaves/pages/LeaveApprovals')), props: () => ({ initialQueue: 'manager' }) },
  L2ApprovalLeave:       { module: 'leaves', component: lazy(() => import('@/features/leaves/pages/LeaveApprovals')), props: () => ({ initialQueue: 'l2' }) },
  TeamLeaves:            { module: 'leaves', component: lazy(() => import('@/features/leaves/pages/LeaveApprovals')), props: () => ({ initialQueue: 'team' }) },

  // ── Finance ──────────────────────────────────────────────────────────────
  // Primary nav pages
  FinanceDashboardNew:   { module: 'finance', component: lazy(() => import('@/features/finance/pages/FinanceDashboard')),    props: ctx => ({ setPage: ctx.setPage }) },
  AccountingEngine:      { module: 'finance', component: lazy(() => import('@/features/finance/pages/AccountingEngine')) },
  ReceivablesPage:       { module: 'finance', component: lazy(() => import('@/features/finance/pages/ReceivablesPage')),     props: ctx => ({ setPage: ctx.setPage }) },
  PayablesPage:          { module: 'finance', component: lazy(() => import('@/features/finance/pages/PayablesPage')),        props: ctx => ({ setPage: ctx.setPage }) },
  // Payments hub (2 Dec 26): Daily Payment Request · Batches · Cheques & PDC · Cheque Print.
  PaymentBatch:          { module: 'finance', component: lazy(() => import('@/features/finance/pages/PaymentsHub')), props: ctx => ({ setPage: ctx.setPage }) },
  // A department head's own budget, read-only (2 Dec 26). No `module`: heads hold no
  // Finance rights; GET /budgets/my-department returns only their departments.
  MyDepartmentBudget:    { component: lazy(() => import('@/features/finance/pages/MyDepartmentBudget')) },
  BankCash:              { module: 'finance', component: lazy(() => import('@/features/finance/pages/BankCash')),           props: ctx => ({ setPage: ctx.setPage }) },
  DailyPaymentRequest:   { module: 'finance', component: lazy(() => import('@/features/finance/pages/DailyPaymentRequest')) },
  TaxManagement:         { module: 'finance', component: lazy(() => import('@/features/finance/pages/TaxPage')), props: ctx => ({ setPage: ctx.setPage }) },
  BudgetManagement:      { module: 'finance', component: lazy(() => import('@/features/finance/pages/BudgetManagement')) },
  FixedAssets:           { module: 'finance', component: lazy(() => import('@/features/finance/pages/FixedAssets')) },
  FinanceReports:        { module: 'finance', component: lazy(() => import('@/features/finance/pages/Reports')) },
  Parties:               { module: 'finance', component: lazy(() => import('@/features/finance/pages/Parties')),             props: ctx => ({ setPage: ctx.setPage }) },
  FinanceSettings:       { module: 'finance', component: lazy(() => import('@/features/finance/pages/FinanceSettings')),     props: ctx => ({ setPage: ctx.setPage }) },
  CostCenters:           { module: 'finance', component: lazy(() => import('@/features/finance/pages/CostCenters')),         props: ctx => ({ setPage: ctx.setPage }) },
  // Still-accessible pages (not in sidebar but reachable via direct nav / links)
  // CFO Dashboard merged into the Finance Dashboard's Executive tab (30 Nov 26).
  CFODashboard:          { module: 'finance', component: () => <Navigate to="/FinanceDashboardNew?tab=executive" replace /> },
  BankAccounts:          { module: 'finance', component: lazy(() => import('@/features/finance/pages/BankAccounts')) },
  ChartOfAccounts:       { module: 'finance', component: lazy(() => import('@/features/finance/pages/ChartOfAccounts')) },
  CustomerOutstanding:   { module: 'finance', component: lazy(() => import('@/features/finance/pages/CustomerOutstanding')) },
  // Needs setPage: its header has a "Financial Reports" button. Without the
  // prop the optional call silently no-ops and the click does nothing at all,
  // with a clean console — the page looks fine and the link is simply dead.
  ForexManagement:       { module: 'finance', component: lazy(() => import('@/features/finance/pages/ForexManagement')) },
  GSTModule:             { module: 'finance', component: lazy(() => import('@/features/finance/pages/GSTModule')) },
  InvoicesNew:           { module: 'finance', component: lazy(() => import('@/features/finance/pages/Invoices')) },
  PDCManagement:         { module: 'finance', component: lazy(() => import('@/features/finance/pages/PDCManagement')) },
  PaymentGateway:        { module: 'finance', component: lazy(() => import('@/features/finance/pages/PaymentGateway')) },
  PeriodClosing:         { module: 'finance', component: lazy(() => import('@/features/finance/pages/PeriodClosing')) },
  ReportPurchase:        { module: 'finance', component: lazy(() => import('@/features/finance/pages/ReportPurchase')) },
  SupplierBills:         { module: 'finance', component: lazy(() => import('@/features/finance/pages/SupplierBills')) },
  SupplierOutstanding:   { module: 'finance', component: lazy(() => import('@/features/finance/pages/SupplierOutstanding')) },
  TDSManagement:         { module: 'finance', component: lazy(() => import('@/features/finance/pages/TDSManagement')) },
  TCSManagement:         { module: 'finance', component: lazy(() => import('@/features/finance/pages/TCSManagement')) },
  CreditNotes:           { module: 'finance', component: lazy(() => import('@/features/finance/pages/CreditNotes')),         props: ctx => ({ setPage: ctx.setPage }) },
  DebitNotes:            { module: 'finance', component: lazy(() => import('@/features/finance/pages/DebitNotes')),          props: ctx => ({ setPage: ctx.setPage }) },
  ComplianceSettings:    { module: 'finance', component: lazy(() => import('@/features/finance/pages/ComplianceSettings')),  props: ctx => ({ setPage: ctx.setPage }) },

  // ── Complaints (IPCS) ────────────────────────────────────────────────────
  // The list + create pages were retired 2026-07-17 and are served by
  // CustomerComplaintsIPCS (registered under Service Desk below) — see
  // SERVICE_MASTER_IPCS_PLAN.md 3c.
  //
  // ComplaintDetail SURVIVES on purpose: it is the only UI for the status
  // transition machine (PUT /complaints/:id/status), the history trail and
  // comments. The IPCS grid's drawer deliberately omits status, so deleting this
  // would leave open->in_progress->resolved->closed unreachable. ReviewFeedback
  // also drills into it by id.
  ComplaintsDashboard:   { component: lazy(() => import('@/features/complaints/pages/ComplaintsDashboard')), props: ctx => ({ setPage: ctx.setPage }) },
  ComplaintDetail:       { component: lazy(() => import('@/features/complaints/pages/ComplaintDetail')),     props: ctx => ({ setPage: ctx.setPage, urlParams: ctx.urlParams }) },

  // ── Procurement ──────────────────────────────────────────────────────────
  // Hub page — merged vendor submenus
  VendorCenter:             { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/VendorCenter')), props: ctx => ({ setPage: ctx.setPage }) },

  PurchaseRequestDashboard: { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/PurchaseRequest')) },
  // PO Management retired 30 Nov 26 (it duplicated Purchase Orders: same list,
  // half the actions each). The old address stays, opening the one PO page.
  PurchaseOrderManagement:  { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/PurchaseOrders')) },
  PurchaseOrders:           { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/PurchaseOrders')) },
  GoodsReceipt:             { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/GoodsReceipt')) },
  VendorManagement:         { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/VendorManagement')) },
  Vendor360:                { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/Vendor360')) },
  PriceHistory:             { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/PriceHistory')) },
  VendorComparison:         { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/VendorComparison')) },
  // "MRP Planning" retired 30 Nov 26: its alerts + suggestions repeated Inventory
  // → Stock Control → Alerts, its EOQ calculator moved to Inventory → Planning,
  // and real MRP is Production → Planning. The old address opens Inventory Planning.
  MRPPlanning:              { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/InventoryPlanning')), props: ctx => ({ setPage: ctx.setPage }) },
  // 30 Nov 26 audit — screens for features that had an API and no page.
  SupplierReturns:          { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/SupplierReturns')) },
  LocalPurchases:           { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/LocalPurchases')) },
  SavingsRegister:          { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/SavingsRegister')) },
  ThreeWayMatch:            { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/ThreeWayMatch')) },
  RfqWorkspace:             { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/RfqWorkspace')) },
  ApprovedVendorList:       { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/ApprovedVendorList')) },
  // Merged 12 Dec 26: incoming inspection is one record in Quality → Inspection Center. Old address opens it on the Incoming tab.
  QualityInspection:        { module: 'quality', component: lazy(() => import('@/features/quality/pages/InspectionCenter')), props: ctx => ({ setPage: ctx.setPage, pageParams: ctx.pageParams, urlParams: ctx.urlParams, defaultTab: 'incoming' }) },
  // 10 Dec 26 — rate contracts (Vendor Center → Rate Contracts).
  RateContracts:            { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/RateContracts')) },
  ProcurementReports:       { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/ProcurementReports')) },
  VendorPortal:             { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/VendorPortal')) },
  // 10 Dec 26: the stand-alone scorecard duplicated Vendor 360° › Scorecard (with a
  // different formula). The old address opens Vendor Center on the 360° tab.
  VendorScorecard:          { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/VendorCenter')), props: ctx => ({ setPage: ctx.setPage, defaultTab: '360' }) },
  // Phase 49C — Vendor Registration Portal
  VendorDashboard:          { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/VendorDashboard')), props: ctx => ({ setPage: ctx.setPage }) },
  VendorApprovalQueue:      { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/VendorApprovalQueue')) },
  VendorRiskDashboard:      { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/VendorRiskDashboard')) },
  SupplierPerformanceIndex: { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/SupplierPerformanceIndex')) },
  SourcingStrategy:         { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/SourcingStrategy')) },
  RfxEvaluation:            { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/RfxEvaluation')) },
  SupplierCapacity:         { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/SupplierCapacity')) },
  VendorRegistration:       { public: true,          component: lazy(() => import('@/features/procurement/pages/VendorRegistration')) },

  // ── Inventory ────────────────────────────────────────────────────────────
  InventoryDashboard:        { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/InventoryDashboard')),        props: ctx => ({ setPage: ctx.setPage }) },
  AdvancedInventoryDashboard:{ module: 'inventory', component: lazy(() => import('@/features/inventory/pages/AdvancedInventoryDashboard')), props: ctx => ({ setPage: ctx.setPage }) },
  BatchTracking:             { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/BatchTracking')),             props: ctx => ({ setPage: ctx.setPage }) },
  InventoryIntelligence:     { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/InventoryIntelligence')) },
  InventoryReport:           { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/InventoryReport')) },
  ItemMaster:                { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/ItemMaster')),                props: ctx => ({ setPage: ctx.setPage }) },
  // Component 360 — reached by clicking a row in Item Master (/ItemDetail?id=).
  // Detail page, deliberately not in NAV_ITEMS: being a manual ROUTES key keeps
  // it out of the orphan-nav group too (see autoRouter.js).
  ItemDetail:                { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/ItemDetail')) },
  LogisticsShipping:         { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/LogisticsShipping')) },
  MaterialConsumption:       { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/MaterialConsumption')),       props: ctx => ({ setPage: ctx.setPage }) },
  // Retired 10 Dec 26: inbound quality lives in Quality -> Inspection Center. Old address opens Warehouse & Stores.
  QualityManagement:         { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/WarehouseCenter')), props: ctx => ({ setPage: ctx.setPage }) },
  StockAlertsAndSuggestions: { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/StockAlertsAndSuggestions')), props: ctx => ({ setPage: ctx.setPage }) },
  StockMovements:            { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/StockMovements')) },
  StockReservations:         { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/StockReservations')),         props: ctx => ({ setPage: ctx.setPage }) },
  StockSummary:              { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/StockSummary')) },
  StoresDashboard:           { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/StoresDashboard')),           props: ctx => ({ setPage: ctx.setPage }) },
  StoresCostAnalysis:        { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/StoresCostAnalysis')) },
  VendorPriceComparison:     { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/VendorPriceComparison')) },
  WarehouseManagement:       { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/WarehouseManagement')) },
  SerialTracking:            { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/SerialTracking')) },
  InventorySettings:         { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/InventorySettings')),  props: ctx => ({ setPage: ctx.setPage }) },
  // Supply-chain planning workspace. Every one of these drove a backend
  // capability that was built, mounted and unreachable — the forecast could not
  // be approved, the planning parameters could not be inspected, and the service
  // level nobody could see was computed on every request.
  DemandPlanning:            { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/DemandPlanning')) },
  InventoryPlanningParameters:{ module: 'inventory', component: lazy(() => import('@/features/inventory/pages/InventoryPlanningParameters')) },
  InventoryHealth:           { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/InventoryHealth')) },
  KanbanLoops:               { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/KanbanLoops')) },
  // Retired 10 Dec 26: EOQ is a column of Planning -> Parameters. Old address opens the Planning hub.
  EoqCalculator:             { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/InventoryPlanning')), props: ctx => ({ setPage: ctx.setPage }) },
  WarehouseOperations:       { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/WarehouseOperations')) },
  ServiceLevelDashboard:     { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/ServiceLevelDashboard')) },
  ReturnsRMA:                { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/ReturnsRMA')) },
  RoutePlanning:             { module: 'inventory', component: lazy(() => import('@/features/inventory/pages/RoutePlanning')) },

  // ── Production ───────────────────────────────────────────────────────────
  ProductionSettings:    { module: 'production', component: lazy(() => import('@/features/production/pages/ProductionSettings')),  props: ctx => ({ setPage: ctx.setPage }) },
  BOMBuilder:            { module: 'production', component: lazy(() => import('@/features/production/pages/BOMBuilder')),           props: ctx => ({ setPage: ctx.setPage }) },
  ProductionDashboard:   { module: 'production', component: lazy(() => import('@/features/production/pages/ProductionDashboard')),  props: ctx => ({ setPage: ctx.setPage, setSelectedProduction: ctx.setSelectedProduction }) },
  ProductionDetail:      { module: 'production', component: lazy(() => import('@/features/production/pages/ProductionDetail')),     props: ctx => ({ order: ctx.selectedProduction, setPage: ctx.setPage, initialTab: ctx.selectedProduction?._initialTab }) },
  ProductionOrders:      { module: 'production', component: lazy(() => import('@/features/production/pages/ProductionOrders')),     props: ctx => ({ setPage: ctx.setPage, setSelectedProduction: ctx.setSelectedProduction }) },
  ProductionModuleRequests: { module: 'production', component: lazy(() => import('@/features/production/pages/ProductionModuleRequests')) },
  WorkCentrePlanning:    { module: 'production', component: lazy(() => import('@/features/production/pages/WorkCentrePlanning')) },
  MRPWorkbench:          { module: 'production', component: lazy(() => import('@/features/production/pages/MRPWorkbench')) },
  CRPWorkbench:          { module: 'production', component: lazy(() => import('@/features/production/pages/CRPWorkbench')) },
  ProductionSchedule:    { module: 'production', component: lazy(() => import('@/features/production/pages/ProductionSchedule')) },
  SubcontractOrders:     { module: 'production', component: lazy(() => import('@/features/production/pages/SubcontractOrders')) },
  GenealogyTrace:        { module: 'production', component: lazy(() => import('@/features/production/pages/GenealogyTrace')) },
  ComponentTrace:        { module: 'production', component: lazy(() => import('@/features/production/pages/ComponentTrace')) },
  // Retired 12 Dec 26: BOM Modeling (phantom + co-/by-products) is the "Phantom & Outputs" tab of each BOM in BOM Builder. Old address opens BOM Management.
  BOMModeling:           { module: 'production', component: lazy(() => import('@/features/production/pages/BOMCenter')), props: ctx => ({ setPage: ctx.setPage }) },
  SOPPlanning:           { module: 'production', component: lazy(() => import('@/features/production/pages/SOPPlanning')) },
  ScenarioPlanning:      { module: 'production', component: lazy(() => import('@/features/production/pages/ScenarioPlanning')) },
  ShopFloor:             { module: 'production', component: lazy(() => import('@/features/production/pages/ShopFloor')),            props: ctx => ({ setPage: ctx.setPage, setSelectedProduction: ctx.setSelectedProduction }) },

  // ── Projects ─────────────────────────────────────────────────────────────
  // Hub pages — merged financial + lifecycle submenus
  ProjectFinancialsHub:     { module: 'projects', component: lazy(() => import('@/features/projects/pages/ProjectFinancialsHub')), props: ctx => ({ setPage: ctx.setPage }) },
  ProjectLifecycleHub:      { module: 'projects', component: lazy(() => import('@/features/projects/pages/ProjectLifecycleHub')),  props: ctx => ({ setPage: ctx.setPage, urlParams: ctx.urlParams }) },

  ProjectsDashboard:     { module: 'projects', component: lazy(() => import('@/features/projects/pages/ProjectsDashboard')),  props: ctx => ({ setPage: ctx.setPage }) },
  ProjectDetail:         { module: 'projects', component: lazy(() => import('@/features/projects/pages/ProjectDetail')),      props: ctx => ({ setPage: ctx.setPage, urlParams: ctx.urlParams }) },
  Projects:              { module: 'projects', component: lazy(() => import('@/features/projects/pages/Projects')) },
  KanbanBoard:           { module: 'projects', component: lazy(() => import('@/features/projects/pages/KanbanBoard')) },
  ProjectCosting:        { module: 'projects', component: lazy(() => import('@/features/projects/pages/ProjectCosting')) },
  ProjectProfitabilityDashboard: { module: 'projects', component: lazy(() => import('@/features/projects/pages/ProjectProfitabilityDashboard')), props: ctx => ({ setPage: ctx.setPage }) },
  Project360:            { module: 'projects', component: lazy(() => import('@/features/projects/pages/Project360')) },
  GanttChart:            { module: 'projects', component: lazy(() => import('@/features/projects/pages/GanttChart')) },
  ResourceManagement:    { module: 'projects', component: lazy(() => import('@/features/projects/pages/ResourceManagement')), props: ctx => ({ setPage: ctx.setPage }) },
  InstallationDashboard: { module: 'projects', component: lazy(() => import('@/features/projects/pages/InstallationDashboard')) },
  UploadBOM:             { module: 'production', component: lazy(() => import('@/features/production/pages/UploadBOM')) },
  ProjectSettings:       { module: 'projects', component: lazy(() => import('@/features/projects/pages/ProjectSettings')),     props: ctx => ({ setPage: ctx.setPage }) },
  ProductionDeliveryTracker: { module: 'projects', component: lazy(() => import('@/features/projects/pages/ProductionDeliveryTracker')), props: ctx => ({ setPage: ctx.setPage }) },
  ProjectPipelineBoard:  { module: 'projects', component: lazy(() => import('@/features/projects/pages/ProjectPipelineBoard')), props: ctx => ({ setPage: ctx.setPage }) },
  // Retired 15 Dec 26: it listed projects with a stage guessed from their status — the
  // Projects list and the Lifecycle Tracker show the real stage. Old links land on Projects.
  ProjectWorkflowTracker:{ module: 'projects', component: hub('/Projects') },
  IssueManagement:     { module: 'projects', component: lazy(() => import('@/features/projects/pages/IssueManagement')),     props: ctx => ({ setPage: ctx.setPage, urlParams: ctx.urlParams }) },
  // Merged 12 Dec 26: FAT / SAT records live in Quality → FAT / SAT; the project addresses open it filtered to the project.
  FATTracker:          { module: 'projects', component: lazy(() => import('@/features/quality/pages/FATManagement')),     props: ctx => ({ setPage: ctx.setPage, stage: 'FAT', projectId: ctx.urlParams?.id || ctx.pageParams?.id || sessionStorage.getItem('selectedProjectId') || undefined }) },
  SATTracker:          { module: 'projects', component: lazy(() => import('@/features/quality/pages/FATManagement')),     props: ctx => ({ setPage: ctx.setPage, stage: 'SAT', projectId: ctx.urlParams?.id || ctx.pageParams?.id || sessionStorage.getItem('selectedProjectId') || undefined }) },
  // 14 Dec 26: AMC / Warranty are Operations' registers, shown in Projects → Lifecycle
  // (filtered to the project when ?id= is given). The project-only copies were deleted.
  ProjectAMCManagement:{ module: 'projects', component: hub('/ProjectLifecycleHub', 'amc') },
  WarrantyManagement:  { module: 'projects', component: hub('/ProjectLifecycleHub', 'warranty') },
  ProjectReports:      { module: 'projects', component: lazy(() => import('@/features/projects/pages/ProjectReports')),      props: ctx => ({ setPage: ctx.setPage }) },
  ProjectEVMDashboard: { module: 'projects', component: lazy(() => import('@/features/projects/pages/ProjectEVMDashboard')),props: ctx => ({ setPage: ctx.setPage }) },
  // Margin Analysis retired 14 Dec 26 — one profit figure (the cost engine), on Profitability.
  ProjectProfitability:{ module: 'projects', component: hub('/ProjectFinancialsHub', 'profitability') },
  // Phase 46 — Project Cost Engine
  CostTransactions:        { module: 'projects', component: lazy(() => import('@/features/projects/pages/CostTransactions')),        props: ctx => ({ setPage: ctx.setPage }) },
  CostCentreTracking:      { module: 'projects', component: lazy(() => import('@/features/projects/pages/CostCentreTracking')),      props: ctx => ({ setPage: ctx.setPage }) },
  ProjectRevenueSummary:   { module: 'projects', component: lazy(() => import('@/features/projects/pages/ProjectRevenueSummary')),   props: ctx => ({ setPage: ctx.setPage }) },
  CEOCommandCenter:        { module: 'projects', component: lazy(() => import('@/features/projects/pages/CEOCommandCenter')),        props: ctx => ({ setPage: ctx.setPage }) },

  // ── Timesheets ───────────────────────────────────────────────────────────
  TimesheetSettings:     { module: 'timesheets', component: lazy(() => import('@/features/timesheets/pages/TimesheetSettings')), props: ctx => ({ setPage: ctx.setPage }) },
  MyTimesheet:           { module: 'timesheets', component: lazy(() => import('@/features/timesheets/pages/MyTimesheet')) },
  Timesheets:            { module: 'timesheets', component: lazy(() => import('@/features/timesheets/pages/Timesheets')) },
  TimesheetApprovals:    { module: 'timesheets', component: lazy(() => import('@/features/timesheets/pages/TimesheetApprovals')) },
  UtilizationReport:     { module: 'timesheets', component: lazy(() => import('@/features/timesheets/pages/UtilizationReport')) },
  WeeklyProductionReport:{ module: 'timesheets', component: lazy(() => import('@/features/timesheets/pages/WeeklyProductionReport')) },

  // ── Performance ──────────────────────────────────────────────────────────
  PerformanceDashboard:  { module: 'performance', component: lazy(() => import('@/features/performance/pages/PerformanceDashboard')) },
  PerformanceReviews:    { module: 'performance', component: lazy(() => import('@/features/performance/pages/PerformanceReviews')), props: ctx => ({ setPage: ctx.setPage }) },
  Goals:                 { module: 'performance', component: lazy(() => import('@/features/performance/pages/Goals')) },
  TeamPerformance:       { module: 'performance', component: lazy(() => import('@/features/performance/pages/TeamPerformance')) },
  // OKRs retired 2026-11-25: Goals & KPIs is the one goal system. Old links land there.
  OKRManagement:         { module: 'performance', component: () => <Navigate to="/Goals" replace /> },
  KRAManagement:         { module: 'performance', component: lazy(() => import('@/features/performance/pages/KRAManagement')) },
  ReviewCycleManager:    { module: 'performance', component: lazy(() => import('@/features/performance/pages/ReviewCycleManager')) },
  Feedback360:           { module: 'performance', component: lazy(() => import('@/features/performance/pages/Feedback360')) },
  CalibrationCenter:     { module: 'performance', component: lazy(() => import('@/features/performance/pages/CalibrationCenter')) },
  FinalApproval:         { module: 'performance', component: lazy(() => import('@/features/performance/pages/FinalApproval')) },
  IncrementPlanning:     { module: 'performance', component: lazy(() => import('@/features/performance/pages/IncrementPlanning')) },
  IncrementDashboard:    { module: 'performance', component: lazy(() => import('@/features/performance/pages/IncrementDashboard')) },
  PromotionPlanning:     { module: 'performance', component: lazy(() => import('@/features/performance/pages/PromotionPlanning')) },
  PerformanceReports:    { module: 'performance', component: lazy(() => import('@/features/performance/pages/PerformanceReports')) },

  // ── CRM ──────────────────────────────────────────────────────────────────
  SalesDashboard:        { component: lazy(() => import('@/features/crm/pages/SalesDashboard')), props: ctx => ({ setPage: ctx.setPage }) },
  Leads:                 { component: lazy(() => import('@/features/crm/pages/Leads')), props: ctx => ({ setPage: ctx.setPage }) },
  Accounts:              { component: lazy(() => import('@/features/crm/pages/Accounts')) },
  // Account Detail repeated Customer 360 (6 of its 8 tabs); its Account team and Hierarchy moved into
  // Customer 360 on 8 Dec 26. Old links /AccountDetail?id=<account> land on that customer's 360.
  AccountDetail:         { component: lazy(() => import('@/features/crm/components/AccountDetailRedirect')) },
  Proposals:             { component: lazy(() => import('@/features/crm/pages/Proposals')), props: ctx => ({ setPage: ctx.setPage }) },
  Contacts:              { component: lazy(() => import('@/features/crm/pages/Contacts')) },
  Opportunities:         { component: lazy(() => import('@/features/crm/pages/Opportunities')), props: ctx => ({ setPage: ctx.setPage }) },
  OpportunitiesKanban:   { component: lazy(() => import('@/features/crm/pages/OpportunitiesKanban')), props: ctx => ({ setPage: ctx.setPage }) },
  // MODULE_REGISTRY has offered crm.pursuits -> 'Pursuits' while this key was
  // missing, so the CRM > Pursuits menu item resolved to nothing. The page has
  // existed all along at features/crm/pages/Pursuits.jsx. Distinct from
  // marketing's PursuitList below — different module, different page.
  Pursuits:              { component: lazy(() => import('@/features/crm/pages/Pursuits')) },
  CRMEmail:              { component: lazy(() => import('@/features/crm/pages/CRMEmail')) },
  Customer360:           { component: lazy(() => import('@/features/crm/pages/Customer360')) },
  PipelineAutomation:    { component: lazy(() => import('@/features/crm/pages/PipelineAutomation')) },
  CRMSettings:           { component: lazy(() => import('@/features/crm/pages/CRMSettings')), props: ctx => ({ setPage: ctx.setPage }) },
  CRMActivities:         { component: lazy(() => import('@/features/crm/pages/CRMActivities')) },
  // Merged into the CRM Dashboard (7 Dec 26): same KPIs, pipeline and lead charts; its
  // unique parts (source, loss reasons, win rate, exports) moved there. Old links land on it.
  CRMReports:            { component: () => <Navigate to="/SalesDashboard" replace /> },
  // Tabs of Marketing → Journeys & Forms (8 Dec 26) — old links land on the tab.
  WebLeadForms:          { component: hub('/LeadCapture', 'forms') },
  MarketingJourneys:     { component: hub('/LeadCapture', 'journeys') },
  LeadCapture:           { component: lazy(() => import('@/features/marketing/pages/LeadCapture')), props: ctx => ({ setPage: ctx.setPage }) },
  WonLostLeads:          { component: lazy(() => import('@/features/crm/pages/WonLostLeads')) },
  CustomerHealthDashboard: { component: lazy(() => import('@/features/crm/pages/CustomerHealthDashboard')), props: ctx => ({ setPage: ctx.setPage }) },
  MarketingSettings:     { component: lazy(() => import('@/features/marketing/pages/MarketingSettings')),   props: ctx => ({ setPage: ctx.setPage }) },
  ProcurementSettings:   { module: 'procurement', component: lazy(() => import('@/features/procurement/pages/ProcurementSettings')), props: ctx => ({ setPage: ctx.setPage }) },
  PerformanceSettings:   { component: lazy(() => import('@/features/performance/pages/PerformanceSettings')), props: ctx => ({ setPage: ctx.setPage }) },

  // ── Sales ─────────────────────────────────────────────────────────────────
  // Hub pages — merged intelligence + market submenus
  SalesIntelligence:        { component: lazy(() => import('@/features/sales/pages/SalesIntelligence')) },
  SalesMarket:              { component: lazy(() => import('@/features/sales/pages/SalesMarket')) },

  Quotations:            { component: lazy(() => import('@/features/sales/pages/Quotations')),    props: ctx => ({ setPage: ctx.setPage }) },
  SalesSettings:         { component: lazy(() => import('@/features/sales/pages/SalesSettings')),          props: ctx => ({ setPage: ctx.setPage }) },
  SalesOrders:           { component: lazy(() => import('@/features/sales/pages/SalesOrders')) },
  SalesTargets:          { component: lazy(() => import('@/features/sales/pages/SalesTargets')) },
  SalesConversionAnalytics: { component: lazy(() => import('@/features/sales/pages/SalesConversionAnalytics')) },
  SalesCommandCenter:    { component: lazy(() => import('@/features/sales/pages/SalesCommandCenter')) },
  SalesForecasts:        { component: lazy(() => import('@/features/sales/pages/SalesForecasts')) },
  ForecastCommit:        { component: lazy(() => import('@/features/sales/pages/ForecastCommit')) },
  DealRegistrations:     { component: lazy(() => import('@/features/sales/pages/DealRegistrations')) },
  SalesPlaybooks:        { component: lazy(() => import('@/features/sales/pages/SalesPlaybooks')),  props: ctx => ({ setPage: ctx.setPage }) },
  PlaybookDetail:        { component: lazy(() => import('@/features/sales/pages/PlaybookDetail')),   props: ctx => ({ setPage: ctx.setPage, urlParams: ctx.urlParams }) },
  SalesCalendar:         { component: lazy(() => import('@/features/sales/pages/SalesCalendar')) },
  SalesDocuments:        { component: lazy(() => import('@/features/sales/pages/SalesDocuments')) },
  Subscriptions:         { component: lazy(() => import('@/features/sales/pages/Subscriptions')) },
  SalesPartners:         { component: lazy(() => import('@/features/sales/pages/SalesPartners')) },
  Territories:           { component: lazy(() => import('@/features/sales/pages/Territories')) },
  Competitors:           { component: lazy(() => import('@/features/sales/pages/Competitors')) },
  CommissionManagement:  { component: lazy(() => import('@/features/sales/pages/CommissionManagement')) },
  FulfilmentTracking:    { component: lazy(() => import('@/features/sales/pages/FulfilmentTracking')) },
  PricingEngine:         { component: lazy(() => import('@/features/sales/pages/PricingEngine')) },

  // ── Marketing ────────────────────────────────────────────────────────────
  // Marketing → 6 rows (8 Dec 26): Dashboard · Campaigns · Target Accounts ·
  // Journeys & Forms · Team Work · Settings. The Analytics row is gone — Campaign
  // Analytics is Campaigns → Results, User Performance is Dashboard → Team
  // Performance. Old addresses land on the tab.
  MarketingAnalytics:    { component: () => <HubRedirect map={sp => (
    sp.get('tab') === 'performance' ? { to: '/MarketingDashboard', tab: 'performance' }
      : sp.get('tab') === 'won-lost' ? { to: '/Opportunities', tab: 'closed' }
        : { to: '/Campaigns', tab: 'results' })} /> },
  Campaigns:             { component: lazy(() => import('@/features/marketing/pages/Campaigns')), props: ctx => ({ setPage: ctx.setPage }) },
  CampaignAnalytics:     { component: hub('/Campaigns', 'results') },
  MarketingDashboard:    { component: lazy(() => import('@/features/marketing/pages/MarketingDashboard')), props: ctx => ({ setPage: ctx.setPage }) },
  UserPerformance:       { component: hub('/MarketingDashboard', 'performance') },
  MarketingTeamWork:     { component: lazy(() => import('@/features/marketing/pages/MarketingTeamWork')), props: ctx => ({ setPage: ctx.setPage }) },
  AssignTasks:           { component: hub('/MarketingTeamWork', 'tasks') },
  DeliveryTracker:       { component: hub('/MarketingTeamWork', 'deliverables') },
  TimesheetEntry:        { component: hub('/MarketingTeamWork', 'timesheet') },
  // Removed 7 Dec 26 — repeated CRM → Analysis → Won / Lost Deals.
  OrdersWonLost:         { component: () => <Navigate to="/Opportunities?tab=closed" replace /> },
  PursuitList:           { component: lazy(() => import('@/features/marketing/pages/PursuitList')) },

  // ── Recruitment (merged with former Talent module 2026-07-28) ─────────────
  // Every entry below carries `module: 'recruitment'`. None of them used to.
  // Layout.jsx applies two route-level gates: the NAV-section allowlist, which
  // returns TRUE for any page that appears in no NAV_ITEMS row, and
  // `if (route.module)`, which is skipped entirely when the route declares no
  // module. Nine of these pages (ResumeDatabase, AllCandidates, CandidateDetail,
  // CandidatePipeline, TalentPools, TalentPoolDetail, RecruitmentAgencies,
  // JobOpenings, JobRequisitionPipeline) are reachable only as hub tabs and so
  // have no NAV row — which meant BOTH gates passed and any authenticated role
  // could open the candidate database by direct navigation. The module key is
  // the gate that does not depend on a page having a sidebar entry.
  RecruitmentSettings:   { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/RecruitmentSettings')), props: ctx => ({ setPage: ctx.setPage }) },
  CareersPageAdmin:      { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/CareersPageAdmin')), props: ctx => ({ setPage: ctx.setPage }) },
  RecruitmentDashboard:  { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/RecruitmentDashboard')), props: ctx => ({ setPage: ctx.setPage }) },
  // Jobs/Sourcing are tab containers (see Candidates below for the same
  // pattern). The pages they wrap keep their own route entries so existing
  // setPage('JobOpenings')-style calls and deep links stay valid.
  Jobs:                  { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/Jobs')),                  props: ctx => ({ setPage: ctx.setPage }) },
  // Sourcing hub removed 11-17 (Talent Pools merged into Talent Bank): the old key opens Agencies.
  Sourcing:              { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/RecruitmentAgencies')) },
  JobRequisitionPipeline:{ module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/JobRequisitionPipeline')) },
  // Job Openings tab removed 11-17 (jobs are posted from their requisition): the old page key opens Jobs.
  JobOpenings:           { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/Jobs')),                  props: ctx => ({ setPage: ctx.setPage }) },
  Candidates:            { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/Candidates')),         props: ctx => ({ setPage: ctx.setPage }) },
  CandidatePipeline:     { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/CandidatePipeline')),     props: ctx => ({ setPage: ctx.setPage }) },
  // ── 2026-09-27 Recruitment redesign ──────────────────────────────────────
  // CandidateWorkbench is the Candidates hub's list tab. The page it replaced,
  // AllCandidates, was deleted 2026-11-17.
  CandidateWorkbench:    { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/CandidateWorkbench')),  props: ctx => ({ setPage: ctx.setPage }) },
  CandidateScreening:    { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/CandidateScreening')),  props: ctx => ({ setPage: ctx.setPage }) },
  TalentBank:            { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/TalentBank')),          props: ctx => ({ setPage: ctx.setPage }) },
  RecruitmentWorkQueue:  { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/RecruitmentWorkQueue')), props: ctx => ({ setPage: ctx.setPage }) },
  CandidateDetail:       { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/CandidateDetail')),    props: ctx => ({ setPage: ctx.setPage }) },
  EmailTemplates:        { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/EmailTemplates')),     props: ctx => ({ setPage: ctx.setPage }) },
  HiringForecasts:       { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/HiringForecasts')) },
  InterviewScheduler:    { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/InterviewScheduler')), props: ctx => ({ setPage: ctx.setPage }) },
  InterviewQuestionBank: { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/InterviewQuestionBank')) },
  OfferManagement:       { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/OfferManagement')) },
  SalaryCalculator:      { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/SalaryCalculator')) },
  RecruitmentReports:    { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/RecruitmentReports')) },
  // Talent Pools + Talent Pool Detail removed 11-17: same table as the Talent Bank's
  // categories, managed there now. Old keys/links open the Talent Bank.
  TalentPools:           { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/TalentBank')),      props: ctx => ({ setPage: ctx.setPage }) },
  TalentPoolDetail:      { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/TalentBank')),      props: ctx => ({ setPage: ctx.setPage }) },
  RecruitmentAgencies:   { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/RecruitmentAgencies')) },
  // Registered manually rather than left to autoRouter. AUTO_ROUTES now derives
  // `module` from its folder config, so these would be gated either way — but
  // explicit beats inherited for the two pages that hold candidate feedback and
  // onboarding data, and it keeps them visible in this list beside their 25
  // siblings instead of only existing as a glob match.
  OnboardingChecklist:   { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/OnboardingChecklist')), props: ctx => ({ setPage: ctx.setPage }) },

  // ── Service Desk ─────────────────────────────────────────────────────────
  // Hub pages — merged reviews + intelligence submenus
  ServiceReviews:           { component: lazy(() => import('@/features/servicedesk/pages/ServiceReviews')), props: ctx => ({ setPage: ctx.setPage }) },
  ServiceIntelligence:      { component: lazy(() => import('@/features/servicedesk/pages/ServiceIntelligence')) },

  ServiceDeskSettings:   { component: lazy(() => import('@/features/servicedesk/pages/ServiceDeskSettings')), props: ctx => ({ setPage: ctx.setPage }) },
  SupportDashboard:      { component: lazy(() => import('@/features/servicedesk/pages/SupportDashboard')) },
  AllTickets:            { component: lazy(() => import('@/features/servicedesk/pages/AllTickets')) },
  MyTickets:             { component: lazy(() => import('@/features/servicedesk/pages/MyTickets')) },
  FieldService:          { component: lazy(() => import('@/features/servicedesk/pages/FieldVisitScheduler')) },
  FieldVisitScheduler:   { component: lazy(() => import('@/features/servicedesk/pages/FieldVisitScheduler')) },
  ServiceEngineers:      { component: lazy(() => import('@/features/servicedesk/pages/ServiceEngineers')) },
  KnowledgeBase:         { component: lazy(() => import('@/features/servicedesk/pages/KnowledgeBase')) },
  SupportMailbox:        { component: lazy(() => import('@/features/servicedesk/pages/SupportMailbox')) },
  // Retired 15 Dec 26: service_contracts was a second AMC register. AMC lives in one
  // place (amc_contracts); the Contracts tab of Customers & Contracts shows it.
  ServiceContracts:      { component: hub('/ServiceCustomerCenter', 'contracts') },
  AgentWorkload:         { component: lazy(() => import('@/features/servicedesk/pages/AgentWorkload')) },
  SLAManagement:         { component: lazy(() => import('@/features/servicedesk/pages/SLAManagement')) },
  DeliveryNote:          { component: lazy(() => import('@/features/servicedesk/pages/DeliveryNote')) },
  ReviewCustomers:       { component: lazy(() => import('@/features/servicedesk/pages/ReviewCustomers')) },
  ReviewFeedback:        { component: lazy(() => import('@/features/servicedesk/pages/ReviewFeedback')) },
  ReviewSites:           { component: lazy(() => import('@/features/servicedesk/pages/ReviewSites')) },
  // The IPS field-service grid. ServiceMaster (below) is the service *catalog* /
  // rate card that used to hold this name — see SERVICE_MASTER_IPS_AUDIT.md.
  ServiceMasterIPS:      { component: lazy(() => import('@/features/servicedesk/pages/ServiceMasterIPS')) },
  // Registered manually (not left to autoRouter) purely so it receives a navigate
  // fn: auto-discovered routes get no props, and the grid links each row through
  // to ComplaintDetail for status/history/comments. Mapped to `navigateTo`, not
  // the usual `setPage` — that name is already the grid's pagination setter.
  CustomerComplaintsIPCS:{ component: lazy(() => import('@/features/servicedesk/pages/CustomerComplaintsIPCS')), props: ctx => ({ navigateTo: ctx.setPage }) },
  ServiceMaster:         { component: lazy(() => import('@/features/servicedesk/pages/ServiceMaster')) },

  // ── Travel & Reimbursement (Phase 47) ────────────────────────────────────
  TravelDashboard:        { component: lazy(() => import('@/features/travel/pages/TravelDashboard')), props: ctx => ({ setPage: ctx.setPage }) },
  TravelRequests:         { component: lazy(() => import('@/features/travel/pages/TravelRequests')) },
  TravelCalendar:         { component: lazy(() => import('@/features/travel/pages/TravelCalendar')) },
  TravelBookings:         { component: lazy(() => import('@/features/travel/pages/TravelBookings')) },
  TravelAdvances:         { component: lazy(() => import('@/features/travel/pages/TravelAdvances')) },
  TravelApprovals:        { component: lazy(() => import('@/features/travel/pages/TravelApprovals')) },
  TravelAnalytics:        { component: lazy(() => import('@/features/travel/pages/TravelAnalytics')) },
  TravelPayment:          { component: lazy(() => import('@/features/travel/pages/TravelPayment')) },
  TravelAudit:            { component: lazy(() => import('@/features/travel/pages/TravelAudit')) },
  // Merged away 26 Nov 26 (Travel Desk audit, owner: "merge"). Old links land
  // where the work now lives:
  //   Trip Expenses  → Expense Claims (one claim system, one table)
  //   Expense Review → Travel Approvals (it approved TRIPS, a duplicate)
  //   Travel Entry   → Travel Requests (a read-only copy of the same list)
  //   Customer Visits→ Visit Reports (one visit register)
  TravelExpenses:         { component: () => <Navigate to="/TravelExpenseCenter?tab=claims" replace /> },
  ExpenseReview:          { component: () => <Navigate to="/TravelApprovals" replace /> },
  TravelEntry:            { component: () => <Navigate to="/MyTravel?tab=requests" replace /> },
  CustomerVisits:         { component: () => <Navigate to="/TravelVisits" replace /> },
  ExpenseClaims:          { component: lazy(() => import('@/features/travel/pages/ExpenseClaims')) },
  TravelPolicyEngine:     { component: lazy(() => import('@/features/travel/pages/TravelPolicyEngine')) },
  VisitReports:           { component: lazy(() => import('@/features/travel/pages/VisitReports')) },
  TravelReports:          { component: lazy(() => import('@/features/travel/pages/TravelReports')) },
  TravelCommandCenter:    { component: lazy(() => import('@/features/travel/pages/TravelCommandCenter')) },
  TravelBudgets:          { component: lazy(() => import('@/features/travel/pages/TravelBudgets')) },

  // ── Operations ───────────────────────────────────────────────────────────
  // Hub pages — merged workflow + lifecycle submenus
  WorkflowCenter:           { component: lazy(() => import('@/features/operations/pages/WorkflowCenter')),          props: ctx => ({ setPage: ctx.setPage }) },
  // servicedesk:view — the grant every tab's API (commissioning, AMC, warranty) needs.
  OperationsLifecycleHub:   { module: 'servicedesk', component: lazy(() => import('@/features/operations/pages/OperationsLifecycleHub')) },

  WorkflowVisualizer:     { component: lazy(() => import('@/features/operations/pages/WorkflowVisualizer')), props: ctx => ({ setPage: ctx.setPage }) },
  WorkflowConfiguration:  { component: () => <Navigate to="/ApprovalWorkflows" replace /> },   // moved to Settings 15 Dec 26
  DepartmentWorkload:     { component: lazy(() => import('@/features/operations/pages/DepartmentWorkload')) },
  BottleneckAnalytics:    { component: lazy(() => import('@/features/operations/pages/BottleneckAnalytics')), props: ctx => ({ setPage: ctx.setPage }) },

  // ── Lifecycle Engine ─────────────────────────────────────────────────────
  // servicedesk:view — the same grant the /lifecycle API requires, so a role
  // without it gets Access Denied here instead of an empty list.
  LifecycleTracker:       { module: 'servicedesk', component: lazy(() => import('@/features/operations/pages/LifecycleTracker')), props: ctx => ({ setPage: ctx.setPage, pageParams: ctx.pageParams }) },
  // One order, inquiry → AMC. The API admits any of sales / projects /
  // production / procurement / service / finance view, so no single module gate here.
  OrderJourney:           { component: lazy(() => import('@/features/operations/pages/OrderJourney')), props: ctx => ({ setPage: ctx.setPage, pageParams: ctx.pageParams }) },
  // Retired 15 Dec 26: commissioning_reports was a second, unconnected commissioning
  // record. The Service Desk commissioning jobs are the one record.
  CommissioningReports:   { module: 'servicedesk', component: hub('/OperationsLifecycleHub', 'commissioning') },
  AMCManagement:          { component: lazy(() => import('@/features/operations/pages/AMCManagement')) },
  OperationsWarranty:     { component: lazy(() => import('@/features/operations/pages/WarrantyManagement')) },
  ServiceStockManagement: { component: lazy(() => import('@/features/servicedesk/pages/StockManagement')) },

  // ── Phase 51 — Customer Portal, Commissioning, Service Analytics ──────────
  CustomerPortalManagement: { component: lazy(() => import('@/features/servicedesk/pages/CustomerPortalManagement')) },
  CustomerPortalDashboard:  { component: lazy(() => import('@/features/servicedesk/pages/CustomerPortalDashboard')) },
  CommissioningWorkflow:    { component: lazy(() => import('@/features/servicedesk/pages/CommissioningWorkflow')) },
  InstallationRequests:     { component: lazy(() => import('@/features/servicedesk/pages/InstallationRequests')) },
  ServiceAnalytics:         { component: lazy(() => import('@/features/servicedesk/pages/ServiceAnalytics')) },
  FailureAnalytics:         { component: lazy(() => import('@/features/servicedesk/pages/FailureAnalytics')) },
  VoiceOfCustomer:          { component: lazy(() => import('@/features/servicedesk/pages/VoiceOfCustomer')) },
  EmployeeAutoCreation:     { module: 'recruitment', component: lazy(() => import('@/features/recruitment/pages/EmployeeAutoCreation')) },

  // ── Company & Branch Admin ────────────────────────────────────────────────
  CompanyProfile:         { component: lazy(() => import('@/features/settings/pages/CompanyProfile')) },
  BranchManagement:       { component: lazy(() => import('@/features/admin/pages/BranchManagement')) },

  // ── Reports / Org / Audit ────────────────────────────────────────────────
  Reports:               { module: 'reports', component: lazy(() => import('@/features/reports/pages/Reports')) },
  SavedReports:          { module: 'reports', component: lazy(() => import('@/features/reports/pages/SavedReports')) },
  OrgChart:              { component: lazy(() => import('@/features/orgchart/pages/OrgChart')), props: ctx => ({ setPage: ctx.setPage, setSelectedEmployee: ctx.setSelectedEmployee }) },
  OrganizationSetup:     { component: lazy(() => import('@/features/orgchart/pages/OrganizationSetup')) },
  AuditLogs:             { component: lazy(() => import('@/features/audit/pages/AuditLogs')) },
  EngineeringDev:        { component: lazy(() => import('@/features/engineering/pages/EngineeringDev')) },

  // ── Engineering ──────────────────────────────────────────────────────────
  EngineeringDashboard:     { module: 'engineering', component: lazy(() => import('@/features/engineering/pages/EngineeringDashboard')) },
  RDProjects:               { module: 'engineering', component: lazy(() => import('@/features/engineering/pages/RDProjects')),          props: ctx => ({ setPage: ctx.setPage }) },
  DesignPhases:             { module: 'engineering', component: lazy(() => import('@/features/engineering/pages/DesignPhases')),         props: ctx => ({ setPage: ctx.setPage, pageParams: ctx.pageParams }) },
  PrototypeTracker:         { module: 'engineering', component: lazy(() => import('@/features/engineering/pages/PrototypeTracker')),     props: ctx => ({ setPage: ctx.setPage, pageParams: ctx.pageParams }) },
  TestPlans:                { module: 'engineering', component: lazy(() => import('@/features/engineering/pages/TestPlans')),            props: ctx => ({ setPage: ctx.setPage, pageParams: ctx.pageParams }) },
  ECNManagement:            { module: 'engineering', component: lazy(() => import('@/features/engineering/pages/ECNManagement')) },

  // ── Quality Center ───────────────────────────────────────────────────────
  QualityDashboard:       { module: 'quality', component: lazy(() => import('@/features/quality/pages/QualityDashboard')), props: ctx => ({ setPage: ctx.setPage, pageParams: ctx.pageParams, urlParams: ctx.urlParams }) },
  NCRManagement:          { module: 'quality', component: lazy(() => import('@/features/quality/pages/NCRManagement')), props: ctx => ({ setPage: ctx.setPage, pageParams: ctx.pageParams, urlParams: ctx.urlParams }) },
  CAPAManagement:         { module: 'quality', component: lazy(() => import('@/features/quality/pages/CAPAManagement')), props: ctx => ({ setPage: ctx.setPage, pageParams: ctx.pageParams, urlParams: ctx.urlParams }) },
  InspectionCenter:       { module: 'quality', component: lazy(() => import('@/features/quality/pages/InspectionCenter')), props: ctx => ({ setPage: ctx.setPage, pageParams: ctx.pageParams, urlParams: ctx.urlParams }) },
  // Material Tests is the Inspection Center's "Parameter tests" tab since 12 Dec 26.
  MaterialQualityTests:   { module: 'quality', component: lazy(() => import('@/features/quality/pages/InspectionCenter')), props: ctx => ({ setPage: ctx.setPage, pageParams: ctx.pageParams, urlParams: ctx.urlParams, defaultTab: 'tests' }) },
  QualityPlanning:        { module: 'quality', component: lazy(() => import('@/features/quality/pages/QualityPlanning')), props: ctx => ({ setPage: ctx.setPage, pageParams: ctx.pageParams, urlParams: ctx.urlParams }) },
  QualityAudits:          { module: 'quality', component: lazy(() => import('@/features/quality/pages/QualityAudits')), props: ctx => ({ setPage: ctx.setPage, pageParams: ctx.pageParams, urlParams: ctx.urlParams }) },
  FATManagement:          { module: 'quality', component: lazy(() => import('@/features/quality/pages/FATManagement')), props: ctx => ({ setPage: ctx.setPage, pageParams: ctx.pageParams, urlParams: ctx.urlParams }) },
  EquipmentCalibration:   { module: 'quality', component: lazy(() => import('@/features/quality/pages/EquipmentCalibration')), props: ctx => ({ setPage: ctx.setPage, pageParams: ctx.pageParams, urlParams: ctx.urlParams }) },
  SupplierQuality:        { module: 'quality', component: lazy(() => import('@/features/quality/pages/SupplierQuality')), props: ctx => ({ setPage: ctx.setPage, pageParams: ctx.pageParams, urlParams: ctx.urlParams }) },
  QualityReports:         { module: 'quality', component: lazy(() => import('@/features/quality/pages/QualityReports')), props: ctx => ({ setPage: ctx.setPage, pageParams: ctx.pageParams, urlParams: ctx.urlParams }) },
  QualitySettings:        { module: 'quality', component: lazy(() => import('@/features/quality/pages/QualitySettings')), props: ctx => ({ setPage: ctx.setPage }) },
};

// ── NAV_ITEMS ──────────────────────────────────────────────────────────────
// Icons are the ONLY thing distinguishing menus in the 70px collapsed rail —
// the label is invisible until hover. So they have to survive at 17px with no
// text: no two top-level icons may be near-identical silhouettes (FaCog vs
// FaCogs was exactly that, on Settings vs Operations), and each should read as
// its domain rather than a neighbouring one (FaFlask reads laboratory, not
// factory; FaChartLine on Finance reads analytics, which is a different band).
import {
  FaHome, FaClipboardCheck,
  FaRobot, FaFileAlt,
  FaHandshake, FaFileInvoiceDollar, FaBullhorn,
  FaProjectDiagram, FaStream, FaExclamationCircle, FaHeadset,
  FaShoppingCart, FaBox, FaIndustry, FaShieldAlt, FaWrench,
  FaBroadcastTower, FaFlask, FaBalanceScale, FaTags,
  FaRupeeSign,
  FaUsers, FaUserTie, FaBriefcase, FaGraduationCap, FaCalendarCheck,
  FaUmbrellaBeach, FaClock, FaTrophy, FaPlane, FaSitemap, FaAddressBook,
  FaFileSignature, FaQrcode,
  FaCog, FaHistory,
} from 'react-icons/fa';

// Top-level items are ordered by business domain and separated by `divider`
// band labels (Sidebar.jsx renders them as a hairline when collapsed and a
// small caps heading when expanded; a band whose every menu is hidden for the
// viewer's role is dropped, so no role ever sees an empty heading).
//
// IMPORTANT — two ordering constraints that are load-bearing, not cosmetic:
//  1. Group `name` values are permission keys. They are matched verbatim by
//     ROLE_SECTION_ALLOWLIST (menuCatalog.js) and stored as `module_id` in the
//     menu_permissions / user_menu_permissions tables that back the admin's
//     Page Access screen. Reorder freely; renaming one silently orphans every
//     saved override for it.
//  2. 'Complaints' should stay immediately BEFORE 'Service Desk' — they are
//     two halves of one loop and read as a pair in the rail.
//     CustomerComplaintsIPCS used to be registered under BOTH groups (the only
//     duplicate row in this file), which made its permission section depend on
//     that array order. The Service Desk copy was removed 2026-09-16: the page
//     now lives only under 'Complaints', so getSectionForPage() is unambiguous
//     and ROLE_SECTION_ALLOWLIST no longer rides on the ordering. Every role
//     holding 'Service Desk' (department_head, service_manager,
//     service_engineer) also holds 'Complaints', so nobody lost the register.
//
// Within a submenu the house order is by WHO uses the page (owner, 2026-11-23),
// so the three audiences read apart in the flat flyout list:
//   'Admin'    — super admin / module owner: dashboards, analytics, reports,
//                masters, settings, audit.
//   'Manager'  — team lead / approver: team views, approvals, planning, control.
//   'Employee' — the individual: "My …" pages and day-to-day entry screens.
// Each tier opens with a `separator` row named exactly 'Admin' / 'Manager' /
// 'Employee'. Separators are never drawn (Sidebar.jsx renders pages only), so
// a page row must never carry one of those three names — the React key is the
// name. A role's filter simply drops the tiers it can't see.
export const NAV_ITEMS = [
  // ── Workspace ─────────────────────────────────────────────────────────────
  { name: 'Home',               icon: <FaHome />,              page: 'Home' },
  // ONE entry for everyone (ALWAYS_VISIBLE, menuCatalog.js): every user has
  // "My Requests", and the page shows the approver tabs only to people who
  // approve something. My Requests / Approval History are tabs, not rows.
  { name: 'Approvals', icon: <FaClipboardCheck />, page: 'ApprovalCenter', module: 'approvals' },
  // No 'Notifications' row: the Topbar bell is the entry point ("View all
  // notifications →" opens NotificationCenter, which is ALWAYS_VISIBLE in
  // menuCatalog.js, so access is unchanged).
  // No 'My Intern Evaluations' / 'My Probation Reviews' rows: they sit under
  // Home's My Pending Approvals card ("My reviews"), drawn for a current
  // mentor / department head (and admins) from the /mine/summary endpoints.
  // Both stay in PERSONAL_PAGES (menuCatalog.js), so the bell and direct URLs
  // still open them. Sidebar.jsx still honours `mentorOnly` /
  // `probationReviewerOnly` should a row ever come back.

  { divider: true, section: 'Insights' },

  { name: 'Analytics & AI', icon: <FaRobot />, submenu: [
    { name: 'Admin',               separator: true },
    { name: 'CEO Intelligence',    page: 'CEOIntelligenceDashboard' },
    { name: 'Ops Command Center',  page: 'AdminDashboard' },
    { name: 'ERP Intelligence',    page: 'ERPIntelligence' },
    { name: 'Dashboard Builder',   page: 'DashboardBuilder' },
    { name: 'System Health',       page: 'SystemHealth' },
    { name: 'Manager',             separator: true },
    { name: 'Executive Dashboard', page: 'ExecutiveDashboard' },
    { name: 'HR Dashboard',        page: 'HRDashboard' },
    { name: 'HR Benchmarking',     page: 'HRBenchmarkingDashboard' },
  ]},

  { name: 'Reports', icon: <FaFileAlt />, module: 'reports', submenu: [
    { name: 'Admin',               separator: true },
    { name: 'Report Builder',      page: 'Reports' },
    { name: 'Employee',            separator: true },
    { name: 'Saved Reports',       page: 'SavedReports' },
  ]},

  { divider: true, section: 'Revenue' },

  { name: 'Marketing', icon: <FaBullhorn />, submenu: [
    { name: 'Admin',           separator: true },
    { name: 'Dashboard',       page: 'MarketingDashboard' },  // Overview · Team Performance
    { name: 'Settings',        page: 'MarketingSettings' },
    { name: 'Manager',         separator: true },
    { name: 'Campaigns',       page: 'Campaigns' },           // Campaigns · Results (one campaign on one screen)
    { name: 'Target Accounts', page: 'PursuitList' },         // was "Pursuit List" — CRM Pursuits is a different thing
    { name: 'Journeys & Forms', page: 'LeadCapture' },        // Journeys · Web-to-Lead Forms
    { name: 'Employee',        separator: true },
    { name: 'Team Work',       page: 'MarketingTeamWork' },   // Tasks · Deliverables · Timesheet

    // ── Consolidated into the hubs above (8 Dec 26) ──────────────────────
    // Not drawn in the sidebar (inHub); kept so getSectionForPage() still
    // puts each page in Marketing and TabHub gates every tab as its own row.
    { name: 'CampaignAnalytics', page: 'CampaignAnalytics', inHub: 'Campaigns' },
    { name: 'UserPerformance',   page: 'UserPerformance',   inHub: 'MarketingDashboard' },
    { name: 'MarketingJourneys', page: 'MarketingJourneys', inHub: 'LeadCapture' },
    { name: 'WebLeadForms',      page: 'WebLeadForms',      inHub: 'LeadCapture' },
    { name: 'AssignTasks',       page: 'AssignTasks',       inHub: 'MarketingTeamWork' },
    { name: 'DeliveryTracker',   page: 'DeliveryTracker',   inHub: 'MarketingTeamWork' },
    { name: 'TimesheetEntry',    page: 'TimesheetEntry',    inHub: 'MarketingTeamWork' },
  ]},

  { name: 'CRM', icon: <FaHandshake />, submenu: [
    { name: 'Admin',                     separator: true },
    { name: 'Dashboard',                 page: 'SalesDashboard' },
    { name: 'Settings',                  page: 'CRMSettings' },
    { name: 'Manager',                   separator: true },
    { name: 'Opportunities',             page: 'Opportunities' },  // Board·Table·Closed·Proposals·Tenders — one pipeline (3 / 8 Dec 26)
    { name: 'Customers',                 page: 'CRMCustomers' },   // Accounts·Contacts·Customer 360·Health Engine
    { name: 'Employee',                  separator: true },
    { name: 'IEM — Enquiries',           page: 'Leads' },
    { name: 'Activities',                page: 'CRMActivities' },
    { name: 'CRM Email',                 page: 'CRMEmail' },

    // ── Consolidated into the hubs above (2026-09-16 IA pass) ──────────
    // These rows are NOT drawn in the sidebar — Sidebar.jsx skips any entry
    // carrying `inHub`. They stay here because getSectionForPage() walks
    // NAV_ITEMS: drop them and each page silently becomes section-less,
    // which makes canRoleAccessPageBySection wave it through for every
    // role. Keeping them preserves the section gate exactly, and TabHub
    // re-checks each tab with canRoleOpenPage() before drawing it.
    { name: 'Accounts',                  page: 'Accounts', inHub: 'CRMCustomers' },
    { name: 'Contacts',                  page: 'Contacts', inHub: 'CRMCustomers' },
    { name: 'Customer360',               page: 'Customer360', inHub: 'CRMCustomers' },
    { name: 'CustomerHealthDashboard',   page: 'CustomerHealthDashboard', inHub: 'CRMCustomers' },
    { name: 'WonLostLeads',              page: 'WonLostLeads', inHub: 'Opportunities' },   // Opportunities → Closed (Analysis row retired 8 Dec 26)
    { name: 'Proposals',                 page: 'Proposals', inHub: 'Opportunities' },       // technical + commercial proposals (8 Dec 26)
    // Pipeline set-up moved into the one CRM Settings page (3 Dec 26).
    { name: 'PipelineAutomation',        page: 'PipelineAutomation', inHub: 'CRMSettings' },
    { name: 'OpportunitiesKanban',       page: 'OpportunitiesKanban', inHub: 'Opportunities' },
    { name: 'Pursuits',                  page: 'Pursuits', inHub: 'Opportunities' },
    { name: 'TenderWorkspace',           page: 'TenderWorkspace', inHub: 'Opportunities' },
  ]},

  { name: 'Sales', icon: <FaFileInvoiceDollar />, submenu: [
    { name: 'Admin',                     separator: true },
    { name: 'Command Center',            page: 'SalesCommandCenter' },
    { name: 'Intelligence',              page: 'SalesIntelligence' },
    { name: 'Market Presence',           page: 'SalesMarket' },
    { name: 'Settings',                  page: 'SalesSettings' },
    { name: 'Manager',                   separator: true },
    { name: 'Targets & Commission',      page: 'SalesPerformance' },   // Targets·Commission
    { name: 'Pricing Engine',            page: 'PricingEngine' },
    { name: 'Deal Registration',         page: 'DealRegistrations' },
    { name: 'Subscriptions',             page: 'Subscriptions' },
    { name: 'Fulfilment',                page: 'FulfilmentTracking' },
    { name: 'Employee',                  separator: true },
    { name: 'Quotations',                page: 'Quotations' },
    { name: 'Sales Orders',              page: 'SalesOrders' },
    { name: 'Enablement',                page: 'SalesEnablement' },   // Playbooks·Calendar·Documents

    // ── Consolidated into the hubs above (2026-09-16 IA pass) ──────────
    // These rows are NOT drawn in the sidebar — Sidebar.jsx skips any entry
    // carrying `inHub`. They stay here because getSectionForPage() walks
    // NAV_ITEMS: drop them and each page silently becomes section-less,
    // which makes canRoleAccessPageBySection wave it through for every
    // role. Keeping them preserves the section gate exactly, and TabHub
    // re-checks each tab with canRoleOpenPage() before drawing it.
    { name: 'SalesTargets',              page: 'SalesTargets', inHub: 'SalesPerformance' },
    { name: 'CommissionManagement',      page: 'CommissionManagement', inHub: 'SalesPerformance' },
    { name: 'SalesPlaybooks',            page: 'SalesPlaybooks', inHub: 'SalesEnablement' },
    { name: 'SalesCalendar',             page: 'SalesCalendar', inHub: 'SalesEnablement' },
    { name: 'SalesDocuments',            page: 'SalesDocuments', inHub: 'SalesEnablement' },
  ]},

  // Split out of 'Supply Chain' 2026-09-16. That band ran to nine menus once
  // the four promoted modules landed in it; Procurement -> Inventory ->
  // Production -> Quality is the material flow, and Engineering / R&D /
  // IoT / Compliance / Asset Register are the plant and asset side of the
  // same factory. Bands are display-only — they carry no pages and are
  // filtered out of getMenuSections(), so splitting one changes no gate.
  { divider: true, section: 'Engineering & Assets' },

  { name: 'Engineering', icon: <FaWrench />, module: 'engineering', submenu: [
    { name: 'Admin',               separator: true },
    { name: 'Dashboard',           page: 'EngineeringDashboard' },
    { name: 'Power Quality',       page: 'PowerQualityAnalytics' },
    { name: 'Manager',             separator: true },
    { name: 'R&D Projects',        page: 'RDProjects' },
    { name: 'Design Phases',       page: 'DesignPhases' },     // stage gates behind RDProjects/PrototypeTracker
    { name: 'Change Notices (ECN)',page: 'ECNManagement' },
    { name: 'Employee',            separator: true },
    { name: 'Development Register',page: 'EngineeringDev' },   // IPD design/development records
    { name: 'Prototype Tracker',   page: 'PrototypeTracker' },
    { name: 'Test Plans',          page: 'TestPlans' },
  ]},

  // Promoted from an auto-discovered orphan group ('R&D · More') 2026-09-16.
  // Kept as its own section rather than folded into Engineering: of the five
  // roles that hold it, project_manager holds no 'Engineering' — folding would
  // have silently revoked the page for them. Name matches ROLE_SECTION_ALLOWLIST.
  { name: 'R&D', icon: <FaFlask />, module: 'rd', page: 'RDHub' },

  // Promoted from 'IoT Fleet · More' 2026-09-16 — seven real pages that never
  // got a curated entry, so they rendered as a generic "More" folder below
  // Administration and were invisible to the Page Access admin screen
  // (getMenuSections reads NAV_ITEMS only).
  { name: 'IoT Fleet', icon: <FaBroadcastTower />, module: 'iot', submenu: [
    { name: 'Admin',               separator: true },
    { name: 'Platform Health',     page: 'IoTHealth' },
    { name: 'Metric & Device Registry', page: 'MetricRegistry' },
    { name: 'Alert Rules',         page: 'AlertRules' },
    { name: 'Hardware Pilots',     page: 'HardwarePilots' },
    { name: 'Manager',             separator: true },
    { name: 'Fleet Monitor',       page: 'FleetMonitor' },
    { name: 'Alert Centre',        page: 'AlertCenter' },
    { name: 'Employee',            separator: true },
    { name: 'Equipment 360',       page: 'Equipment360' },
  ]},

  // Promoted from 'Compliance · More' / 'Asset Register · More' 2026-09-16.
  // Both stay standalone sections for the same reason as R&D above: their role
  // sets (hr holds both; qc_engineer holds Compliance; store_keeper/
  // procurement_* hold Asset Register) cut across Quality/Inventory, so there
  // is no parent menu that folds them in without revoking someone's access.
  { name: 'Compliance',     icon: <FaBalanceScale />, module: 'compliance', page: 'ComplianceRegister' },

  { name: 'Asset Register', icon: <FaTags />,         module: 'assets',     page: 'AssetRegister' },

  { divider: true, section: 'Supply Chain' },

  { name: 'Procurement', icon: <FaShoppingCart />, module: 'procurement', submenu: [
    { name: 'Admin',                     separator: true },
    { name: 'Reports',                   page: 'ProcurementReports' },
    { name: 'Settings',                  page: 'ProcurementSettings' },
    { name: 'Manager',                   separator: true },
    { name: 'Purchase Requests',         page: 'PurchaseRequestDashboard' },
    { name: 'Vendor Center',             page: 'VendorCenter' },
    { name: 'Sourcing & Strategy',       page: 'SourcingCenter' },   // RFQs & Quotes·Strategy·RFx·Capacity·Development
    { name: '3-Way Match',               page: 'ThreeWayMatch' },
    { name: 'Savings Register',          page: 'SavingsRegister' },
    { name: 'Local Purchases',           page: 'LocalPurchases' },
    { name: 'Employee',                  separator: true },
    { name: 'Purchase Orders',           page: 'PurchaseOrders' },
    { name: 'Goods Receipt',             page: 'GoodsReceipt' },
    { name: 'Supplier Returns',          page: 'SupplierReturns' },
    { name: 'Quality Inspection',        page: 'QualityInspection' },   // 12 Dec 26: opens Quality › Inspection Center on the Incoming tab (one inspection record)

    // ── Consolidated into the hubs above (2026-09-16 IA pass) ──────────
    // These rows are NOT drawn in the sidebar — Sidebar.jsx skips any entry
    // carrying `inHub`. They stay here because getSectionForPage() walks
    // NAV_ITEMS: drop them and each page silently becomes section-less,
    // which makes canRoleAccessPageBySection wave it through for every
    // role. Keeping them preserves the section gate exactly, and TabHub
    // re-checks each tab with canRoleOpenPage() before drawing it.
    // Old PO Management address — now the Purchase Orders page. Hidden, kept so
    // the address keeps the Procurement section gate (see comment above).
    { name: 'PurchaseOrderManagement',   page: 'PurchaseOrderManagement', inHub: 'PurchaseOrders', alias: true },
    { name: 'RfqWorkspace',              page: 'RfqWorkspace', inHub: 'SourcingCenter' },
    { name: 'ApprovedVendorList',        page: 'ApprovedVendorList', inHub: 'VendorCenter' },
    { name: 'SupplierPerformanceIndex',  page: 'SupplierPerformanceIndex', inHub: 'VendorCenter' },   // 10 Dec 26: Vendor Center → Risk & Performance
    { name: 'RateContracts',             page: 'RateContracts', inHub: 'VendorCenter' },
    { name: 'SupplierDevelopment',       page: 'SupplierDevelopment', inHub: 'SourcingCenter' },
    { name: 'SourcingStrategy',          page: 'SourcingStrategy', inHub: 'SourcingCenter' },
    { name: 'RfxEvaluation',             page: 'RfxEvaluation', inHub: 'SourcingCenter' },
    { name: 'SupplierCapacity',          page: 'SupplierCapacity', inHub: 'SourcingCenter' },
  ]},

  { name: 'Inventory', icon: <FaBox />, module: 'inventory', submenu: [
    { name: 'Admin',                     separator: true },
    { name: 'Dashboard',                 page: 'InventoryDashboardHub' },   // Overview·Valuation & Ageing·Store-wise
    { name: 'Insights & Reports',        page: 'InventoryInsights' },   // Service Level·Landed Costs·Report
    { name: 'Item Master',               page: 'ItemMaster' },
    { name: 'Component Pricing',         page: 'VendorPriceComparison' },
    { name: 'Settings',                  page: 'InventorySettings' },
    { name: 'Manager',                   separator: true },
    { name: 'Planning',                  page: 'InventoryPlanning' },   // Demand·Parameters·Health·Kanban
    { name: 'Warehouse & Stores',        page: 'WarehouseCenter' },   // Stores & Warehouse·Operations·Cost
    { name: 'Logistics & Returns',       page: 'LogisticsCenter' },   // Shipping·Routes·RMA
    { name: 'Employee',                  separator: true },
    { name: 'Stock Control',             page: 'StockControl' },   // Summary·Movements·Store Transfers·Reservations·Consumption·Batch·Serial·Alerts

    // ── Consolidated into the hubs above (2026-09-16 IA pass) ──────────
    // These rows are NOT drawn in the sidebar — Sidebar.jsx skips any entry
    // carrying `inHub`. They stay here because getSectionForPage() walks
    // NAV_ITEMS: drop them and each page silently becomes section-less,
    // which makes canRoleAccessPageBySection wave it through for every
    // role. Keeping them preserves the section gate exactly, and TabHub
    // re-checks each tab with canRoleOpenPage() before drawing it.
    { name: 'StockSummary',              page: 'StockSummary', inHub: 'StockControl' },
    { name: 'StockMovements',            page: 'StockMovements', inHub: 'StockControl' },
    { name: 'StockTransfers',            page: 'StockTransfers', inHub: 'StockControl' },
    { name: 'InventoryDashboard',        page: 'InventoryDashboard', inHub: 'InventoryDashboardHub' },
    { name: 'AdvancedInventoryDashboard', page: 'AdvancedInventoryDashboard', inHub: 'InventoryDashboardHub' },
    { name: 'StoresDashboard',           page: 'StoresDashboard', inHub: 'InventoryDashboardHub' },
    { name: 'StockReservations',         page: 'StockReservations', inHub: 'StockControl' },
    { name: 'MaterialConsumption',       page: 'MaterialConsumption', inHub: 'StockControl' },
    { name: 'BatchTracking',             page: 'BatchTracking', inHub: 'StockControl' },
    { name: 'SerialTracking',            page: 'SerialTracking', inHub: 'StockControl' },
    { name: 'StockAlertsAndSuggestions', page: 'StockAlertsAndSuggestions', inHub: 'StockControl' },
    { name: 'DemandPlanning',            page: 'DemandPlanning', inHub: 'InventoryPlanning' },
    { name: 'InventoryPlanningParameters', page: 'InventoryPlanningParameters', inHub: 'InventoryPlanning' },
    { name: 'InventoryHealth',           page: 'InventoryHealth', inHub: 'InventoryPlanning' },
    { name: 'KanbanLoops',               page: 'KanbanLoops', inHub: 'InventoryPlanning' },
    // Old EOQ and MRP Planning addresses — retired (EOQ is a column of Parameters,
    // 10 Dec 26). Aliases, not tabs: they open the hub.
    { name: 'EoqCalculator',             page: 'EoqCalculator', inHub: 'InventoryPlanning', alias: true },
    { name: 'MRPPlanning',               page: 'MRPPlanning', inHub: 'InventoryPlanning', alias: true },
    { name: 'WarehouseManagement',       page: 'WarehouseManagement', inHub: 'WarehouseCenter' },
    { name: 'WarehouseOperations',       page: 'WarehouseOperations', inHub: 'WarehouseCenter' },
    { name: 'StoresCostAnalysis',        page: 'StoresCostAnalysis', inHub: 'WarehouseCenter' },
    { name: 'LogisticsShipping',         page: 'LogisticsShipping', inHub: 'LogisticsCenter' },
    { name: 'RoutePlanning',             page: 'RoutePlanning', inHub: 'LogisticsCenter' },
    { name: 'ReturnsRMA',                page: 'ReturnsRMA', inHub: 'LogisticsCenter' },
    { name: 'QualityManagement',         page: 'QualityManagement', inHub: 'WarehouseCenter', alias: true },
    { name: 'ServiceLevelDashboard',     page: 'ServiceLevelDashboard', inHub: 'InventoryInsights' },
    { name: 'InventoryIntelligence',     page: 'InventoryIntelligence', inHub: 'InventoryInsights' },
    { name: 'InventoryReport',           page: 'InventoryReport', inHub: 'InventoryInsights' },
  ]},

  { name: 'Production', icon: <FaIndustry />, module: 'production', submenu: [
    { name: 'Admin',                     separator: true },
    { name: 'Production Dashboard',      page: 'ProductionDashboard' },
    { name: 'Settings',                  page: 'ProductionSettings' },
    { name: 'Manager',                   separator: true },
    { name: 'Planning',                  page: 'ProductionPlanningHub' },   // MRP·CRP·Schedule·S&OP·Scenario·Work Centres
    { name: 'BOM Management',            page: 'BOMCenter' },   // Builder (incl. phantom & outputs)·Upload
    { name: 'Module Batch Requests',     page: 'ProductionModuleRequests' },
    { name: 'Subcontracting',            page: 'SubcontractOrders' },
    { name: 'Employee',                  separator: true },
    { name: 'Module Production Batches', page: 'ProductionOrders' },
    { name: 'Shop Floor',                page: 'ShopFloor' },
    { name: 'Traceability',              page: 'TraceabilityHub' },   // Batch Genealogy·Component Traceability

    // ── Consolidated into the hubs above (2026-09-16 IA pass) ──────────
    // These rows are NOT drawn in the sidebar — Sidebar.jsx skips any entry
    // carrying `inHub`. They stay here because getSectionForPage() walks
    // NAV_ITEMS: drop them and each page silently becomes section-less,
    // which makes canRoleAccessPageBySection wave it through for every
    // role. Keeping them preserves the section gate exactly, and TabHub
    // re-checks each tab with canRoleOpenPage() before drawing it.
    { name: 'MRPWorkbench',              page: 'MRPWorkbench', inHub: 'ProductionPlanningHub' },
    { name: 'CRPWorkbench',              page: 'CRPWorkbench', inHub: 'ProductionPlanningHub' },
    { name: 'ProductionSchedule',        page: 'ProductionSchedule', inHub: 'ProductionPlanningHub' },
    { name: 'SOPPlanning',               page: 'SOPPlanning', inHub: 'ProductionPlanningHub' },
    { name: 'ScenarioPlanning',          page: 'ScenarioPlanning', inHub: 'ProductionPlanningHub' },
    { name: 'WorkCentrePlanning',        page: 'WorkCentrePlanning', inHub: 'ProductionPlanningHub' },
    { name: 'BOMBuilder',                page: 'BOMBuilder', inHub: 'BOMCenter' },
    { name: 'BOMModeling',               page: 'BOMModeling', inHub: 'BOMCenter', alias: true },   // retired 12 Dec 26 → BOM Builder › Phantom & Outputs
    { name: 'UploadBOM',                 page: 'UploadBOM', inHub: 'BOMCenter' },
    { name: 'GenealogyTrace',            page: 'GenealogyTrace', inHub: 'TraceabilityHub' },
    { name: 'ComponentTrace',            page: 'ComponentTrace', inHub: 'TraceabilityHub' },
  ]},

  { name: 'Quality', icon: <FaShieldAlt />, module: 'quality', submenu: [
    { name: 'Admin',                 separator: true },
    { name: 'Dashboard',             page: 'QualityDashboard' },
    { name: 'Reports',               page: 'QualityReports' },
    { name: 'Settings',              page: 'QualitySettings' },
    { name: 'Manager',               separator: true },
    { name: 'Quality Planning',      page: 'QualityPlanning' },
    { name: 'NCR Management',        page: 'NCRManagement' },
    { name: 'CAPA Management',       page: 'CAPAManagement' },
    { name: 'Supplier Quality',      page: 'SupplierQuality' },
    { name: 'FAT / SAT',             page: 'FATManagement' },
    { name: 'Equipment Calibration', page: 'EquipmentCalibration' },
    { name: 'Audits',                page: 'QualityAudits' },
    { name: 'Employee',              separator: true },
    { name: 'Inspection Center',     page: 'InspectionCenter' },
    { name: 'MaterialQualityTests',  page: 'MaterialQualityTests', inHub: 'InspectionCenter', alias: true },   // merged 12 Dec 26 → Inspection Center › Parameter tests
  ]},

  { divider: true, section: 'Delivery' },

  { name: 'Projects', icon: <FaProjectDiagram />, module: 'projects', submenu: [
    { name: 'Admin',                     separator: true },
    { name: 'Dashboard',                 page: 'ProjectsDashboard' },
    { name: 'CEO Command Center',        page: 'CEOCommandCenter' },
    { name: 'Project Reports',           page: 'ProjectReports' },
    { name: 'Settings',                  page: 'ProjectSettings' },
    { name: 'Manager',                   separator: true },
    { name: 'Projects',                  page: 'Projects' },
    { name: 'Project 360°',              page: 'Project360' },
    { name: 'Financials',                page: 'ProjectFinancialsHub' },
    { name: 'Resource Management',       page: 'ResourceManagement' },
    { name: 'Lifecycle',                 page: 'ProjectLifecycleHub' },
    { name: 'Issue Management',          page: 'IssueManagement' },
    { name: 'Employee',                  separator: true },
    { name: 'Delivery Boards',           page: 'ProjectBoards' },   // Project Master·Pipeline·Task board·Gantt·Installation

    // ── Consolidated into the hubs above (2026-09-16 IA pass) ──────────
    // These rows are NOT drawn in the sidebar — Sidebar.jsx skips any entry
    // carrying `inHub`. They stay here because getSectionForPage() walks
    // NAV_ITEMS: drop them and each page silently becomes section-less,
    // which makes canRoleAccessPageBySection wave it through for every
    // role. Keeping them preserves the section gate exactly, and TabHub
    // re-checks each tab with canRoleOpenPage() before drawing it.
    { name: 'ProductionDeliveryTracker', page: 'ProductionDeliveryTracker', inHub: 'ProjectBoards' },
    { name: 'ProjectPipelineBoard',      page: 'ProjectPipelineBoard', inHub: 'ProjectBoards' },
    { name: 'KanbanBoard',               page: 'KanbanBoard', inHub: 'ProjectBoards' },
    { name: 'GanttChart',                page: 'GanttChart', inHub: 'ProjectBoards' },
    { name: 'InstallationDashboard',     page: 'InstallationDashboard', inHub: 'ProjectBoards' },
  ]},

  { name: 'Operations', icon: <FaStream />, submenu: [
    { name: 'Admin',             separator: true },
    { name: 'Bottlenecks',       page: 'BottleneckAnalytics' },
    { name: 'Dept Workload',     page: 'DepartmentWorkload' },
    { name: 'Manager',           separator: true },
    { name: 'Workflow Center',   page: 'WorkflowCenter' },          // the Lead → Service board
    { name: 'Lifecycle Tracker', page: 'LifecycleTracker', module: 'servicedesk' },
    { name: 'Order Journey',     page: 'OrderJourney' },            // one order, inquiry → AMC
    { name: 'Post-Delivery',     page: 'OperationsLifecycleHub', module: 'servicedesk' },  // Commissioning·AMC·Warranty
  ]},

  // The complaint half of the complaint -> service-ticket loop. Sits directly
  // above 'Service Desk' so the pair reads as one workflow — see the ordering
  // note above for why the register no longer also appears inside Service Desk.
  { name: 'Complaints', icon: <FaExclamationCircle />, submenu: [
    { name: 'Dashboard',           page: 'ComplaintsDashboard' },
    { name: 'Complaint Register',  page: 'CustomerComplaintsIPCS' },
  ]},

  { name: 'Service Desk', icon: <FaHeadset />, module: 'servicedesk', submenu: [
    { name: 'Admin',                     separator: true },
    { name: 'Dashboard',                 page: 'SupportDashboard' },
    { name: 'Intelligence',              page: 'ServiceIntelligence' },
    { name: 'Catalog & Knowledge',       page: 'ServiceCatalogCenter' },   // IPS·Rate card·KB·Email to case
    { name: 'Settings',                  page: 'ServiceDeskSettings' },
    { name: 'Manager',                   separator: true },
    { name: 'All Tickets',               page: 'AllTickets' },
    { name: 'SLA Management',            page: 'SLAManagement' },
    { name: 'Agent Workload',            page: 'AgentWorkload' },
    { name: 'Field Operations',          page: 'ServiceFieldCenter' },   // Visits·Engineers·Installation·Commissioning·Delivery·Spares
    { name: 'Customers & Contracts',     page: 'ServiceCustomerCenter' },   // Portal·Contracts·Warranty
    { name: 'Reviews',                   page: 'ServiceReviews' },
    { name: 'Employee',                  separator: true },
    { name: 'My Tickets',                page: 'MyTickets' },
    { name: 'My Field Jobs',             page: 'EngineerHome' },

    // ── Consolidated into the hubs above (2026-09-16 IA pass) ──────────
    // These rows are NOT drawn in the sidebar — Sidebar.jsx skips any entry
    // carrying `inHub`. They stay here because getSectionForPage() walks
    // NAV_ITEMS: drop them and each page silently becomes section-less,
    // which makes canRoleAccessPageBySection wave it through for every
    // role. Keeping them preserves the section gate exactly, and TabHub
    // re-checks each tab with canRoleOpenPage() before drawing it.
    { name: 'FieldVisitScheduler',       page: 'FieldVisitScheduler', inHub: 'ServiceFieldCenter' },
    { name: 'ServiceEngineers',          page: 'ServiceEngineers', inHub: 'ServiceFieldCenter' },
    { name: 'InstallationRequests',      page: 'InstallationRequests', inHub: 'ServiceFieldCenter' },
    { name: 'CommissioningWorkflow',     page: 'CommissioningWorkflow', inHub: 'ServiceFieldCenter' },
    { name: 'DeliveryNote',              page: 'DeliveryNote', inHub: 'ServiceFieldCenter' },
    { name: 'ServiceStockManagement',    page: 'ServiceStockManagement', inHub: 'ServiceFieldCenter' },
    { name: 'CustomerPortalManagement',  page: 'CustomerPortalManagement', inHub: 'ServiceCustomerCenter' },
    { name: 'AMCManagement',             page: 'AMCManagement', inHub: 'ServiceCustomerCenter' },
    { name: 'OperationsWarranty',        page: 'OperationsWarranty', inHub: 'ServiceCustomerCenter' },
    { name: 'ServiceMasterIPS',          page: 'ServiceMasterIPS', inHub: 'ServiceCatalogCenter' },
    { name: 'ServiceMaster',             page: 'ServiceMaster', inHub: 'ServiceCatalogCenter' },
    { name: 'KnowledgeBase',             page: 'KnowledgeBase', inHub: 'ServiceCatalogCenter' },
    { name: 'SupportMailbox',            page: 'SupportMailbox', inHub: 'ServiceCatalogCenter' },
  ]},

  { divider: true, section: 'Finance' },

  { name: 'Finance', icon: <FaRupeeSign />, module: 'finance', submenu: [
    // Finance review (2 Dec 26): 14 rows → 12, one job per row, duplicates folded
    // into the page that owns them. Bands say who the rows are for.
    { name: 'Management',                separator: true },
    { name: 'Finance Dashboard',         page: 'FinanceDashboardNew' },   // Overview·Executive·Growth
    { name: 'Financial Reports',         page: 'FinanceReports' },
    { name: 'Settings',                  page: 'FinanceSettings' },        // super admin changes
    { name: 'Finance Manager',           separator: true },
    { name: 'Accounting',                page: 'FinanceAccounting' },      // Journals·Ledger·CoA·Cost centres·Forex·Close
    { name: 'Payments',                  page: 'PaymentBatch' },           // Daily request·Batches·Cheques
    { name: 'Tax & Compliance',          page: 'TaxManagement' },
    { name: 'Fixed Assets',              page: 'FixedAssets' },
    { name: 'Accounts Team',             separator: true },
    { name: 'Receivables',               page: 'ReceivablesPage' },        // money in
    { name: 'Payables',                  page: 'PayablesPage' },           // supplier bills
    { name: 'Bank & Cash',               page: 'BankCash' },
    { name: 'Customers & Suppliers',     page: 'Parties' },
    // My Payslip moved to HR → Employee (it is the employee's own page).

    // ── Consolidated into the hubs above ─────────────────────────────────
    // Not drawn (Sidebar.jsx skips `inHub`); kept so getSectionForPage()
    // still resolves each page to 'Finance' and every gate holds. Each one is a
    // real tab of the hub it names (nav.hubs.test.jsx checks that).
    { name: 'AccountingEngine',          page: 'AccountingEngine', inHub: 'FinanceAccounting' },
    { name: 'ChartOfAccounts',           page: 'ChartOfAccounts', inHub: 'FinanceAccounting' },
    { name: 'PeriodClosing',             page: 'PeriodClosing', inHub: 'FinanceAccounting' },
    { name: 'CostCenters',               page: 'CostCenters', inHub: 'FinanceAccounting' },
    { name: 'ForexManagement',           page: 'ForexManagement', inHub: 'FinanceAccounting' },
    { name: 'DailyPaymentRequest',       page: 'DailyPaymentRequest', inHub: 'PaymentBatch' },
    { name: 'PDCManagement',             page: 'PDCManagement', inHub: 'PaymentBatch' },
    { name: 'BankAccounts',              page: 'BankAccounts', inHub: 'BankCash' },
    { name: 'PaymentGateway',            page: 'PaymentGateway', inHub: 'ReceivablesPage' },
    { name: 'GSTModule',                 page: 'GSTModule', inHub: 'TaxManagement' },
    { name: 'TDSManagement',             page: 'TDSManagement', inHub: 'TaxManagement' },
    { name: 'TCSManagement',             page: 'TCSManagement', inHub: 'TaxManagement' },
    { name: 'ComplianceSettings',        page: 'ComplianceSettings', inHub: 'FinanceSettings' },
  ]},

  // Budgets — its own main menu (owner, 3 Dec 26): used by management, Finance
  // and department heads, not only by Finance staff. Same `finance` module.
  //   Budgets            profit pool, department shares, budgets, year end
  //   Department Budget  read-only; a current head sees their own department,
  //                      the super admin picks any (`departmentHeadOnly`,
  //                      Sidebar.jsx) — a head with no Finance rights sees only it.
  { name: 'Budgets', icon: <FaRupeeSign />, module: 'finance', submenu: [
    { name: 'Budgets',                   page: 'BudgetManagement' },
    { name: 'Department Budget',         page: 'MyDepartmentBudget', departmentHeadOnly: true },
  ]},

  { divider: true, section: 'People' },

  // 'Talent' used to be a separate top-level menu (Resume Database/Pools/
  // Question Bank/Agencies) but it had no `module:` key, so it was invisible
  // to manager/department_head — who hold 'Recruitment' but not 'Talent' —
  // and it overlapped with Recruitment's candidate views (Resume Database,
  // Candidate Pipeline and All Candidates all rendered the same `candidates`
  // table). Merged into this single module 2026-07-28: the three candidate
  // views are now tabs on one 'Candidates' page, and the sourcing tools
  // (Talent Pools/Question Bank/Agencies) live in this menu directly, all
  // inheriting the 'recruitment' module permission.
  { name: 'Recruitment', icon: <FaBriefcase />, module: 'recruitment', submenu: [
    { name: 'Admin',                     separator: true },
    { name: 'Dashboard',                 page: 'RecruitmentDashboard' },
    { name: 'Reports & Setup',           page: 'HiringAdmin' },   // Forecasts·Reports·Email templates·Settings
    { name: 'Agencies',                  page: 'RecruitmentAgencies' },
    { name: 'Manager',                   separator: true },
    { name: 'Jobs',                      page: 'Jobs' },
    { name: 'Candidates',                page: 'Candidates' },
    { name: 'Talent Bank',               page: 'TalentBank' },
    { name: 'Interviews',                page: 'InterviewCenter' },   // Schedule·Feedback·Question Bank
    { name: 'Offer & Onboarding',        page: 'OnboardingCenter' },   // Offers·Checklist·Employee creation
    { name: 'Employee',                  separator: true },
    // The recruiter's own action queue. It used to lead the menu (§25 of the
    // 2026-09-27 brief); the owner's 2026-11-23 menu order puts admin pages
    // first and personal pages last in every submenu.
    { name: 'My Work',                   page: 'RecruitmentWorkQueue' },

    // ── Consolidated into the hubs above (2026-09-16 IA pass) ──────────
    // These rows are NOT drawn in the sidebar — Sidebar.jsx skips any entry
    // carrying `inHub`. They stay here because getSectionForPage() walks
    // NAV_ITEMS: drop them and each page silently becomes section-less,
    // which makes canRoleAccessPageBySection wave it through for every
    // role. Keeping them preserves the section gate exactly, and TabHub
    // re-checks each tab with canRoleOpenPage() before drawing it.
    // ── Pages reached through a hub tab, so getSectionForPage() resolves them ──
    // These seven had NO entry here at all before 2026-09-27 — not even an `inHub`
    // row — so getSectionForPage() returned null for each and
    // canRoleAccessPageBySection() waved them past the section allowlist. The
    // `recruitment` module gate still applied, so it was an allowlist bypass and
    // not an authz hole. Sidebar.jsx skips any row carrying `inHub`, so these draw
    // no menu entries.
    //
    // `inHub` is a CLAIM, not a label: nav.hubs.test.jsx reads the named hub's
    // exported TABS and fails if the page is not one of them, because a row marked
    // inHub that is not a tab is reachable by no click at all. Every row below is
    // a real tab of the hub it names.
    //
    // NOT listed here, deliberately:
    //  · CandidateDetail, CandidateScreening — drill-downs
    //    reached by clicking a record, not tabs. Tab membership is the only
    //    mechanism this codebase has for resolving a page's section, so these
    //    two keep the pre-existing `section === null` behaviour; the
    //    `recruitment` module gate still covers them.
    //  · AllCandidates, ResumeDatabase, RecruiterDashboard (Pipeline Snapshot),
    //    InterviewFeedback — deleted 2026-11-17 (recruitment page audit: duplicate
    //    candidate lists, a third overview screen, and a feedback tab that could
    //    never load). Candidates + Candidate Detail, My Work + Dashboard, and the
    //    interview timeline on Candidate Detail replace them.
    { name: 'CandidateWorkbench',        page: 'CandidateWorkbench', inHub: 'Candidates' },
    { name: 'CandidatePipeline',         page: 'CandidatePipeline', inHub: 'Candidates' },
    { name: 'JobRequisitionPipeline',    page: 'JobRequisitionPipeline', inHub: 'Jobs' },

    { name: 'InterviewScheduler',        page: 'InterviewScheduler', inHub: 'InterviewCenter' },
    { name: 'InterviewQuestionBank',     page: 'InterviewQuestionBank', inHub: 'InterviewCenter' },
    { name: 'SalaryCalculator',          page: 'SalaryCalculator', inHub: 'OnboardingCenter' },   // HR offer calculator (9 Dec 26)
    { name: 'OfferManagement',           page: 'OfferManagement', inHub: 'OnboardingCenter' },
    { name: 'OnboardingChecklist',       page: 'OnboardingChecklist', inHub: 'OnboardingCenter' },
    { name: 'EmployeeAutoCreation',      page: 'EmployeeAutoCreation', inHub: 'OnboardingCenter' },
    { name: 'HiringForecasts',           page: 'HiringForecasts', inHub: 'HiringAdmin' },
    { name: 'RecruitmentReports',        page: 'RecruitmentReports', inHub: 'HiringAdmin' },
    { name: 'EmailTemplates',            page: 'EmailTemplates', inHub: 'HiringAdmin' },
    { name: 'RecruitmentSettings',       page: 'RecruitmentSettings', inHub: 'HiringAdmin' },
    { name: 'CareersPageAdmin',          page: 'CareersPageAdmin', inHub: 'Jobs' },   // Careers Website tab (11-17)
  ]},

  { name: 'Employees', icon: <FaUsers />, module: 'employees', submenu: [
    { name: 'Dashboard',           page: 'EmployeesDashboard' },
    { name: 'All Employees',       page: 'EmployeesData' },
    { name: 'Ex-Employees',        page: 'ExEmployees' },
    // Its own `module: 'bgv'` so the row is hidden from a role that holds
    // employees:view but no BGV grant — the group gate alone would have shown it
    // to every manager and then dead-ended them on Access Denied, which is the
    // sidebar/route mismatch the 2026-09-16 browser sweep found on the HR menu.
    { name: 'Background Verification', page: 'BackgroundVerification', module: 'bgv' },
    // Employee Reports (Workforce Analytics & Reports) lives under HR, not here —
    // see the HR group below for why.
    // EmployeeMasters is deliberately NOT a row here: it is reached from
    // All Employees → "Manage Employee Masters" and from Settings → Master Data.
  ]},

  { name: 'HR', icon: <FaUserTie />, module: 'hr', submenu: [
    // Employee Directory is NOT a row here any more: it is the company phonebook,
    // not an HR process, and it sits beside Org Chart below (its own section).
    { name: 'Admin',                     separator: true },
    // payroll:view (PC-01 closure) — hr_exec, manager and employee hold the HR
    // section but not payroll; their API calls here were all 403.
    { name: 'Payroll Center',            page: 'PayrollCenter', module: 'payroll' },
    // Workforce Analytics & Reports needs hr:view (its data endpoint does), so it
    // belongs to the section the hr:view roles hold. It used to sit under
    // Employees, which hr_exec / hr_manager / payroll_admin do not have in
    // ROLE_SECTION_ALLOWLIST — so the menu hid it from them AND
    // canRoleAccessPageBySection refused the direct URL, although each holds
    // hr:view. getSectionForPage() resolves a page to the FIRST group that
    // lists it, so it must appear in this group only.
    { name: 'Workforce Analytics & Reports', page: 'EmployeeReports', module: 'hr' },
    // Own `module` (§209): talent ratings are confidential, so the row shows
    // only to succession:view holders (hr, hr_manager, admin, super_admin by
    // default; any other role by explicit grant in Roles Setup). Everyone else
    // in this section — employee, manager, hr_exec — no longer sees it, and
    // Layout refuses the URL.
    { name: 'Succession Center',         page: 'SuccessionCenter', module: 'succession' },
    // Who heads each department: probation reviewer, first gate-pass approver
    // and manager access to the department's records. Was a panel inside
    // Probation Management (2026-11-11). hr:view reads, hr:edit changes.
    { name: 'Department Heads',          page: 'DepartmentHeads' },
    { name: 'Employee Records',          page: 'EmployeeRecords' },   // Assets·Policies·HR Documents
    { name: 'Announcements',             page: 'Announcements' },
    // Interns are not employees, so this is an HR row, not an Employees row.
    // Its own `module` because the HR section is also held by payroll_admin,
    // manager and employee, none of whom hold internships:view — Sidebar.jsx
    // drops an HR row whose module the caller cannot view, and Layout.jsx's
    // route gate refuses the page itself.
    { name: 'Internships',               page: 'Internships', module: 'internships' },
    { name: 'Manager',                   separator: true },
    // Probation and exit are separate workflows (an employee being confirmed vs
    // one leaving), so each has its own row. Probation used to be a tab of the
    // 'Exit & Probation' hub; the hub key ExitCenter is kept — it is the Exit
    // Management page now — so bookmarks and Page Access grants still resolve.
    { name: 'Probation Management',      page: 'Probation' },
    // exit:view (B4, migration 20261116000005): Roles Setup decides who sees it.
    { name: 'Exit Management',           page: 'ExitCenter', module: 'exit' },   // Exits & settlement·Offboarding checklist
    // Gate passes and visitor management had no link anywhere: /BiometricAccess
    // redirected to AttendanceSettings?tab=devices, which renders DeviceManagement
    // and covers none of it. Filed under HR because the page, its backend module
    // (hr/biometric.routes.js) and this section all agree — putting the row under
    // Attendance instead would leave getSectionForPage() resolving 'Attendance'
    // while the file's folder module stays 'hr'.
    // §272: its own `module` — gate_access (view = the registers). The page
    // was BiometricAccess (now a redirect route, gated on gate_access too);
    // its attendance-import tab moved to Attendance → Punch Import.
    { name: 'Gate Pass & Visitors',      page: 'GatePassVisitors', module: 'gate_access' },   // Gate passes·Material passes·Visitors
    { name: 'Employee',                  separator: true },
    // An employee-only login sees these four as top-level rows directly under
    // Home (Sidebar.jsx promotes HR's self-service rows), in this order.
    { name: 'My Dashboard',              page: 'EmployeeDashboard' },
    // employeeLinkOnly: a login with no employee (a system administrator) has no
    // record to show, so Sidebar.jsx drops the row; the URL says why it is empty.
    { name: 'My Details',                page: 'MyEmployeeRecord', employeeLinkOnly: true },
    // My Payslip moved here from Finance (2 Dec 26): it is the employee's own page.
    { name: 'My Payslip',                page: 'PayslipViewer', employeeLinkOnly: true },
    // Request a gate pass / material pass, pre-register visitors (§272).
    { name: 'My Gate Passes',            page: 'MyGatePasses', employeeLinkOnly: true },
    // Own trainings, tests, certificates and skills (Learning Center, 2026-11-18).
    { name: 'My Learning',               page: 'MyLearning', employeeLinkOnly: true },

    // ── Consolidated into the hubs above (2026-09-16 IA pass) ──────────
    // These rows are NOT drawn in the sidebar — Sidebar.jsx skips any entry
    // carrying `inHub`. They stay here because getSectionForPage() walks
    // NAV_ITEMS: drop them and each page silently becomes section-less,
    // which makes canRoleAccessPageBySection wave it through for every
    // role. Keeping them preserves the section gate exactly, and TabHub
    // re-checks each tab with canRoleOpenPage() before drawing it.
    { name: 'EmployeeAssets',            page: 'EmployeeAssets', inHub: 'EmployeeRecords' },
    { name: 'DeviceInventory',           page: 'DeviceInventory', inHub: 'EmployeeRecords' },
    { name: 'Policies',                  page: 'Policies', inHub: 'EmployeeRecords' },
    { name: 'Downloads',                 page: 'Downloads', inHub: 'EmployeeRecords' },
    { name: 'Offboarding',              page: 'Offboarding', inHub: 'ExitCenter' },
    { name: 'ExitManagement',            page: 'ExitManagement', inHub: 'ExitCenter' },
  ]},

  { name: 'Attendance', icon: <FaCalendarCheck />, module: 'attendance', submenu: [
    { name: 'Admin',                     separator: true },
    // Shift Calendar and Punch Machines are Configuration tabs (owner, 2026-11-19: fewer menu rows).
    { name: 'Configuration',             page: 'AttendanceConfig' },   // Shifts·Shift Calendar·Punch Machines·Work Centres·Geo Fencing·Settings
    // Month close: totals each employee's month (present, LOP, OT), locks it
    // and hands it to Payroll Center. It was hidden inside Configuration.
    { name: 'Payroll Sync',              page: 'PayrollSync', module: 'attendance', moduleActions: ['edit'] },
    { name: 'Reports',                   page: 'AttendanceReportsHub' },
    { name: 'Audit Logs',                page: 'AttendanceAuditLogs' },
    { name: 'Manager',                   separator: true },
    { name: 'Live Workforce',            page: 'LiveWorkforceDashboard' },
    { name: 'Team Attendance',           page: 'TeamAttendance' },
    { name: 'Approvals',                 page: 'AttendanceApprovals' },   // Regularization·Overtime·Shift change·Comp off·Delegation
    // Daily contract-labour attendance is an everyday task, not configuration (owner, 2026-11-19).
    { name: 'Contract Labour',           page: 'ContractLabour' },
    { name: 'Employee',                  separator: true },
    // §278 (owner, 2026-11-18): QR Attendance removed; office staff punch on
    // the machine, field staff in My Attendance (camera + GPS).
    { name: 'My Attendance',             page: 'AttendanceDashboard' },

    // ── Consolidated into the hubs above (2026-09-16 IA pass) ──────────
    // These rows are NOT drawn in the sidebar — Sidebar.jsx skips any entry
    // carrying `inHub`. They stay here because getSectionForPage() walks
    // NAV_ITEMS: drop them and each page silently becomes section-less,
    // which makes canRoleAccessPageBySection wave it through for every
    // role. Keeping them preserves the section gate exactly, and TabHub
    // re-checks each tab with canRoleOpenPage() before drawing it.
    { name: 'RegularizationApprovals',   page: 'RegularizationApprovals', inHub: 'AttendanceApprovals' },
    { name: 'OvertimeApprovals',         page: 'OvertimeApprovals', inHub: 'AttendanceApprovals' },
    { name: 'ShiftChangeApprovals',      page: 'ShiftChangeApprovals', inHub: 'AttendanceApprovals' },
    { name: 'ApprovalDelegation',        page: 'ApprovalDelegation', inHub: 'AttendanceApprovals' },
    // Comp off moved from Leaves to Attendance → Approvals (owner, 2026-11-19).
    { name: 'CompOff',                   page: 'CompOff', inHub: 'AttendanceApprovals' },
    { name: 'Shifts',                    page: 'Shifts', inHub: 'AttendanceConfig' },
    { name: 'ShiftCalendar',             page: 'ShiftCalendar', inHub: 'AttendanceConfig' },
    // Punch machines: add/configure devices, sync now / automatic sync, CSV
    // import and the punch log. moduleActions: only attendance:edit holders.
    { name: 'PunchImport',               page: 'PunchImport', inHub: 'AttendanceConfig', module: 'attendance', moduleActions: ['edit'] },
    { name: 'WorkCentres',               page: 'WorkCentres', inHub: 'AttendanceConfig' },
    { name: 'GeoFencing',                page: 'GeoFencing', inHub: 'AttendanceConfig' },
    { name: 'GeneralSettings',           page: 'GeneralSettings', inHub: 'AttendanceConfig' },
    { name: 'AttendanceAnalytics',       page: 'AttendanceAnalytics', inHub: 'AttendanceReportsHub' },
    { name: 'MonthlyAttendanceReport',   page: 'MonthlyAttendanceReport', inHub: 'AttendanceReportsHub' },
    { name: 'LateArrivals',              page: 'LateArrivals', inHub: 'AttendanceReportsHub' },
    { name: 'GeoViolationsReport',       page: 'GeoViolationsReport', inHub: 'AttendanceReportsHub' },
    { name: 'AttendanceReports',         page: 'AttendanceReports', inHub: 'AttendanceReportsHub' },
  ]},

  { name: 'Leaves', icon: <FaUmbrellaBeach />, module: 'leaves', submenu: [
    { name: 'Admin',             separator: true },
    { name: 'All Leaves',        page: 'AllLeaves' },
    { name: 'Leave Reports',     page: 'LeaveReports' },
    { name: 'Encashment',        page: 'LeaveEncashment' },
    { name: 'Leave Settings',    page: 'LeaveSettings' },
    { name: 'Manager',           separator: true },
    { name: 'Leave Approvals',   page: 'LeaveApprovals' },
    // Team Leaves removed 2026-11-23: it was a second menu row for Leave
    // Approvals → Team View. The TeamLeaves route key stays (like
    // HRApprovalLeave) so old links still open that tab.
    // Company-wide (GET /leaves/calendar returns everyone's leave), so it is
    // a manager view, not self-service — see EMPLOYEE_SELF_SERVICE_PAGES.
    { name: 'Leave Calendar',    page: 'LeaveCalendar' },
    { name: 'Employee',          separator: true },
    { name: 'My Leaves',         page: 'MyLeaves' },
    { name: 'Apply Leave',       page: 'ApplyLeave' },
    { name: 'Holiday Calendar',  page: 'HolidayCalendar' },
  ]},

  { name: 'Timesheets', icon: <FaClock />, module: 'timesheets', submenu: [
    { name: 'Admin',               separator: true },
    { name: 'Utilization Report',  page: 'UtilizationReport' },
    { name: 'Weekly Report',       page: 'WeeklyProductionReport' },
    { name: 'Settings',            page: 'TimesheetSettings' },
    { name: 'Manager',             separator: true },
    { name: 'All Timesheets',      page: 'Timesheets' },
    { name: 'Approvals',           page: 'TimesheetApprovals' },
    { name: 'Employee',            separator: true },
    { name: 'My Timesheet',        page: 'MyTimesheet' },
    // 'My Analytics' row removed 2026-11-25 (Timesheet audit): its hours /
    // leave / travel charts repeat My Timesheet and My Dashboard, and its
    // "missed timesheet days" table no longer means anything now that a week
    // fills itself from attendance and is auto-submitted. Already gone from the
    // employee menu since 11-11; the route stays so old links still open.
  ]},

  // Eight of these twelve pages (Review Cycles, KRA, OKR, Calibration,
  // Increment, Promotion, Dashboard, Reports) were built, routed and gated —
  // EMPLOYEE_SELF_SERVICE_PAGES already names them as "manager/HR-only" — but
  // carried no link anywhere in the app: no NAV row, no hub tab, no setPage
  // call. Added 2026-09-16. The self-service three sit last, per the house
  // order (admin → manager → employee).
  { name: 'Performance', icon: <FaTrophy />, module: 'performance', submenu: [
    { name: 'Admin',                     separator: true },
    { name: 'Insights & Setup',          page: 'PerformanceInsights' },   // Dashboard·Reports·Settings
    { name: 'Talent Decisions',          page: 'TalentDecisions' },   // Final Approval·Calibration·Increment·Promotion
    { name: 'Manager',                   separator: true },
    { name: 'Cycles & Goals',            page: 'PerformanceManage' },   // Team·Cycles·KRA templates
    { name: 'Employee',                  separator: true },
    { name: 'My Reviews',                page: 'PerformanceReviews' },
    { name: 'Goals & KPIs',              page: 'Goals' },
    { name: '360° Feedback',             page: 'Feedback360' },

    // ── Consolidated into the hubs above (2026-09-16 IA pass) ──────────
    // These rows are NOT drawn in the sidebar — Sidebar.jsx skips any entry
    // carrying `inHub`. They stay here because getSectionForPage() walks
    // NAV_ITEMS: drop them and each page silently becomes section-less,
    // which makes canRoleAccessPageBySection wave it through for every
    // role. Keeping them preserves the section gate exactly, and TabHub
    // re-checks each tab with canRoleOpenPage() before drawing it.
    { name: 'TeamPerformance',           page: 'TeamPerformance', inHub: 'PerformanceManage' },
    { name: 'ReviewCycleManager',        page: 'ReviewCycleManager', inHub: 'PerformanceManage' },
    { name: 'KRAManagement',             page: 'KRAManagement', inHub: 'PerformanceManage' },
    { name: 'FinalApproval',             page: 'FinalApproval', inHub: 'TalentDecisions' },
    { name: 'CalibrationCenter',         page: 'CalibrationCenter', inHub: 'TalentDecisions' },
    { name: 'IncrementDashboard',        page: 'IncrementDashboard', inHub: 'TalentDecisions' },
    { name: 'IncrementPlanning',         page: 'IncrementPlanning', inHub: 'TalentDecisions' },
    { name: 'PromotionPlanning',         page: 'PromotionPlanning', inHub: 'TalentDecisions' },
    { name: 'PerformanceDashboard',      page: 'PerformanceDashboard', inHub: 'PerformanceInsights' },
    { name: 'PerformanceReports',        page: 'PerformanceReports', inHub: 'PerformanceInsights' },
    { name: 'PerformanceSettings',       page: 'PerformanceSettings', inHub: 'PerformanceInsights' },
  ]},

  // Learning Center consolidated 2026-11-18 (10 rows → 8). Skill Matrix and
  // Competency Framework are one page; Trainer Management is a tab of L&D
  // Setup (inHub row below). SkillMatrix / CompetencyFramework are redirect-only
  // routes, gated on `training`, to the one Skills & Competencies page.
  { name: 'Learning Center', icon: <FaGraduationCap />, submenu: [
    { name: 'Admin',               separator: true },
    { name: 'L&D Dashboard',       page: 'LearningDashboard' },
    { name: 'Reports',             page: 'TrainingReports' },
    { name: 'L&D Setup',           page: 'LNDSettings' },
    { name: 'Manager',             separator: true },
    { name: 'Trainings',           page: 'LearningDevelopment' },
    { name: 'Learning Paths',      page: 'LearningPaths' },
    { name: 'Assessments',         page: 'AssessmentCenter' },
    { name: 'Skills & Competencies', page: 'SkillsCompetencies' },
    { name: 'Certifications',      page: 'CertificationManagement' },
    { name: 'TrainerManagement',   page: 'TrainerManagement', inHub: 'LNDSettings' },
  ]},

  { name: 'Travel Desk', icon: <FaPlane />, submenu: [
    { name: 'Admin',                     separator: true },
    { name: 'Dashboard',                 page: 'TravelDashboard' },
    { name: 'Insights & Policy',         page: 'TravelInsights' },   // Command·Analytics·Reports·Audit·Policy
    { name: 'Manager',                   separator: true },
    { name: 'Travel Approvals',          page: 'TravelApprovals' },
    { name: 'Employee',                  separator: true },
    { name: 'My Travel',                 page: 'MyTravel' },   // Requests·Bookings·Advances·Calendar
    { name: 'Expenses',                  page: 'TravelExpenseCenter' },   // Claims·Payment
    { name: 'Visit Reports',             page: 'TravelVisits' },   // Customer Visits merged in (26 Nov 26)

    // ── Consolidated into the hubs above (2026-09-16 IA pass) ──────────
    // These rows are NOT drawn in the sidebar — Sidebar.jsx skips any entry
    // carrying `inHub`. They stay here because getSectionForPage() walks
    // NAV_ITEMS: drop them and each page silently becomes section-less,
    // which makes canRoleAccessPageBySection wave it through for every
    // role. Keeping them preserves the section gate exactly, and TabHub
    // re-checks each tab with canRoleOpenPage() before drawing it.
    { name: 'TravelRequests',            page: 'TravelRequests', inHub: 'MyTravel' },
    { name: 'ExpenseClaims',             page: 'ExpenseClaims', inHub: 'TravelExpenseCenter' },
    { name: 'TravelAdvances',            page: 'TravelAdvances', inHub: 'MyTravel' },
    { name: 'TravelBookings',            page: 'TravelBookings', inHub: 'MyTravel' },
    { name: 'VisitReports',              page: 'VisitReports', inHub: 'TravelVisits' },
    { name: 'TravelCalendar',            page: 'TravelCalendar', inHub: 'MyTravel' },
    { name: 'TravelPayment',             page: 'TravelPayment', inHub: 'TravelExpenseCenter' },
    { name: 'TravelAudit',               page: 'TravelAudit', inHub: 'TravelInsights' },
    { name: 'TravelCommandCenter',       page: 'TravelCommandCenter', inHub: 'TravelInsights' },
    { name: 'TravelAnalytics',           page: 'TravelAnalytics', inHub: 'TravelInsights' },
    { name: 'TravelReports',             page: 'TravelReports', inHub: 'TravelInsights' },
    { name: 'TravelBudgets',             page: 'TravelBudgets', inHub: 'TravelInsights' },
    { name: 'TravelPolicyEngine',        page: 'TravelPolicyEngine', inHub: 'TravelInsights' },
  ]},

  { name: 'Org Chart', icon: <FaSitemap />, page: 'OrgChart' },

  // The read-only company phonebook (GET /employees/directory). Moved out of the
  // HR submenu: it was a second employee list there, and HR is for HR processes.
  // Its OWN section, not a row inside 'Org Chart', because nearly every role
  // holds 'Org Chart' and the phonebook's audience is exactly the six roles that
  // held 'HR' (ROLE_SECTION_ALLOWLIST lists it for each). Anyone who can open
  // All Employees is sent there instead and never sees this row — see
  // canOpenEmployeeMaster() in menuCatalog.js, used by Sidebar.jsx and Layout.jsx.
  { name: 'Employee Directory', icon: <FaAddressBook />, page: 'EmployeeDirectory' },

  { divider: true, section: 'Tools' },

  { name: 'e-Signatures', icon: <FaFileSignature />, submenu: [
    { name: 'My Signature',        page: 'MySignature' },
    { name: 'Sign & Send',         page: 'DocumentSigning' },
    { name: 'Document Vault',      page: 'DocumentMaster' },
  ]},

  // Standalone item (no submenu) — visible to every role incl. employees;
  // admin-only tabs are gated inside the page itself.
  { name: 'QR Codes', icon: <FaQrcode />, page: 'QRCodeStudio' },

  { divider: true, section: 'Administration' },

  // NOTE: there is deliberately no 'User Management' group here. Users, Roles
  // and Approver Chains are TABS of Settings → Access Control, and this group
  // mounted the very same three components a second time. Two doors onto one
  // screen is how the role list, the department list and the permission matrix
  // drifted apart in the first place — each door grew its own copy. The pages
  // stay routable (see SUPER_ADMIN_ONLY_PAGES in menuCatalog.js) so existing
  // bookmarks and setPage('UserSetup') calls still resolve; they just are not
  // advertised as a second home.

  { name: 'Settings', icon: <FaCog />, page: 'SettingsCenter', submenu: [
    // The group's own page must stay the first row: tapping a parent that has
    // both a page and a submenu opens the panel (Sidebar.jsx), so this row is
    // the only way to reach it on touch devices. It is not a duplicate.
    { name: 'Admin',                     separator: true },
    { name: '⚙ Settings Center',         page: 'SettingsCenter' },
    { name: 'Setup Center',              page: 'SetupCenter' },
    { name: 'Company Setup',             page: 'CompanySetup' },   // Profile·Branches·Org·Brand Vault
    { name: 'Access Control',            page: 'AccessControl' },
    { name: 'Master Data',               page: 'MasterDataCenter' },   // Masters·Products·Documents·Order Policy·Asset Maintenance
    { name: 'Workflow Builder',          page: 'WorkflowBuilder' },
    { name: 'Approval Workflows',        page: 'ApprovalWorkflows' },   // who approves what (15 Dec 26)
    { name: 'Setup Notifications',       page: 'SetupNotifications' },
    { name: 'Platform & Integrations',   page: 'PlatformCenter' },   // System·Integrations·Tally·Zoho·API·DB
    { name: 'Mail Review',               page: 'MailReview' },       // company e-mail IDs — super admin only (8 Dec 26)
    { name: 'Employee',                  separator: true },
    { name: 'User Preferences',          page: 'UserPreferences' },

    // ── Consolidated into the hubs above (2026-09-16 IA pass) ──────────
    // These rows are NOT drawn in the sidebar — Sidebar.jsx skips any entry
    // carrying `inHub`. They stay here because getSectionForPage() walks
    // NAV_ITEMS: drop them and each page silently becomes section-less,
    // which makes canRoleAccessPageBySection wave it through for every
    // role. Keeping them preserves the section gate exactly, and TabHub
    // re-checks each tab with canRoleOpenPage() before drawing it.
    { name: 'CompanyProfile',            page: 'CompanyProfile', inHub: 'CompanySetup' },
    { name: 'BranchManagement',          page: 'BranchManagement', inHub: 'CompanySetup' },
    { name: 'OrganizationSetup',         page: 'OrganizationSetup', inHub: 'CompanySetup' },
    { name: 'BrandVault',                page: 'BrandVault', inHub: 'CompanySetup' },
    { name: 'MasterSetup',               page: 'MasterSetup', inHub: 'MasterDataCenter' },
    { name: 'ProductSetup',              page: 'ProductSetup', inHub: 'MasterDataCenter' },
    { name: 'DocumentSetup',             page: 'DocumentSetup', inHub: 'MasterDataCenter' },
    { name: 'OrderPolicy',               page: 'OrderPolicy', inHub: 'MasterDataCenter' },
    { name: 'AssetMaintenance',          page: 'AssetMaintenance', inHub: 'MasterDataCenter' },
    { name: 'SystemSettings',            page: 'SystemSettings', inHub: 'PlatformCenter' },
    { name: 'IntegrationsHub',           page: 'IntegrationsHub', inHub: 'PlatformCenter' },
    { name: 'TallyIntegration',          page: 'TallyIntegration', inHub: 'PlatformCenter' },
    { name: 'APIDocumentation',          page: 'APIDocumentation', inHub: 'PlatformCenter' },
    { name: 'DatabaseTest',              page: 'DatabaseTest', inHub: 'PlatformCenter' },
  ]},

  { name: 'Audit Logs',    icon: <FaHistory />, page: 'AuditLogs' },
];