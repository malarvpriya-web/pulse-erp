import { lazy, Suspense, useState } from "react";
import { Routes, Route, Navigate, useNavigate, useLocation } from "react-router-dom";
import UpdateBanner from '@/components/UpdateBanner';
import { useAuth } from "@/context/AuthContext";
import Layout from "./components/Layout";
import Login from "./pages/Login";
import ForcePasswordChange from "./pages/ForcePasswordChange";
import ErrorBoundary from "./components/ErrorBoundary";

const SetupWizardPage        = lazy(() => import('@/features/settings/pages/SetupWizard'));
const PublicSigning          = lazy(() => import('@/features/documents/pages/PublicSigning'));
const CareersPortal          = lazy(() => import('@/features/recruitment/pages/CareersPortal'));
const VendorRegistration     = lazy(() => import('@/features/procurement/pages/VendorRegistration'));
const CustomerPortalDashboard = lazy(() => import('@/features/servicedesk/pages/CustomerPortalDashboard'));

// Old Payables page paths → the hub tab, keeping the query (?q= from
// Financial Reports' "open this supplier's bills" was dropped by a plain
// <Navigate>, and every path landed on the Bills tab).
function ToHubTab({ to, tab }) {
  const sp = new URLSearchParams(useLocation().search);
  sp.set('tab', tab);
  return <Navigate to={`${to}?${sp}`} replace />;
}

