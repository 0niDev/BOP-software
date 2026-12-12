import { useEffect, useState } from "react";
import { api, getToken, setToken } from "./api";
import Layout from "./components/Layout";
import { PageVisibleProvider } from "./lib/pageVisibility";
import AccountsPage from "./pages/AccountsPage";
import AssetsPage from "./pages/AssetsPage";
import BalanceReportPage from "./pages/BalanceReportPage";
import BankerPaymentsPage from "./pages/BankerPaymentsPage";
import BankingPage from "./pages/BankingPage";
import DashboardPage from "./pages/DashboardPage";
import DeletedRecordsPage from "./pages/DeletedRecordsPage";
import ExpensesPage from "./pages/ExpensesPage";
import ItemPricesPage from "./pages/ItemPricesPage";
import ItemsPage from "./pages/ItemsPage";
import JournalVouchersPage from "./pages/JournalVouchersPage";
import LoginPage from "./pages/LoginPage";
import ManufacturingPage from "./pages/ManufacturingPage";
import MaterialsConsumptionPage from "./pages/MaterialsConsumptionPage";
import NotesPage from "./pages/NotesPage";
import PartiesPage from "./pages/PartiesPage";
import PaymentsPage from "./pages/PaymentsPage";
import PurchaseInvoicesPage from "./pages/PurchaseInvoicesPage";
import ReturnsPage from "./pages/ReturnsPage";
import SalesInvoicesPage from "./pages/SalesInvoicesPage";
import SettingsPage from "./pages/SettingsPage";
import TrialBalancePage from "./pages/TrialBalancePage";
import UsersPage from "./pages/UsersPage";
import { applyTheme } from "./theme";
import type { User } from "./types";

const USER_KEY = "bop-erp.user";

function loadUser(): User | null {
  const raw = localStorage.getItem(USER_KEY);
  if (!raw || !getToken()) return null;
  try {
    return JSON.parse(raw) as User;
  } catch {
    return null;
  }
}

export type ReportPage =
  | "reports"
  | "listing"
  | "report-trial-balance"
  | "report-account-ledger"
  | "report-party-ledger"
  | "report-party-ledger-all"
  | "report-payables"
  | "report-receivables"
  | "report-party-product-sales"
  | "report-party-product-purchases"
  | "report-cash-book"
  | "report-customer-recovery"
  | "report-expenses"
  | "report-journal-vouchers"
  | "report-profit-loss"
  | "report-balance-sheet"
  | "report-export";

export type Page =
  | "dashboard"
  | "sales"
  | "purchases"
  | "parties"
  | "items"
  | "item-prices"
  | "payments"
  | "manufacturing"
  | "materials-consumption"
  | "expenses"
  | "banking"
  | "banker-payments"
  | "returns"
  | "assets"
  | "accounts"
  | "journal"
  | "notes"
  | ReportPage
  | "users"
  | "settings"
  | "deleted";

function isReportPage(page: Page): page is ReportPage {
  return page === "reports" || page === "listing" || page.startsWith("report-");
}

/** The Banker role is confined to its own display-only payments module. */
const BANKER_PAGES: readonly Page[] = ["banker-payments"];

export default function App() {
  const [user, setUser] = useState<User | null>(loadUser);
  const isBanker = user?.roleName === "Banker";
  const restrictedTo = isBanker ? BANKER_PAGES : undefined;
  const homePage: Page = isBanker ? "banker-payments" : "dashboard";
  const [page, setPage] = useState<Page>(homePage);
  // Visited pages stay mounted (hidden) so in-progress forms survive tab switches.
  const [visited, setVisited] = useState<Page[]>([homePage]);
  const mountedPages = (visited.includes(page) ? visited : [...visited, page]).filter(
    (mounted) => !restrictedTo || restrictedTo.includes(mounted),
  );

  // Remember every page that has been opened so it can keep its state while hidden.
  useEffect(() => {
    setVisited((current) => (current.includes(page) ? current : [...current, page]));
  }, [page]);

  // A restricted user always lands back on their only module.
  useEffect(() => {
    if (isBanker && page !== "banker-payments") setPage("banker-payments");
  }, [isBanker, page]);

  // Apply the stored appearance theme for the signed-in session.
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    api
      .settings()
      .then((all) => {
        if (cancelled) return;
        applyTheme(all.APPEARANCE?.theme_name);
      })
      .catch(() => applyTheme("dark"));
    return () => {
      cancelled = true;
    };
  }, [user]);

  // "system" theme follows the OS preference while the app is open.
  useEffect(() => {
    if (!user || !window.matchMedia) return;
    const media = window.matchMedia("(prefers-color-scheme: light)");
    const listener = () => {
      if (document.documentElement.dataset.themeSource === "system") applyTheme("system");
    };
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  }, [user]);

  // Signed out: the login screen always uses the dark palette.
  useEffect(() => {
    if (!user) applyTheme("dark");
  }, [user]);

  if (!user) {
    return (
      <LoginPage
        onLogin={(loggedIn, token) => {
          setToken(token);
          localStorage.setItem(USER_KEY, JSON.stringify(loggedIn));
          setUser(loggedIn);
          const home: Page = loggedIn.roleName === "Banker" ? "banker-payments" : "dashboard";
          setVisited([home]);
          setPage(home);
        }}
      />
    );
  }

  return (
    <Layout
      user={user}
      page={page}
      restrictedTo={restrictedTo}
      onNavigate={setPage}
      onLogout={() => {
        setToken(null);
        localStorage.removeItem(USER_KEY);
        setVisited([]);
        setPage("dashboard");
        setUser(null);
      }}
    >
      {mountedPages
        .filter((mounted) => !isReportPage(mounted))
        .map((mounted) => (
          <div
            key={mounted}
            data-page-active={mounted === page ? "" : undefined}
            hidden={mounted !== page}
          >
            <PageVisibleProvider visible={mounted === page}>
              {renderPage(mounted, setPage)}
            </PageVisibleProvider>
          </div>
        ))}
      {isReportPage(page) && (
        <div data-page-active="">
          {page === "report-payables" || page === "report-receivables" ? (
            <BalanceReportPage
              kind={page === "report-payables" ? "payables" : "receivables"}
            />
          ) : (
            <TrialBalancePage section={page} />
          )}
        </div>
      )}
    </Layout>
  );
}

function renderPage(target: Page, onNavigate: (page: Page) => void) {
  switch (target) {
    case "dashboard": return <DashboardPage onNavigate={onNavigate} />;
    case "sales": return <SalesInvoicesPage />;
    case "purchases": return <PurchaseInvoicesPage />;
    case "parties": return <PartiesPage />;
    case "items": return <ItemsPage />;
    case "item-prices": return <ItemPricesPage />;
    case "payments": return <PaymentsPage />;
    case "manufacturing": return <ManufacturingPage />;
    case "materials-consumption": return <MaterialsConsumptionPage />;
    case "expenses": return <ExpensesPage />;
    case "banking": return <BankingPage />;
    case "banker-payments": return <BankerPaymentsPage />;
    case "returns": return <ReturnsPage />;
    case "assets": return <AssetsPage />;
    case "accounts": return <AccountsPage />;
    case "journal": return <JournalVouchersPage />;
    case "notes": return <NotesPage />;
    case "users": return <UsersPage />;
    case "settings": return <SettingsPage />;
    case "deleted": return <DeletedRecordsPage />;
    default: return null;
  }
}