function App() {
  const { isLoggedIn, initializing, needsSetup, user } = useAuth();
  const mustChangePassword = isLoggedIn && user?.must_change_password === true;
  const [selectedEmployee, setSelectedEmployee] = useState(null);
  const navigate = useNavigate();
  const setPage = (pg, params) => {
    const base = pg === 'Home' ? '/' : `/${pg}`;
    if (params && Object.keys(params).length > 0) {
      navigate(`${base}?${new URLSearchParams(params).toString()}`);
    } else {
      navigate(base);
    }
  };

  if (initializing) {
    return <div style={{ padding: '50px', textAlign: 'center' }}>Loading...</div>;
  }

  return (
    <ErrorBoundary>
      {/* "A new version of Pulse is ready — Update now" on every page, Home included (9 Dec 26). */}
      <UpdateBanner />
      <Routes>
        <Route
          path="/login"
          element={isLoggedIn ? <Navigate to="/" replace /> : <Login />}
        />
        {/* Forced first-login password change — renders fullscreen, blocks the app
            until the temporary password is replaced. */}
        <Route
          path="/ForcePasswordChange"
          element={
            !isLoggedIn
              ? <Navigate to="/login" replace />
              : mustChangePassword
                ? <ForcePasswordChange />
                : <Navigate to="/" replace />
          }
        />
        {/* Public careers page — an applicant is not a user of this system, so this
            renders fullscreen with no sidebar, no topbar and no auth context. The
            portal key in the path is the revocable credential; everything it can
            reach is the anonymous /public/careers API. Without a route here the
            catch-all below would bounce every visitor to /login. */}
        <Route
          path="/careers/:portalKey"
          element={
            <Suspense fallback={<div style={{ padding: '50px', textAlign: 'center' }}>Loading…</div>}>
              <CareersPortal />
            </Suspense>
          }
        />
        {/* Public no-login signing surface — token-gated, renders fullscreen */}
        <Route
          path="/sign/:token"
          element={
            <Suspense fallback={<div style={{ padding: '50px', textAlign: 'center' }}>Loading…</div>}>
              <PublicSigning />
            </Suspense>
          }
        />
        {/* Vendor self-registration — public, no ERP login. Was unreachable before this
            route existed: the catch-all below redirects any unmatched path to /login
            when !isLoggedIn, so an anonymous vendor could never reach the wizard despite
            routes.jsx flagging it `public: true` (that flag was never consulted anywhere). */}
        <Route
          path="/VendorRegistration"
          element={
            <Suspense fallback={<div style={{ padding: '50px', textAlign: 'center' }}>Loading…</div>}>
              <VendorRegistration />
            </Suspense>
          }
        />
        {/* Customer self-service portal — has its own login form + JWT (portal_token,
            separate from the ERP session), same reachability gap as VendorRegistration above. */}
        <Route
          path="/CustomerPortalDashboard"
          element={
            <Suspense fallback={<div style={{ padding: '50px', textAlign: 'center' }}>Loading…</div>}>
              <CustomerPortalDashboard />
            </Suspense>
          }
        />
        {/* Wizard route renders fullscreen — no sidebar or topbar */}
        <Route
          path="/SetupWizard"
          element={
            !isLoggedIn
              ? <Navigate to="/login" replace />
              : mustChangePassword
                ? <Navigate to="/ForcePasswordChange" replace />
                : (
                  <Suspense fallback={<div style={{ padding: '50px', textAlign: 'center' }}>Loading…</div>}>
                    <SetupWizardPage setPage={setPage} />
                  </Suspense>
                )
          }
        />
        {/* Finance consolidation redirects — old page-key paths → consolidated pages.
            ChartOfAccounts/PeriodClosing/CostCenters were removed from this list
            2026-08-04: AccountingEngine has no tab covering any of the three, so the
            redirect made all three real, complete pages unreachable — see §24 in
            MODULE_FEATURE_CONNECTION_MANUAL.md. They now resolve normally via
            routes.jsx's ROUTES map like every other standalone page. */}
        <Route path="/JournalEntry"          element={<Navigate to="/FinanceAccounting" replace />} />
        <Route path="/FinancialStatements"   element={<Navigate to="/FinanceReports" replace />} />
        <Route path="/FinancialRatios"       element={<Navigate to="/FinanceReports" replace />} />
        <Route path="/CustomerOutstanding"   element={<ToHubTab to="/ReceivablesPage" tab="outstanding" />} />
        <Route path="/CreditNotes"           element={<ToHubTab to="/ReceivablesPage" tab="credit-notes" />} />
        <Route path="/InvoicesNew"           element={<ToHubTab to="/ReceivablesPage" tab="invoices" />} />
        <Route path="/SupplierOutstanding"   element={<ToHubTab to="/PayablesPage" tab="outstanding" />} />
        <Route path="/SupplierBills"         element={<ToHubTab to="/PayablesPage" tab="bills" />} />
        <Route path="/DebitNotes"            element={<ToHubTab to="/PayablesPage" tab="debit-notes" />} />
        <Route path="/ReportPurchase"        element={<ToHubTab to="/PayablesPage" tab="purchase-report" />} />
        <Route path="/PurchaseDashboard"     element={<ToHubTab to="/PayablesPage" tab="purchase-report" />} />
        <Route path="/BankAccounts"          element={<ToHubTab to="/BankCash" tab="bank" />} />
        <Route path="/PDCManagement"         element={<ToHubTab to="/PaymentBatch" tab="cheques" />} />
        <Route path="/DailyPaymentRequest"   element={<ToHubTab to="/PaymentBatch" tab="request" />} />
        <Route path="/PaymentsHub"           element={<ToHubTab to="/PaymentBatch" tab="batches" />} />
        <Route path="/ForexManagement"       element={<ToHubTab to="/FinanceAccounting" tab="forex" />} />
        <Route path="/AccountingEngine"      element={<ToHubTab to="/FinanceAccounting" tab="journals" />} />
        <Route path="/ChartOfAccounts"       element={<ToHubTab to="/FinanceAccounting" tab="coa" />} />
        <Route path="/PeriodClosing"         element={<ToHubTab to="/FinanceAccounting" tab="close" />} />
        <Route path="/CostCenters"           element={<ToHubTab to="/FinanceAccounting" tab="cc" />} />
        <Route path="/PaymentGateway"        element={<ToHubTab to="/ReceivablesPage" tab="collect" />} />
        <Route path="/BudgetVsActuals"       element={<Navigate to="/BudgetManagement" replace />} />
        {/* Tax & Compliance hub (1 Dec 26): the four tax pages are its tabs. */}
        <Route path="/GSTModule"             element={<Navigate to="/TaxManagement?tab=gst" replace />} />
        <Route path="/TDSManagement"         element={<Navigate to="/TaxManagement?tab=tds" replace />} />
        <Route path="/TCSManagement"         element={<Navigate to="/TaxManagement?tab=tcs" replace />} />
        <Route path="/ComplianceSettings"    element={<Navigate to="/FinanceSettings?tab=tax" replace />} />
        <Route path="/Tickets"              element={<Navigate to="/SupportDashboard" replace />} />

        {/* Attendance consolidation redirects (§278). Settings is one page in
            Attendance → Configuration; devices live on Punch Machines; QR
            punching and the browser face-recognition setup were removed. */}
        <Route path="/AttendanceSettings" element={<Navigate to="/AttendanceConfig?tab=settings" replace />} />
        <Route path="/GeneralSettings"    element={<Navigate to="/AttendanceConfig?tab=settings" replace />} />
        <Route path="/AttendancePolicies" element={<Navigate to="/AttendanceConfig?tab=settings" replace />} />
        <Route path="/ShiftManagement"    element={<Navigate to="/AttendanceConfig?tab=shifts"   replace />} />
        <Route path="/GeoFencing"         element={<Navigate to="/AttendanceConfig?tab=geo"      replace />} />
        <Route path="/DeviceManagement"   element={<Navigate to="/PunchImport"                   replace />} />
        <Route path="/FaceAttendance"     element={<Navigate to="/PunchImport"                   replace />} />
        <Route path="/QRAttendance"       element={<Navigate to="/AttendanceDashboard"           replace />} />
        {/* BiometricAccess is NOT a duplicate of the devices tab, and this
            redirect used to be one — same mistake as the ChartOfAccounts /
            PeriodClosing / CostCenters redirects removed above (§24). Its three
            tabs are Attendance Import, Gate Passes and Visitor Management;
            the devices tab rendered DeviceManagement, which covers
            /biometric/devices* only. So /gate-passes and /visitors — both with
            live tables and routes (hr/biometric.routes.js) — had no reachable
            screen anywhere in the app. Since §272 /BiometricAccess redirects
            (routes.jsx) to GatePassVisitors — the gate register — and the
            attendance import is Attendance → Punch Import. */}

        <Route
          path="/:page?"
          element={
            isLoggedIn
              ? mustChangePassword
                ? <Navigate to="/ForcePasswordChange" replace />
                : needsSetup
                  ? <Navigate to="/SetupWizard" replace />
                  : <Layout selectedEmployee={selectedEmployee} setSelectedEmployee={setSelectedEmployee} />
              : <Navigate to="/login" replace />
          }
        />
      </Routes>
    </ErrorBoundary>
  );
}

export default App;
