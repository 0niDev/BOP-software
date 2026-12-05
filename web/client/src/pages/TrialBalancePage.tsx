import { Fragment, useEffect, useState } from "react";
import type { ReportPage } from "../App";
import { api, ApiError } from "../api";
import BSFace from "../components/BSFace";
import PLFace from "../components/PLFace";
import SearchableSelect from "../components/SearchableSelect";
import { saveBlob } from "../lib/download";
import { formatDate, moneySide, sideOf } from "../lib/format";
import { usePageVisible } from "../lib/pageVisibility";
import { exportPeriods } from "../lib/periods";
import type { Account, AccountLedger, AccountLedgerRow, AccountType, AllPartyLedgers, BalanceSheet, CustomReport, CustomReportKind, CustomerRecoveryResult, ExpenseReportResult, JournalVoucherReportResult, LedgerEntry, Party, PartyBalance, PartyLedgerWithBalance, PartyProductSales, PartyType, ProfitAndLoss, TrialBalance, TrialBalanceRow } from "../types";

/** Chart-of-accounts order: assets, liabilities, equity, revenue, expenses. */
const COA_ORDER: AccountType[] = ["ASSET", "LIABILITY", "EQUITY", "REVENUE", "EXPENSE"];

/** Remembers the expense report's chosen format across visits. */
const EXPENSE_FORMAT_KEY = "bop.expenseReportFormat";

const TYPE_LABELS: Record<AccountType, string> = {
  ASSET: "Assets",
  LIABILITY: "Liabilities",
  EQUITY: "Equity",
  REVENUE: "Revenue",
  EXPENSE: "Expenses",
};

/** A trial balance account placed in the CoA tree. */
export interface TbTreeRow extends TrialBalanceRow {
  /** 0 for a top-level account, 1+ for a CoA sub-account. */
  depth: number;
  /** Has sub-accounts printed beneath it (a CoA "header"). */
  hasChildren: boolean;
}

export interface TbGroup {
  type: AccountType;
  rows: TbTreeRow[];
  closingDebit: number;
  closingCredit: number;
}

function byCode(a: TrialBalanceRow, b: TrialBalanceRow): number {
  return a.accountCode.localeCompare(b.accountCode, undefined, { numeric: true });
}

/**
 * The CoA page's organization applied to the trial balance: type sections in
 * CoA order, each a tree of accounts by parent (siblings in code order), plus a
 * closing subtotal per section. A sub-account whose parent is not in the rows
 * (hidden as zero, or filtered out) prints as a root instead of disappearing.
 */
export function groupTbRows(rows: TrialBalanceRow[]): TbGroup[] {
  return COA_ORDER.flatMap((type) => {
    const typeRows = rows.filter((row) => row.accountType === type);
    if (typeRows.length === 0) return [];

    const byId = new Map(typeRows.map((row) => [row.accountId, row]));
    const childrenByParent = new Map<number, TrialBalanceRow[]>();
    for (const row of typeRows) {
      const parentId = row.parentAccountId;
      if (parentId == null || parentId === row.accountId || !byId.has(parentId)) continue;
      const siblings = childrenByParent.get(parentId) ?? [];
      siblings.push(row);
      childrenByParent.set(parentId, siblings);
    }
    for (const siblings of childrenByParent.values()) siblings.sort(byCode);

    const isRoot = (row: TrialBalanceRow): boolean => {
      const parentId = row.parentAccountId;
      return parentId == null || parentId === row.accountId || !byId.has(parentId);
    };

    const laidOut: TbTreeRow[] = [];
    const placed = new Set<number>();
    const walk = (row: TrialBalanceRow, depth: number): void => {
      if (placed.has(row.accountId)) return;
      placed.add(row.accountId);
      const children = childrenByParent.get(row.accountId) ?? [];
      laidOut.push({ ...row, depth, hasChildren: children.length > 0 });
      for (const child of children) walk(child, depth + 1);
    };
    for (const root of typeRows.filter(isRoot).sort(byCode)) walk(root, 0);
    // Defensive: a parent cycle leaves rows unreachable from any root.
    for (const row of [...typeRows].sort(byCode)) {
      if (!placed.has(row.accountId)) walk(row, 0);
    }

    return [
      {
        type,
        rows: laidOut,
        closingDebit: laidOut.reduce((sum, row) => sum + row.closingDebit, 0),
        closingCredit: laidOut.reduce((sum, row) => sum + row.closingCredit, 0),
      },
    ];
  });
}

/**
 * The party bands appended to the trial balance: customers' receivables then
 * suppliers' payables, so the sub-ledger sits beside the control accounts.
 * A party whose opening, period and closing are all zero carries nothing.
 */
export function partyTbSections(
  balances: PartyBalance[],
  showZero: boolean,
): Array<{ title: string; rows: PartyBalance[] }> {
  const band = (partyType: PartyType, title: string) => ({
    title,
    rows: balances
      .filter(
        (row) =>
          row.partyType === partyType &&
          (showZero || [row.opening, row.debit, row.credit, row.balance].some((value) => value !== 0)),
      )
      .sort((a, b) => a.name.localeCompare(b.name)),
  });
  return [band("CUSTOMER", "Customers"), band("SUPPLIER", "Suppliers")];
}

function money(value: number): string {
  return value.toLocaleString("en-PK", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function amount(value: number): string {
  return value === 0 ? "" : money(value);
}

/** Anything moved on the account inside the period. */
function hasPeriodMovement(row: TrialBalanceRow): boolean {
  return row.debit !== 0 || row.credit !== 0;
}

/** Any opening, period or closing balance on the account. */
function hasMovement(row: TrialBalanceRow): boolean {
  return [
    row.openingDebit,
    row.openingCredit,
    row.debit,
    row.credit,
    row.closingDebit,
    row.closingCredit,
  ].some((value) => value !== 0);
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

/**
 * Period tag for exported file names, matching the server's naming so exporting
 * two different periods does not overwrite the same file.
 */
function periodTag(from: string, to: string): string {
  return from || to ? `${from || "start"}_to_${to || "today"}` : "all-posted";
}

function Stat({ label, value, side }: { label: string; value: number; side?: "Dr" | "Cr" | "" }) {
  return (
    <div className="card" style={{ flex: 1, margin: 0 }}>
      <label>{label}</label>
      <div style={{ fontSize: 22 }}>{moneySide(value, side ?? sideOf(value))}</div>
    </div>
  );
}

/** Profit is credit-positive: a gain sits Cr, a loss Dr. */
function profitSide(value: number): "Dr" | "Cr" | "" {
  return value === 0 ? "" : value > 0 ? "Cr" : "Dr";
}

interface LedgerTableProps {
  rows: LedgerEntry[];
  caption: string;
}

function LedgerTable({ rows, caption }: LedgerTableProps) {
  if (rows.length === 0) {
    return <p style={{ opacity: 0.7 }}>No entries {caption}.</p>;
  }
  return (
    <table>
      <thead>
        <tr>
          <th>Date</th>
          <th>Voucher</th>
          <th>Type</th>
          <th>Description</th>
          <th>Notes</th>
          <th className="num">Debit</th>
          <th className="num">Credit</th>
          <th className="num">Balance</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row, index) => (
          <tr key={`${row.voucherNumber}-${index}`}>
            <LedgerCells row={row} />
          </tr>
        ))}
      </tbody>
    </table>
  );
}

interface GroupedTbRowsProps {
  group: TbGroup;
  showUnpriced: boolean;
  /** False on a dated report: there is no shelf to value, so no stock memo. */
  showStock: boolean;
  /** False = period movement only; opening/closing columns and stock memo are hidden. */
  showBalances: boolean;
}

/** One entry row, shared by the single-party and all-parties ledger tables. */
function LedgerCells({ row }: { row: LedgerEntry }) {
  return (
    <>
      <td>{formatDate(row.date)}</td>
      <td>{row.voucherNumber}</td>
      <td>{row.voucherType}</td>
      <td>
        {row.description ?? "—"}
        {row.settled ? <span style={{ opacity: 0.6 }}> · settled</span> : null}
        {row.beforeOpening ? (
          <span style={{ opacity: 0.6 }}> · before opening</span>
        ) : null}
      </td>
      <td>{row.notes ?? "—"}</td>
      <td className="num">{amount(row.debit)}</td>
      <td className="num">{amount(row.credit)}</td>
      <td className="num">{moneySide(row.balance)}</td>
    </>
  );
}

/** All parties in one table: a balance band per party, its entries beneath. */
function AllPartyLedgerTable({
  report,
}: {
  report: AllPartyLedgers;
}) {
  return (
    <table>
      <thead>
        <tr>
          <th>Date</th>
          <th>Voucher</th>
          <th>Type</th>
          <th>Description</th>
          <th>Notes</th>
          <th className="num">Debit</th>
          <th className="num">Credit</th>
          <th className="num">Balance</th>
        </tr>
      </thead>
      <tbody>
        {report.parties.map((party) => (
          <Fragment key={party.partyId}>
            <tr>
              <td
                colSpan={7}
                style={{
                  background: "var(--accent-soft)",
                  fontWeight: 700,
                }}
              >
                {party.name} ({party.code})
              </td>
              <td
                className="num"
                style={{
                  background: "var(--accent-soft)",
                  fontWeight: 700,
                }}
              >
                {moneySide(party.closingBalance)}
              </td>
            </tr>
            {party.entries.length === 0 ? (
              <tr>
                <td colSpan={8} style={{ opacity: 0.7 }}>
                  No entries.
                </td>
              </tr>
            ) : (
              party.entries.map((row, index) => (
                <tr key={`${party.partyId}-${row.voucherNumber}-${index}`}>
                  <LedgerCells row={row} />
                </tr>
              ))
            )}
          </Fragment>
        ))}
      </tbody>
      <tfoot>
        <tr className="total">
          <td colSpan={7}>Grand total (all parties)</td>
          <td className="num">{moneySide(report.grandTotal)}</td>
        </tr>
      </tfoot>
    </table>
  );
}

/**
 * Accounts a sub-ledger report can be run for: the CoA level-3 groups and their
 * level-4 leaves. `depth` comes from the parent chain, so the level is the same
 * one the CoA page prints.
 */
export function ledgerAccounts(accounts: readonly Account[]): Array<Account & { depth: number }> {
  const byId = new Map(accounts.map((account) => [account.id, account]));
  const depthOf = (account: Account): number => {
    let depth = 1;
    let cursor: Account | undefined = account;
    const seen = new Set<number>([account.id]);
    while (cursor?.parent_account_id != null) {
      const parent = byId.get(cursor.parent_account_id);
      if (!parent || seen.has(parent.id)) break;
      seen.add(parent.id);
      depth += 1;
      cursor = parent;
    }
    return depth;
  };
  return accounts
    .map((account) => ({ ...account, depth: depthOf(account) }))
    .filter((account) => account.depth === 3 || account.depth === 4)
    .sort(
      (a, b) =>
        COA_ORDER.indexOf(a.account_type) - COA_ORDER.indexOf(b.account_type) ||
        a.account_code.localeCompare(b.account_code, undefined, { numeric: true }),
    );
}

/** The working behind one CoA account: opening row, dated lines, closing total. */
function AccountLedgerTable({ report }: { report: AccountLedger }) {
  const group = report.accountCount > 1;
  const columns = group ? 9 : 8;
  return (
    <>
      <p style={{ opacity: 0.7, fontSize: 12 }}>
        {report.accountName} ({report.accountCode}) · level {report.level} ·{" "}
        {report.accountCount} account{report.accountCount === 1 ? "" : "s"} · opening{" "}
        {moneySide(report.openingBalance)} · closing {moneySide(report.closingBalance)}
      </p>
      <table>
        <thead>
          <tr>
            <th>Date</th>
            <th>Voucher</th>
            <th>Type</th>
            {group && <th>Account</th>}
            <th>Description</th>
            <th>Notes</th>
            <th className="num">Debit</th>
            <th className="num">Credit</th>
            <th className="num">Balance</th>
          </tr>
        </thead>
        <tbody>
          {report.entries.map((row: AccountLedgerRow, index) => (
            <tr
              key={`${row.voucherNumber}-${index}`}
              style={row.voucherType === "OPENING" ? { fontWeight: 600 } : undefined}
            >
              <td>{row.date ? formatDate(row.date) : "—"}</td>
              <td>{row.voucherNumber || "—"}</td>
              <td>{row.voucherType}</td>
              {group && (
                <td title={row.accountName}>{`${row.accountCode} · ${row.accountName}`}</td>
              )}
              <td>{row.description ?? "—"}</td>
              <td>{row.notes ?? "—"}</td>
              <td className="num">{amount(row.debit)}</td>
              <td className="num">{amount(row.credit)}</td>
              <td className="num">{moneySide(row.balance)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="total">
            <td colSpan={columns - 3}>Period movement</td>
            <td className="num">{money(report.totalDebit)}</td>
            <td className="num">{money(report.totalCredit)}</td>
            <td className="num">{moneySide(report.closingBalance)}</td>
          </tr>
        </tfoot>
      </table>
    </>
  );
}

/** Every party's product purchases: a band per party, its products beneath. */
function PartyProductTable({ report }: { report: PartyProductSales }) {
  return (
    <table>
      <thead>
        <tr>
          <th>Party / Product</th>
          <th className="num">Value</th>
        </tr>
      </thead>
      <tbody>
        {report.parties.map((party) => (
          <Fragment key={party.partyId}>
            <tr>
              <td style={{ background: "var(--accent-soft)", fontWeight: 700 }}>
                {party.name} ({party.code})
              </td>
              <td
                className="num"
                style={{ background: "var(--accent-soft)", fontWeight: 700 }}
              >
                {money(party.total)}
              </td>
            </tr>
            {party.products.map((product) => (
              <tr key={`${party.partyId}-${product.itemId}`}>
                <td style={{ paddingLeft: 24 }}>{product.itemName}</td>
                <td className="num">{money(product.value)}</td>
              </tr>
            ))}
          </Fragment>
        ))}
      </tbody>
      <tfoot>
        <tr className="total">
          <td>Grand total (all parties)</td>
          <td className="num">{money(report.grandTotal)}</td>
        </tr>
      </tfoot>
    </table>
  );
}

/** COA section: type band, the account tree (sub-accounts indented), subtotal. */
function GroupedTbRows({ group, showUnpriced, showStock, showBalances }: GroupedTbRowsProps) {
  const periodDebit = group.rows.reduce((sum, row) => sum + row.debit, 0);
  const periodCredit = group.rows.reduce((sum, row) => sum + row.credit, 0);
  return (
    <>
      <tr>
        <td
          colSpan={showBalances ? 8 : 4}
          style={{
            background: "var(--accent-soft)",
            fontWeight: 700,
            textTransform: "uppercase",
            letterSpacing: "0.05em",
            fontSize: 12,
            opacity: 0.8,
          }}
        >
          {TYPE_LABELS[group.type]} ({group.rows.length})
        </td>
      </tr>
      {group.rows.map((row) => (
        <Fragment key={row.accountId}>
          <tr>
            <td style={{ whiteSpace: "nowrap" }} title={`Internal code: ${row.accountCode}`}>
              <span className="coa-code">
                {Array.from({ length: row.depth }, (_, index) => (
                  <span key={index} className="coa-rail" />
                ))}
                {row.depth > 0 && <span className="coa-elbow">└</span>}
                {row.displayCode ?? row.accountCode}
              </span>
            </td>
            <td style={row.hasChildren ? { fontWeight: 600 } : undefined}>{row.accountName}</td>
            {showBalances && (
              <>
                <td className="num">{amount(row.openingDebit)}</td>
                <td className="num">{amount(row.openingCredit)}</td>
              </>
            )}
            <td className="num">{amount(row.debit)}</td>
            <td className="num">{amount(row.credit)}</td>
            {showBalances && (
              <>
                <td className="num">{amount(row.closingDebit)}</td>
                <td className="num">{amount(row.closingCredit)}</td>
              </>
            )}
          </tr>
          {(() => {
            // The memo describes closing stock, so it has no place in a
            // movement-only view.
            if (!showBalances) return null;
            const tags = row.tagBreakdown ?? [];
            // A dated report carries no tag breakdown: there is no shelf in the
            // past, so the stock lines are simply absent.
            const hasStock = tags.length > 0;
            const sold = row.soldValue;
            const used = row.usedValue;
            const stockTotal = tags.reduce((total, tag) => total + tag.value, 0);
            // For finished goods the account is sold + on the shelf, so the gap
            // is the stock value against what is left after the sold part.
            const expectedInStock = sold == null ? row.closingDebit : row.closingDebit - sold;
            const difference = stockTotal - expectedInStock;
            if (tags.length === 0 && sold == null && used == null) return null;
            const indent = { paddingLeft: 28 + row.depth * 12, fontSize: 12 };
            // A line inside the memo block, with free text on the right.
            const detailRow = (key: string, label: string, note: string, level: number) => (
              <tr key={key} style={{ opacity: 0.6 }}>
                <td />
                <td
                  style={{
                    ...indent,
                    paddingLeft: indent.paddingLeft + 16 * level,
                    fontSize: 11,
                  }}
                >
                  {label}
                </td>
                <td className="num" />
                <td className="num" />
                <td className="num" />
                <td className="num" />
                <td className="num" style={{ fontSize: 11 }}>
                  {note}
                </td>
                <td className="num" />
              </tr>
            );
            // Memo lines sit under the account and never feed the report totals.
            // `nested` tucks a line under the memo line above it, e.g. a tag
            // breaking down the "In stock" total.
            const memoRow = (
              key: string,
              label: string,
              value: number,
              strong = false,
              nested = false,
            ) => (
              <tr key={key} style={{ opacity: 0.75 }}>
                <td />
                <td style={nested ? { ...indent, paddingLeft: indent.paddingLeft + 16 } : indent}>
                  {nested ? "·" : "↳"} {label}
                </td>
                <td className="num" />
                <td className="num" />
                <td className="num" />
                <td className="num" />
                <td className="num">{strong ? money(value) : amount(value)}</td>
                <td className="num" />
              </tr>
            );
            return (
              <>
                {/* Finished goods: one total for what the invoices sold. */}
                {sold != null ? (
                  memoRow(`${row.accountId}-sold`, "Sold FG (per invoices)", sold, true)
                ) : used != null ? (
                  <>
                    {row.purchasedValue != null &&
                      memoRow(`${row.accountId}-purchases`, "Purchases (invoices + JVs)", row.purchasedValue, true)}
                    {memoRow(`${row.accountId}-used`, "Consumed by orders", used, true)}
                    {showStock && hasStock && memoRow(`${row.accountId}-stock`, "In stock", stockTotal, true)}
                    {tags.map((tag) =>
                      memoRow(`${row.accountId}-tag-${tag.name}`, tag.name, tag.value, false, true),
                    )}
                  </>
                ) : (
                  tags.map((tag) =>
                    memoRow(`${row.accountId}-tag-${tag.name}`, tag.name, tag.value, false, true),
                  )
                )}
                {showStock && hasStock &&
                  memoRow(`${row.accountId}-difference`, "Difference (stock - GL)", difference, true)}
                {/* Opt-in: what is behind the figure but carries no cost. */}
                {showUnpriced && (row.unpricedItems?.length ?? 0) > 0
                  ? [
                      detailRow(
                        `${row.accountId}-unpriced`,
                        `Unpriced items (${row.unpricedItems!.length})`,
                        "",
                        1,
                      ),
                      ...row.unpricedItems!.map((item) =>
                        detailRow(
                          `${row.accountId}-unpriced-${item.name}`,
                          item.name,
                          amount(item.quantity),
                          2,
                        ),
                      ),
                    ]
                  : null}
              </>
            );
          })()}
        </Fragment>
      ))}
      <tr className="total">
        <td colSpan={showBalances ? 6 : 2}>Total {TYPE_LABELS[group.type]}</td>
        {showBalances ? (
          <>
            <td className="num">{amount(group.closingDebit)}</td>
            <td className="num">{amount(group.closingCredit)}</td>
          </>
        ) : (
          <>
            <td className="num">{amount(periodDebit)}</td>
            <td className="num">{amount(periodCredit)}</td>
          </>
        )}
      </tr>
    </>
  );
}

/** Party band on the trial balance: customers' balances, then suppliers'. */
function PartyTbRows({
  title,
  rows,
  showBalances,
}: {
  title: string;
  rows: PartyBalance[];
  showBalances: boolean;
}) {
  if (rows.length === 0) return null;
  const totals = rows.reduce(
    (sum, row) => ({
      openingDebit: sum.openingDebit + Math.max(row.opening, 0),
      openingCredit: sum.openingCredit + Math.max(-row.opening, 0),
      debit: sum.debit + row.debit,
      credit: sum.credit + row.credit,
      closingDebit: sum.closingDebit + Math.max(row.balance, 0),
      closingCredit: sum.closingCredit + Math.max(-row.balance, 0),
    }),
    { openingDebit: 0, openingCredit: 0, debit: 0, credit: 0, closingDebit: 0, closingCredit: 0 },
  );
  return (
    <>
      <tr>
        <td
          colSpan={showBalances ? 8 : 4}
          style={{
            background: "var(--accent-soft)",
            fontWeight: 700,
            textTransform: "uppercase",
            letterSpacing: "0.05em",
            fontSize: 12,
            opacity: 0.8,
          }}
        >
          {title} ({rows.length})
        </td>
      </tr>
      {rows.map((row) => (
        <tr key={row.partyId}>
          <td style={{ whiteSpace: "nowrap" }}>{row.code}</td>
          <td>{row.name}</td>
          {showBalances && (
            <>
              <td className="num">{amount(Math.max(row.opening, 0))}</td>
              <td className="num">{amount(Math.max(-row.opening, 0))}</td>
            </>
          )}
          <td className="num">{amount(row.debit)}</td>
          <td className="num">{amount(row.credit)}</td>
          {showBalances && (
            <>
              <td className="num">{amount(Math.max(row.balance, 0))}</td>
              <td className="num">{amount(Math.max(-row.balance, 0))}</td>
            </>
          )}
        </tr>
      ))}
      <tr className="total">
        <td colSpan={showBalances ? 6 : 2}>Total {title}</td>
        {showBalances ? (
          <>
            <td className="num">{amount(totals.closingDebit)}</td>
            <td className="num">{amount(totals.closingCredit)}</td>
          </>
        ) : (
          <>
            <td className="num">{amount(totals.debit)}</td>
            <td className="num">{amount(totals.credit)}</td>
          </>
        )}
      </tr>
    </>
  );
}

export default function TrialBalancePage({ section = "reports" }: { section?: ReportPage }) {
  const showAll = section === "reports";
  const showListing = section === "listing";
  const showTb = showListing || section === "report-trial-balance";
  const showPl = showListing || section === "report-profit-loss";
  const showBs = showListing || section === "report-balance-sheet";
  const showAccountLedger = showAll || section === "report-account-ledger";
  const showParty = showAll || section === "report-party-ledger";
  const showAllParties = showAll || section === "report-party-ledger-all";
  const showPartyProducts = showAll || section === "report-party-product-sales";
  const showPartyPurchases = showAll || section === "report-party-product-purchases";
  const showCash = showAll || section === "report-cash-book";
  const showRecovery = showAll || section === "report-customer-recovery";
  const showExpenseReport = showAll || section === "report-expenses";
  const showJv = showAll || section === "report-journal-vouchers";
  const showExport = showAll || section === "report-export";
  const showPeriod = showListing || showTb || showPl || showBs;

  const [tb, setTb] = useState<TrialBalance | null>(null);
  const [pl, setPl] = useState<ProfitAndLoss | null>(null);
  const [bs, setBs] = useState<BalanceSheet | null>(null);
  const [customPl, setCustomPl] = useState<CustomReport | null>(null);
  const [customBs, setCustomBs] = useState<CustomReport | null>(null);
  // Custom-report exports show only heading totals unless this is ticked.
  const [includeDetail, setIncludeDetail] = useState(false);
  const [parties, setParties] = useState<Party[]>([]);
  /** Party balances behind the Receivable / Payable control accounts. */
  const [tbBalances, setTbBalances] = useState<PartyBalance[]>([]);
  const [error, setError] = useState<string | null>(null);
  /** A trial balance is read for its balances: hide the empty chart lines by default. */
  const [showZero, setShowZero] = useState(false);
  /** Off = period movement only; on = opening and closing balances as well. */
  const [showBalances, setShowBalances] = useState(false);
  // Opt-in list of the items behind each inventory figure that cost nothing.
  const [showUnpriced, setShowUnpriced] = useState(false);

  // Report period (trial balance + P&L) and the balance-sheet date.
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [asAt, setAsAt] = useState("");
  const [reportsBusy, setReportsBusy] = useState(false);

  // Account (CoA group/leaf) sub-ledger.
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [alAccountId, setAlAccountId] = useState<number | null>(null);
  const [alFrom, setAlFrom] = useState("");
  const [alTo, setAlTo] = useState("");
  const [alReport, setAlReport] = useState<AccountLedger | null>(null);
  const [alBusy, setAlBusy] = useState(false);

  const [partyId, setPartyId] = useState<number | null>(null);
  const [ledgerFrom, setLedgerFrom] = useState("");
  const [ledgerTo, setLedgerTo] = useState("");
  const [ledger, setLedger] = useState<LedgerEntry[]>([]);
  const [ledgerLoaded, setLedgerLoaded] = useState(false);
  const [ledgerBusy, setLedgerBusy] = useState(false);

  const [cashFrom, setCashFrom] = useState("");
  const [cashTo, setCashTo] = useState("");
  const [cashBook, setCashBook] = useState<LedgerEntry[]>([]);
  const [cashLoaded, setCashLoaded] = useState(false);
  const [cashBusy, setCashBusy] = useState(false);

  // Customer recovery is month-based and opens on the latest month.
  const recoveryMonths = exportPeriods("Monthly");
  const [recoveryIndex, setRecoveryIndex] = useState(() =>
    Math.max(exportPeriods("Monthly").length - 1, 0),
  );
  const recoveryPeriod =
    recoveryMonths[Math.min(recoveryIndex, recoveryMonths.length - 1)];
  const [recovery, setRecovery] = useState<CustomerRecoveryResult | null>(null);
  const [recoveryBusy, setRecoveryBusy] = useState(false);

  // Expenses for a period, straight from the trial balance.
  const [expenseFrom, setExpenseFrom] = useState("");
  const [expenseTo, setExpenseTo] = useState("");
  /** The report body: the printed monthly chart, or the earlier plain list. */
  const [expenseFormat, setExpenseFormat] = useState<"chart" | "list">(() =>
    localStorage.getItem(EXPENSE_FORMAT_KEY) === "list" ? "list" : "chart",
  );
  const [expenseReport, setExpenseReport] = useState<ExpenseReportResult | null>(null);
  const [expenseLoaded, setExpenseLoaded] = useState(false);
  const [expenseBusy, setExpenseBusy] = useState(false);

  // Manual JVs for a period, summed per account head.
  const [jvFrom, setJvFrom] = useState("");
  const [jvTo, setJvTo] = useState("");
  const [jvReport, setJvReport] = useState<JournalVoucherReportResult | null>(null);
  const [jvLoaded, setJvLoaded] = useState(false);
  const [jvBusy, setJvBusy] = useState(false);

  const [allPartyLedgers, setAllPartyLedgers] = useState<AllPartyLedgers | null>(null);
  const [allFrom, setAllFrom] = useState("");
  const [allTo, setAllTo] = useState("");
  const [allType, setAllType] = useState<"" | Extract<PartyType, "CUSTOMER" | "SUPPLIER">>("");
  const [allShowOpening, setAllShowOpening] = useState(false);
  const [allLoaded, setAllLoaded] = useState(false);
  const [allBusy, setAllBusy] = useState(false);

  const [partyProducts, setPartyProducts] = useState<PartyProductSales | null>(null);
  const [ppFrom, setPpFrom] = useState("");
  const [ppTo, setPpTo] = useState("");
  const [ppLoaded, setPpLoaded] = useState(false);
  const [ppBusy, setPpBusy] = useState(false);

  const [partyPurchases, setPartyPurchases] = useState<PartyProductSales | null>(null);
  const [puFrom, setPuFrom] = useState("");
  const [puTo, setPuTo] = useState("");
  const [puLoaded, setPuLoaded] = useState(false);
  const [puBusy, setPuBusy] = useState(false);

  const [csvBusy, setCsvBusy] = useState(false);
  // Which Excel export is preparing, so only the button that was pressed shows
  // "Preparing…" while the workbook is built.
  const [xlsxBusy, setXlsxBusy] = useState<string | null>(null);

  const [exportFrequency, setExportFrequency] = useState<"Monthly" | "Yearly">("Monthly");
  const [exportIndex, setExportIndex] = useState(() =>
    Math.min(2, exportPeriods("Monthly").length - 1),
  );
  const [exportBusy, setExportBusy] = useState(false);

  // Default the period picker to the most recent one (like the desktop app).
  const periods = exportPeriods(exportFrequency);
  const selectedPeriod = periods[Math.min(exportIndex, periods.length - 1)];
  // Quick month jump in the report period card (custom dates still win).
  const months = exportPeriods("Monthly");
  const selectedMonth = months.find((month) => month.from === from && month.to === to);
  const jvMonth = months.find((month) => month.from === jvFrom && month.to === jvTo);

  async function loadReports(next?: { from?: string; to?: string; asAt?: string }): Promise<void> {
    const f = next?.from ?? from;
    const t = next?.to ?? to;
    const a = next?.asAt ?? asAt;
    setReportsBusy(true);
    setError(null);
    try {
      const [bundle, balances] = await Promise.all([
        api.reportsBundle(f || undefined, t || undefined, a || undefined),
        showTb ? api.partyBalances(f || undefined, t || undefined) : Promise.resolve([]),
      ]);
      setTb(bundle.trialBalance);
      setTbBalances(balances);
      setPl(bundle.profitAndLoss);
      setBs(bundle.balanceSheet);
      setCustomPl(bundle.customPl);
      setCustomBs(bundle.customBs);
    } catch (err) {
      setError(errorMessage(err, "Failed to load reports."));
    } finally {
      setReportsBusy(false);
    }
  }

  const pageVisible = usePageVisible();

  useEffect(() => {
    void loadReports({ from: "", to: "", asAt: "" });
    api
      .parties()
      .then((partyList) => {
        setParties(partyList);
        const first = partyList[0];
        if (first) setPartyId(first.id);
      })
      .catch((err) => setError(errorMessage(err, "Failed to load parties.")));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageVisible]);

  // Recovery opens on the latest month and reloads when the month changes.
  useEffect(() => {
    if (!pageVisible || !showRecovery || !recoveryPeriod) return;
    void loadCustomerRecovery();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageVisible, showRecovery, recoveryIndex]);

  // The expense report opens on all posted entries; the period can be narrowed.
  useEffect(() => {
    if (!pageVisible || !showExpenseReport) return;
    void loadExpenseReport();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageVisible, showExpenseReport]);

  // The JV report also opens on all manual vouchers until a month is picked.
  useEffect(() => {
    if (!pageVisible || !showJv) return;
    void loadJournalVouchers();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageVisible, showJv]);

  // The picker's list only matters on this section, so it loads on demand.
  useEffect(() => {
    if (!showAccountLedger || accounts.length > 0) return;
    api
      .accounts()
      .then((list) => {
        setAccounts(list);
        const first = ledgerAccounts(list)[0];
        if (first) setAlAccountId(first.id);
      })
      .catch((err) => setError(errorMessage(err, "Failed to load accounts.")));
  }, [showAccountLedger, accounts.length]);

  async function loadAccountLedger(): Promise<void> {
    if (alAccountId == null) return;
    setAlBusy(true);
    setError(null);
    try {
      setAlReport(
        await api.accountLedger(alAccountId, alFrom || undefined, alTo || undefined),
      );
    } catch (err) {
      setError(errorMessage(err, "Failed to load the account ledger."));
    } finally {
      setAlBusy(false);
    }
  }

  async function loadLedger(): Promise<void> {
    if (partyId == null) return;
    setLedgerBusy(true);
    setError(null);
    try {
      setLedger(await api.partyLedger(partyId, ledgerFrom || undefined, ledgerTo || undefined));
      setLedgerLoaded(true);
    } catch (err) {
      setError(errorMessage(err, "Failed to load party ledger."));
    } finally {
      setLedgerBusy(false);
    }
  }

  async function loadCashBook(): Promise<void> {
    setCashBusy(true);
    setError(null);
    try {
      setCashBook(await api.cashBook(cashFrom || undefined, cashTo || undefined));
      setCashLoaded(true);
    } catch (err) {
      setError(errorMessage(err, "Failed to load cash book."));
    } finally {
      setCashBusy(false);
    }
  }

  async function loadCustomerRecovery(): Promise<void> {
    if (!recoveryPeriod) return;
    setRecoveryBusy(true);
    setError(null);
    try {
      setRecovery(await api.customerRecovery(recoveryPeriod.from, recoveryPeriod.to));
    } catch (err) {
      setError(errorMessage(err, "Failed to load customer recovery."));
    } finally {
      setRecoveryBusy(false);
    }
  }

  async function loadExpenseReport(): Promise<void> {
    setExpenseBusy(true);
    setError(null);
    try {
      setExpenseReport(await api.expenseReport(expenseFrom || undefined, expenseTo || undefined));
      setExpenseLoaded(true);
    } catch (err) {
      setError(errorMessage(err, "Failed to load the expense report."));
    } finally {
      setExpenseBusy(false);
    }
  }

  async function loadJournalVouchers(next?: { from: string; to: string }): Promise<void> {
    const nextFrom = next?.from ?? jvFrom;
    const nextTo = next?.to ?? jvTo;
    setJvBusy(true);
    setError(null);
    try {
      setJvReport(
        await api.journalVoucherReport(nextFrom || undefined, nextTo || undefined),
      );
      setJvLoaded(true);
    } catch (err) {
      setError(errorMessage(err, "Failed to load the journal voucher report."));
    } finally {
      setJvBusy(false);
    }
  }

  async function loadAllPartyLedgers(): Promise<void> {
    setAllBusy(true);
    setError(null);
    try {
      setAllPartyLedgers(
        await api.partyLedgerAll(
          allFrom || undefined,
          allTo || undefined,
          allShowOpening,
          allType || undefined,
        ),
      );
      setAllLoaded(true);
    } catch (err) {
      setError(errorMessage(err, "Failed to load all party ledgers."));
    } finally {
      setAllBusy(false);
    }
  }

  async function loadPartyProducts(): Promise<void> {
    setPpBusy(true);
    setError(null);
    try {
      setPartyProducts(await api.partyProductSales(ppFrom || undefined, ppTo || undefined));
      setPpLoaded(true);
    } catch (err) {
      setError(errorMessage(err, "Failed to load party product sales."));
    } finally {
      setPpBusy(false);
    }
  }

  async function loadPartyPurchases(): Promise<void> {
    setPuBusy(true);
    setError(null);
    try {
      setPartyPurchases(
        await api.partyProductPurchases(puFrom || undefined, puTo || undefined),
      );
      setPuLoaded(true);
    } catch (err) {
      setError(errorMessage(err, "Failed to load party product purchases."));
    } finally {
      setPuBusy(false);
    }
  }

  async function exportCsv(): Promise<void> {
    setCsvBusy(true);
    setError(null);
    try {
      const csv = await api.trialBalanceCsv(
        from || undefined,
        to || undefined,
        showUnpriced,
        showZero,
      );
      saveBlob(new Blob([csv], { type: "text/csv;charset=utf-8" }), "trial-balance.csv");
    } catch (err) {
      setError(errorMessage(err, "CSV export failed."));
    } finally {
      setCsvBusy(false);
    }
  }

  async function exportAll(): Promise<void> {
    if (!selectedPeriod) {
      setError("No export period is available.");
      return;
    }
    setExportBusy(true);
    setError(null);
    try {
      const csv = await api.exportAllCsv(
        selectedPeriod.from,
        selectedPeriod.to,
        showUnpriced,
        showZero,
      );
      saveBlob(
        new Blob([csv], { type: "text/csv;charset=utf-8" }),
        `all-reports_${selectedPeriod.from}_to_${selectedPeriod.to}.csv`,
      );
    } catch (err) {
      setError(errorMessage(err, "Export failed."));
    } finally {
      setExportBusy(false);
    }
  }

  async function exportCustomCsv(kind: CustomReportKind, detail = false): Promise<void> {
    setCsvBusy(true);
    setError(null);
    try {
      const csv =
        kind === "PL"
          ? await api.customReportCsv("PL", from || undefined, to || undefined, undefined, detail)
          : await api.customReportCsv("BS", undefined, undefined, asAt || undefined, detail);
      const name =
        kind === "PL"
          ? `custom-profit-and-loss_${periodTag(from, to)}.csv`
          : `custom-balance-sheet_${asAt ? `as-at_${asAt}` : "as-at-today"}.csv`;
      saveBlob(new Blob([csv], { type: "text/csv;charset=utf-8" }), name);
    } catch (err) {
      setError(errorMessage(err, "CSV export failed."));
    } finally {
      setCsvBusy(false);
    }
  }

  /** Download any report as an Excel workbook (one sheet, or all of them). */
  async function exportXlsx(
    which: string,
    load: () => Promise<Blob>,
    fileName: string,
  ): Promise<void> {
    setXlsxBusy(which);
    setError(null);
    try {
      saveBlob(await load(), fileName);
    } catch (err) {
      setError(errorMessage(err, "Excel export failed."));
    } finally {
      setXlsxBusy(null);
    }
  }

  /** The party ledger needs a party, so resolve that before exporting. */
  function exportLedger(): void {
    if (partyId == null) {
      setError("Select a party before exporting its ledger.");
      return;
    }
    const id = partyId;
    void exportXlsx(
      "ledger",
      () => api.partyLedgerXlsx(id, ledgerFrom || undefined, ledgerTo || undefined),
      `party-ledger_${periodTag(ledgerFrom, ledgerTo)}.xlsx`,
    );
  }

  const visibleTbRows = tb
    ? showZero
      ? tb.rows
      : tb.rows.filter(showBalances ? hasMovement : hasPeriodMovement)
    : [];
  const periodDebit = visibleTbRows.reduce((sum, row) => sum + row.debit, 0);
  const periodCredit = visibleTbRows.reduce((sum, row) => sum + row.credit, 0);

  return (
    <>
      {showPeriod && (
      <div className="card">
        <h2>Report period</h2>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <div>
            <label>Month</label>
            <SearchableSelect
              value={selectedMonth?.from ?? ""}
              onChange={(next) => {
                const month = months.find((period) => period.from === next);
                if (!month) return;
                setFrom(month.from);
                setTo(month.to);
                setAsAt(month.to);
                void loadReports({ from: month.from, to: month.to, asAt: month.to });
              }}
              placeholder="Jump to month…"
              emptyText="No matching month"
              options={months.map((period) => ({ value: period.from, label: period.label }))}
            />
          </div>
          <div>
            <label>From (trial balance &amp; P&amp;L)</label>
            <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div>
            <label>To</label>
            <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
          <div>
            <label>Balance sheet as at</label>
            <input type="date" value={asAt} onChange={(e) => setAsAt(e.target.value)} />
          </div>
          <button className="primary" onClick={() => void loadReports()} disabled={reportsBusy}>
            {reportsBusy ? "Loading…" : "Apply"}
          </button>
          <button
            onClick={() => {
              setFrom("");
              setTo("");
              setAsAt("");
              void loadReports({ from: "", to: "", asAt: "" });
            }}
            disabled={reportsBusy}
          >
            All posted entries
          </button>
        </div>
        <p style={{ opacity: 0.7, fontSize: 12, marginBottom: 0 }}>
          Leave the dates empty to report on every posted entry.
        </p>
      </div>
      )}

      {showExport && (
      <div className="card" id="report-export">
        <h2>Export all reports</h2>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <div>
            <label>Frequency</label>
            <SearchableSelect
              value={exportFrequency}
              onChange={(value) => {
                const next = value as "Monthly" | "Yearly";
                setExportFrequency(next);
                setExportIndex(Math.max(exportPeriods(next).length - 1, 0));
              }}
              placeholder="Frequency"
              options={[
                { value: "Monthly", label: "Monthly" },
                { value: "Yearly", label: "Yearly" },
              ]}
            />
          </div>
          <div>
            <label>Period</label>
            <SearchableSelect
              value={String(exportIndex)}
              onChange={(next) => setExportIndex(Number(next))}
              placeholder="Period"
              emptyText="No matching period"
              options={periods.map((period, index) => ({
                value: String(index),
                label: period.label,
              }))}
            />
          </div>
          <button
            className="primary"
            onClick={() => void exportAll()}
            disabled={exportBusy || !selectedPeriod}
          >
            {exportBusy ? "Preparing…" : "Download all reports (CSV)"}
          </button>
          <button
            onClick={() =>
              void exportXlsx(
                "all",
                () =>
                  api.exportAllXlsx(
                    selectedPeriod?.from,
                    selectedPeriod?.to,
                    showUnpriced,
                    showZero,
                  ),
                `all-reports_${selectedPeriod?.from ?? "start"}_to_${selectedPeriod?.to ?? "today"}.xlsx`,
              )
            }
            disabled={xlsxBusy !== null || !selectedPeriod}
          >
            {xlsxBusy === "all" ? "Preparing…" : "Download all reports (Excel)"}
          </button>
        </div>
        <p style={{ opacity: 0.7, fontSize: 12, marginBottom: 0 }}>
          One file containing the trial balance, profit &amp; loss, balance sheet (as at the
          period end) and cash book for {""}
          <strong>
            {selectedPeriod
              ? `${formatDate(selectedPeriod.from)} → ${formatDate(selectedPeriod.to)}`
              : "—"}
          </strong>
          .
        </p>
      </div>
      )}

      {error && <div className="error">{error}</div>}

      {showPl && (
      <div className="card" id="report-profit-loss">
        {pl ? (
          <>
            <div className="row" style={{ alignItems: "center" }}>
              <h2 style={{ flex: 1, margin: 0 }}>
                Profit &amp; Loss{" "}
                <span className="badge">
                  {from || to ? "for the period" : "all posted entries"}
                </span>
              </h2>
              <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <input
                  type="checkbox"
                  checked={includeDetail}
                  onChange={(event) => setIncludeDetail(event.target.checked)}
                />
                Include account detail in export
              </label>
              <button
                onClick={() =>
                  void exportXlsx(
                    "custom-pl",
                    () =>
                      api.customReportXlsx(
                        "PL",
                        from || undefined,
                        to || undefined,
                        undefined,
                        includeDetail,
                      ),
                    `custom-profit-and-loss_${periodTag(from, to)}.xlsx`,
                  )
                }
                disabled={xlsxBusy !== null}
              >
                {xlsxBusy === "custom-pl" ? "Preparing…" : "Export Excel"}
              </button>
              <button
                onClick={() => void exportCustomCsv("PL", includeDetail)}
                disabled={csvBusy}
              >
                {csvBusy ? "Preparing…" : "Export CSV"}
              </button>
            </div>
            {customPl ? (
              <PLFace report={customPl} />
            ) : (
              <p style={{ opacity: 0.7, margin: 0 }}>Loading profit &amp; loss…</p>
            )}
          </>
        ) : (
          <p style={{ opacity: 0.7, margin: 0 }}>Loading profit &amp; loss…</p>
        )}
      </div>
      )}

      {showBs && (
      <div className="card" id="report-balance-sheet">
        {bs ? (
          <>
            <div className="row" style={{ alignItems: "center" }}>
              <h2 style={{ flex: 1, margin: 0 }}>
                Balance Sheet{" "}
                <span className="badge">
                  {asAt ? `as at ${formatDate(asAt)}` : "as at today"}
                </span>{" "}
                <span className="badge">{bs.balanced ? "Balanced" : "OUT OF BALANCE"}</span>
              </h2>
              <button
                onClick={() =>
                  void exportXlsx(
                    "bs",
                    () => api.balanceSheetXlsx(asAt || undefined),
                    `balance-sheet_${asAt ? `as-at_${asAt}` : "as-at-today"}.xlsx`,
                  )
                }
                disabled={xlsxBusy !== null}
              >
                {xlsxBusy === "bs" ? "Preparing…" : "Export Excel"}
              </button>
            </div>
            <div className="row">
              <Stat label="Assets" value={bs.assets} side="Dr" />
              <Stat label="Liabilities" value={bs.liabilities} side="Cr" />
              <Stat label="Equity (incl. profit)" value={bs.equity} side="Cr" />
              <Stat label="Net profit" value={bs.netProfit} side={profitSide(bs.netProfit)} />
            </div>
            <div className="row" style={{ alignItems: "center", marginTop: 12 }}>
              <h3 style={{ flex: 1, margin: 0 }}>Statement</h3>
              <button
                onClick={() =>
                  void exportXlsx(
                    "custom-bs",
                    () =>
                      api.customReportXlsx(
                        "BS",
                        undefined,
                        undefined,
                        asAt || undefined,
                        false,
                      ),
                    `balance-sheet_${asAt ? `as-at_${asAt}` : "as-at-today"}.xlsx`,
                  )
                }
                disabled={xlsxBusy !== null}
              >
                {xlsxBusy === "custom-bs" ? "Preparing…" : "Export Excel"}
              </button>
              <button onClick={() => void exportCustomCsv("BS")} disabled={csvBusy}>
                {csvBusy ? "Preparing…" : "Export CSV"}
              </button>
            </div>
            {customBs ? (
              <BSFace report={customBs} />
            ) : (
              <p style={{ opacity: 0.7, margin: 0 }}>Loading balance sheet…</p>
            )}
          </>
        ) : (
          <p style={{ opacity: 0.7, margin: 0 }}>Loading balance sheet…</p>
        )}
      </div>
      )}

      {showTb && (
      <div className="card" id="report-trial-balance">
        <div className="row" style={{ alignItems: "center" }}>
          <h2 style={{ flex: 1, margin: 0 }}>
            Trial Balance{" "}
            {tb && (
              <span className="badge">
                {(showBalances ? tb.balanced : Math.abs(periodDebit - periodCredit) < 0.01)
                  ? "Balanced"
                  : "OUT OF BALANCE"}
              </span>
            )}
            {tb && <span className="badge">{visibleTbRows.length} accounts</span>}
          </h2>
          <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input
              type="checkbox"
              checked={showBalances}
              onChange={(event) => setShowBalances(event.target.checked)}
            />
            Include opening and closing balances
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input
              type="checkbox"
              checked={showZero}
              onChange={(event) => setShowZero(event.target.checked)}
            />
            Show zero balances
          </label>
          {showBalances && (
            <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <input
                type="checkbox"
                checked={showUnpriced}
                onChange={(event) => setShowUnpriced(event.target.checked)}
              />
              Show unpriced items
            </label>
          )}
          <button onClick={() => void exportCsv()} disabled={csvBusy}>
            {csvBusy ? "Preparing…" : "Export CSV"}
          </button>
          <button
            onClick={() =>
              void exportXlsx(
                "tb",
                () =>
                  api.trialBalanceXlsx(from || undefined, to || undefined, showUnpriced),
                `trial-balance_${periodTag(from, to)}.xlsx`,
              )
            }
            disabled={xlsxBusy !== null}
          >
            {xlsxBusy === "tb" ? "Preparing…" : "Export Excel"}
          </button>
        </div>
        <table>
          <thead>
            <tr>
              <th>Code</th>
              <th>Account</th>
              {showBalances && (
                <>
                  <th className="num">Opening Dr</th>
                  <th className="num">Opening Cr</th>
                </>
              )}
              <th className="num">Period Dr</th>
              <th className="num">Period Cr</th>
              {showBalances && (
                <>
                  <th className="num">Closing Dr</th>
                  <th className="num">Closing Cr</th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {groupTbRows(visibleTbRows).map((group) => (
              <GroupedTbRows
                key={group.type}
                group={group}
                showUnpriced={showUnpriced}
                showStock={!to}
                showBalances={showBalances}
              />
            ))}
            {partyTbSections(tbBalances, showZero).map((band) => (
              <PartyTbRows
                key={band.title}
                title={band.title}
                rows={band.rows}
                showBalances={showBalances}
              />
            ))}
            {tb && visibleTbRows.length === 0 && (
              <tr>
                <td colSpan={showBalances ? 8 : 4}>
                  No accounts with posted entries in this period.
                </td>
              </tr>
            )}
          </tbody>
          {tb && (
            <tfoot>
              <tr className="total">
                <td colSpan={showBalances ? 6 : 2}>
                  {showBalances ? "Closing totals" : "Period totals"}
                </td>
                {showBalances ? (
                  <>
                    <td className="num">{amount(tb.totalDebit)}</td>
                    <td className="num">{amount(tb.totalCredit)}</td>
                  </>
                ) : (
                  <>
                    <td className="num">{amount(periodDebit)}</td>
                    <td className="num">{amount(periodCredit)}</td>
                  </>
                )}
              </tr>
            </tfoot>
          )}
        </table>
        {tb && (
          <p style={{ opacity: 0.7, fontSize: 12, marginBottom: 0 }}>
            Cost of Revenue prints as one line, grouped by the P&amp;L note 21 accounts. Materials
            are valued the way the note values them — consumed by the production and packing
            orders — and the difference from the book cost is carried in the sheet's totals so
            it still balances. Finished Goods (1220) is disclosed inside the inventory note and
            is not printed as its own line.
          </p>
        )}
        {tb?.materials && (
          <div style={{ marginTop: 20 }}>
            <h3 style={{ margin: "0 0 6px" }}>Material summary</h3>
            <table>
              <thead>
                <tr>
                  <th>Heading</th>
                  <th className="num">Amount</th>
                </tr>
              </thead>
              <tbody>
                {(
                  [
                    ["Raw Material Purchase (invoices + JVs)", tb.materials.rawPurchase, false],
                    ["Packing Material Purchase (invoices + JVs)", tb.materials.packingPurchase, false],
                    ["Raw Material Consumed", tb.materials.rawConsumed, true],
                    ["Packing Material Consumed", tb.materials.packingConsumed, true],
                  ] as Array<[string, number, boolean]>
                ).map(([label, value, bold]) => (
                  <tr key={label} className={bold ? "total" : undefined}>
                    <td>{label}</td>
                    <td className="num">{moneySide(value, "Dr")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p style={{ opacity: 0.7, fontSize: 12, marginBottom: 0 }}>
              Informational only, not part of the trial balance totals. Purchases come from the
              purchase-invoice lines plus journal vouchers posted to the inventory account
              (each invoice line keeps its own price); consumption comes from the production and
              packing entries in the order they were consumed.
            </p>
          </div>
        )}
        {tb && showBalances && visibleTbRows.some((row) => row.tagBreakdown?.length) && (
          <p style={{ opacity: 0.7, fontSize: 12, marginBottom: 0 }}>
            Inventory tags are memo lines: stock valued at current unit cost, with tag
            membership as at the report end. An item under several tags counts in full
            under each. They do not change the account balances.
          </p>
        )}
        {tb && tbBalances.length > 0 && (
          <p style={{ opacity: 0.7, fontSize: 12, marginBottom: 0 }}>
            Customers and Suppliers are the party sub-ledgers behind Accounts Receivable
            and Payable. A party in credit (customer advance) or debit (supplier
            advance) prints on that side.
          </p>
        )}
      </div>
      )}

      {showAccountLedger && (
      <div className="card" id="report-account-ledger">
        <h2>Account Ledger</h2>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <div style={{ minWidth: 320 }}>
            <label>Account (CoA level 3 or 4)</label>
            <SearchableSelect
              value={alAccountId == null ? "" : String(alAccountId)}
              onChange={(next) => setAlAccountId(next ? Number(next) : null)}
              placeholder="Select an account"
              emptyText="No matching account"
              options={ledgerAccounts(accounts).map((account) => ({
                value: String(account.id),
                label: `${account.display_code ?? account.account_code} · ${account.account_name} · ${TYPE_LABELS[account.account_type]}`,
              }))}
            />
          </div>
          <div>
            <label>From</label>
            <input type="date" value={alFrom} onChange={(e) => setAlFrom(e.target.value)} />
          </div>
          <div>
            <label>To</label>
            <input type="date" value={alTo} onChange={(e) => setAlTo(e.target.value)} />
          </div>
          <button
            className="primary"
            onClick={() => void loadAccountLedger()}
            disabled={alBusy || alAccountId == null}
          >
            {alBusy ? "Loading…" : "Load ledger"}
          </button>
          <button
            onClick={() => {
              if (alAccountId == null) return;
              void exportXlsx(
                "account-ledger",
                () => api.accountLedgerXlsx(alAccountId, alFrom || undefined, alTo || undefined),
                `account-ledger_${periodTag(alFrom, alTo)}.xlsx`,
              );
            }}
            disabled={xlsxBusy !== null || alAccountId == null}
          >
            {xlsxBusy === "account-ledger" ? "Preparing…" : "Export Excel"}
          </button>
        </div>
        <p style={{ opacity: 0.7, fontSize: 12, marginBottom: 12 }}>
          Every posted line for the account and its sub-accounts, date by date,
          with the opening balance carried in and a running balance. A group
          (level 3) shows each line's own sub-account. Leave the dates empty for
          the full history.
        </p>
        {alReport && <AccountLedgerTable report={alReport} />}
      </div>
      )}

      {showParty && (
      <div className="card" id="report-party-ledger">
        <h2>Party Ledger</h2>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <div>
            <label>Party</label>
            <SearchableSelect
              value={partyId == null ? "" : String(partyId)}
              onChange={(next) => setPartyId(next ? Number(next) : null)}
              placeholder="Select a party"
              emptyText="No matching party"
              options={parties.map((party) => ({
                value: String(party.id),
                label: party.name,
              }))}
            />
          </div>
          <div>
            <label>From</label>
            <input
              type="date"
              value={ledgerFrom}
              onChange={(event) => setLedgerFrom(event.target.value)}
            />
          </div>
          <div>
            <label>To</label>
            <input
              type="date"
              value={ledgerTo}
              onChange={(event) => setLedgerTo(event.target.value)}
            />
          </div>
          <button
            className="primary"
            onClick={() => void loadLedger()}
            disabled={ledgerBusy || partyId == null}
          >
            {ledgerBusy ? "Loading…" : "Load ledger"}
          </button>
          <button onClick={exportLedger} disabled={xlsxBusy !== null || partyId == null}>
            {xlsxBusy === "ledger" ? "Preparing…" : "Export Excel"}
          </button>
        </div>
        {ledgerLoaded && <LedgerTable rows={ledger} caption="for this party and period" />}
      </div>
      )}

      {showAllParties && (
      <div className="card" id="report-party-ledger-all">
        <h2>All Party Ledgers</h2>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <div>
            <label>Party type</label>
            <select
              value={allType}
              onChange={(e) =>
                setAllType(e.target.value as "" | "CUSTOMER" | "SUPPLIER")
              }
            >
              <option value="">All parties</option>
              <option value="CUSTOMER">Customers</option>
              <option value="SUPPLIER">Suppliers</option>
            </select>
          </div>
          <div>
            <label>From</label>
            <input type="date" value={allFrom} onChange={(e) => setAllFrom(e.target.value)} />
          </div>
          <div>
            <label>To</label>
            <input type="date" value={allTo} onChange={(e) => setAllTo(e.target.value)} />
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input
              type="checkbox"
              checked={allShowOpening}
              onChange={(event) => setAllShowOpening(event.target.checked)}
            />
            Show opening balances
          </label>
          <button
            className="primary"
            onClick={() => void loadAllPartyLedgers()}
            disabled={allBusy}
          >
            {allBusy ? "Loading…" : "Generate report"}
          </button>
          <button
            onClick={() =>
              void exportXlsx(
                "all-parties",
                () => api.partyLedgerAllXlsx(allFrom || undefined, allTo || undefined, allShowOpening, allType || undefined),
                `all-party-ledgers_${periodTag(allFrom, allTo)}.xlsx`,
              )
            }
            disabled={xlsxBusy !== null}
          >
            {xlsxBusy === "all-parties" ? "Preparing…" : "Export Excel"}
          </button>
        </div>
        <p style={{ opacity: 0.7, fontSize: 12, marginBottom: 12 }}>
          Every party's activity in the period with its sum; the last row totals
          all parties. Opening balances are hidden unless ticked. Leave the
          dates empty for full history.
        </p>
        {allLoaded && allPartyLedgers && <AllPartyLedgerTable report={allPartyLedgers} />}
      </div>
      )}

      {showPartyProducts && (
      <div className="card" id="report-party-product-sales">
        <h2>Party Product Sales</h2>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <div>
            <label>From</label>
            <input type="date" value={ppFrom} onChange={(e) => setPpFrom(e.target.value)} />
          </div>
          <div>
            <label>To</label>
            <input type="date" value={ppTo} onChange={(e) => setPpTo(e.target.value)} />
          </div>
          <button className="primary" onClick={() => void loadPartyProducts()} disabled={ppBusy}>
            {ppBusy ? "Loading…" : "Generate report"}
          </button>
          <button
            onClick={() =>
              void exportXlsx(
                "party-products",
                () => api.partyProductSalesXlsx(ppFrom || undefined, ppTo || undefined),
                `party-product-sales_${periodTag(ppFrom, ppTo)}.xlsx`,
              )
            }
            disabled={xlsxBusy !== null}
          >
            {xlsxBusy === "party-products" ? "Preparing…" : "Export Excel"}
          </button>
        </div>
        <p style={{ opacity: 0.7, fontSize: 12, marginBottom: 12 }}>
          What each party spent per product across all its confirmed sale
          invoices; the party band shows that party's total. Leave the dates empty
          for full history.
        </p>
        {ppLoaded && partyProducts && <PartyProductTable report={partyProducts} />}
      </div>
      )}

      {showPartyPurchases && (
      <div className="card" id="report-party-product-purchases">
        <h2>Party Product Purchases</h2>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <div>
            <label>From</label>
            <input type="date" value={puFrom} onChange={(e) => setPuFrom(e.target.value)} />
          </div>
          <div>
            <label>To</label>
            <input type="date" value={puTo} onChange={(e) => setPuTo(e.target.value)} />
          </div>
          <button className="primary" onClick={() => void loadPartyPurchases()} disabled={puBusy}>
            {puBusy ? "Loading…" : "Generate report"}
          </button>
          <button
            onClick={() =>
              void exportXlsx(
                "party-purchases",
                () => api.partyProductPurchasesXlsx(puFrom || undefined, puTo || undefined),
                `party-product-purchases_${periodTag(puFrom, puTo)}.xlsx`,
              )
            }
            disabled={xlsxBusy !== null}
          >
            {xlsxBusy === "party-purchases" ? "Preparing…" : "Export Excel"}
          </button>
        </div>
        <p style={{ opacity: 0.7, fontSize: 12, marginBottom: 12 }}>
          What each party supplied per product across all its confirmed purchase
          invoices; the party band shows that party's total. Leave the dates empty
          for full history.
        </p>
        {puLoaded && partyPurchases && <PartyProductTable report={partyPurchases} />}
      </div>
      )}

      {showRecovery && (
      <div className="card" id="report-customer-recovery">
        <h2>Customer Recovery — Cash Received</h2>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <div style={{ minWidth: 260 }}>
            <label>Month</label>
            <SearchableSelect
              value={String(recoveryIndex)}
              onChange={(next) => setRecoveryIndex(Number(next))}
              placeholder="Month"
              emptyText="No months"
              options={recoveryMonths.map((period, index) => ({
                value: String(index),
                label: period.label,
              }))}
            />
          </div>
          <button
            onClick={() =>
              void exportXlsx(
                "customer-recovery",
                () => api.customerRecoveryXlsx(recoveryPeriod?.from, recoveryPeriod?.to),
                `customer-recovery_${periodTag(recoveryPeriod?.from ?? "", recoveryPeriod?.to ?? "")}.xlsx`,
              )
            }
            disabled={xlsxBusy !== null || !recovery}
          >
            {xlsxBusy === "customer-recovery" ? "Preparing…" : "Export Excel"}
          </button>
        </div>
        <p style={{ opacity: 0.7, fontSize: 12, marginBottom: 12 }}>
          Every receipt recorded against a customer in the selected month, grouped by
          customer. Cash/bank/cheque invoices settled at creation are not receipts.
        </p>
        {recoveryBusy && !recovery && <p>Loading…</p>}
        {recovery && (
          <table>
            <thead>
              <tr>
                <th>Customer</th>
                <th>Date</th>
                <th>Voucher</th>
                <th>Method</th>
                <th>Reference</th>
                <th className="num">Amount</th>
              </tr>
            </thead>
            <tbody>
              {recovery.parties.length === 0 && (
                <tr>
                  <td colSpan={6} style={{ opacity: 0.7 }}>
                    No receipts from customers in this month.
                  </td>
                </tr>
              )}
              {recovery.parties.map((party) => (
                <Fragment key={party.partyId}>
                  <tr>
                    <td
                      colSpan={5}
                      style={{
                        background: "var(--accent-soft)",
                        fontWeight: 700,
                        letterSpacing: "0.03em",
                        fontSize: 12,
                      }}
                    >
                      {party.name}
                      {party.code ? ` (${party.code})` : ""} — {party.receipts.length} receipt(s)
                    </td>
                    <td
                      className="num"
                      style={{ background: "var(--accent-soft)", fontWeight: 700 }}
                    >
                      {money(party.total)}
                    </td>
                  </tr>
                  {party.receipts.map((receipt) => (
                    <tr key={receipt.receiptId}>
                      <td />
                      <td>{formatDate(receipt.receiptDate)}</td>
                      <td>{receipt.voucherNumber}</td>
                      <td>{receipt.paymentMethod}</td>
                      <td>{receipt.notes ?? "—"}</td>
                      <td className="num">{money(receipt.amount)}</td>
                    </tr>
                  ))}
                </Fragment>
              ))}
              <tr className="total">
                <td colSpan={5}>
                  Grand total ({recovery.receiptCount} receipts) · CASH{" "}
                  {money(recovery.byMethod.CASH)} · BANK {money(recovery.byMethod.BANK)} · CHEQUE{" "}
                  {money(recovery.byMethod.CHEQUE)}
                </td>
                <td className="num">{money(recovery.total)}</td>
              </tr>
            </tbody>
          </table>
        )}
      </div>
      )}

      {showExpenseReport && (
      <div className="card" id="report-expenses">
        <h2>Expenses{expenseReport ? ` (${expenseReport.count})` : ""}</h2>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <div>
            <label>From</label>
            <input type="date" value={expenseFrom} onChange={(e) => setExpenseFrom(e.target.value)} />
          </div>
          <div>
            <label>To</label>
            <input type="date" value={expenseTo} onChange={(e) => setExpenseTo(e.target.value)} />
          </div>
          <div>
            <label>Format</label>
            <SearchableSelect
              value={expenseFormat}
              onChange={(next) => {
                const format = next === "list" ? "list" : "chart";
                setExpenseFormat(format);
                localStorage.setItem(EXPENSE_FORMAT_KEY, format);
              }}
              ariaLabel="Expense report format"
              options={[
                { value: "chart", label: "Monthly chart" },
                { value: "list", label: "Simple list" },
              ]}
            />
          </div>
          <button className="primary" onClick={() => void loadExpenseReport()} disabled={expenseBusy}>
            {expenseBusy ? "Loading…" : "Generate report"}
          </button>
          <button
            onClick={() =>
              void exportXlsx(
                "expenses",
                () => api.expenseReportXlsx(expenseFrom || undefined, expenseTo || undefined),
                `expenses_${periodTag(expenseFrom, expenseTo)}.xlsx`,
              )
            }
            disabled={xlsxBusy !== null}
          >
            {xlsxBusy === "expenses" ? "Preparing…" : "Export Excel"}
          </button>
        </div>
        <p style={{ opacity: 0.7, fontSize: 12, marginBottom: 12 }}>
          Every expense head with movement in the period, at the same display codes as the
          trial balance, spread across the months of the report year (
          {expenseReport ? expenseReport.year : new Date().getFullYear()}). Headings are
          indented and carry the subtotal of the accounts beneath them. Note 21's materials
          print as consumed by the production and packing orders. Payments to suppliers and
          customers are listed separately and are not added to the expense total. Leave the
          dates empty for all posted entries. Format switches between the monthly chart
          (January–December columns and a total) and the plain code / level / amount list.
        </p>
        {expenseLoaded && expenseReport && expenseFormat === "list" && (
          <table>
            <thead>
              <tr>
                <th>Code</th>
                <th>Expense level</th>
                <th className="num">Amount</th>
              </tr>
            </thead>
            <tbody>
              {expenseReport.rows.length === 0 && (
                <tr>
                  <td colSpan={3} style={{ opacity: 0.7 }}>
                    No expense movement in this period.
                  </td>
                </tr>
              )}
              {expenseReport.rows.map((row) => (
                <tr key={row.key} style={row.isHeading ? { fontWeight: 600 } : undefined}>
                  <td>{row.code}</td>
                  <td style={{ paddingLeft: 8 }}>{row.name}</td>
                  <td className="num">{money(row.amount)}</td>
                </tr>
              ))}
              <tr className="total">
                <td colSpan={2}>Total Expenses</td>
                <td className="num">{money(expenseReport.total)}</td>
              </tr>
            </tbody>
          </table>
        )}
        {expenseLoaded && expenseReport && expenseFormat === "chart" && (
          <table>
            <thead>
              <tr>
                <th>(ID) Account Name</th>
                {expenseReport.months.map((month) => (
                  <th key={month} className="num">
                    {month}
                  </th>
                ))}
                <th className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {expenseReport.rows.length === 0 && (
                <tr>
                  <td colSpan={expenseReport.months.length + 2} style={{ opacity: 0.7 }}>
                    No expense movement in this period.
                  </td>
                </tr>
              )}
              {expenseReport.rows.map((row) => (
                <tr key={row.key} style={row.isHeading ? { fontWeight: 600 } : undefined}>
                  <td style={{ paddingLeft: 8 + (row.level - 1) * 16 }}>
                    {`(${row.code}) ${row.name}`}
                  </td>
                  {row.monthly.map((value, index) => (
                    <td key={index} className="num">
                      {amount(value)}
                    </td>
                  ))}
                  <td className="num">{money(row.amount)}</td>
                </tr>
              ))}
              <tr className="total">
                <td>Total Expenses</td>
                {expenseReport.monthTotals.map((value, index) => (
                  <td key={index} className="num">
                    {amount(value)}
                  </td>
                ))}
                <td className="num">{money(expenseReport.total)}</td>
              </tr>
            </tbody>
          </table>
        )}

        {expenseLoaded && expenseReport && expenseReport.partyPayments.length > 0 && (
          <>
            <h3 style={{ marginTop: 20 }}>
              Paid to parties — {money(expenseReport.partyPaymentsTotal)}
            </h3>
            <table>
              <thead>
                <tr>
                  <th>Party</th>
                  <th>Type</th>
                  <th>Vouchers</th>
                  <th className="num">Amount</th>
                </tr>
              </thead>
              <tbody>
                {expenseReport.partyPayments.map((payment) => (
                  <tr key={payment.partyId ?? "unassigned"}>
                    <td>{payment.name}</td>
                    <td>{payment.partyType ?? "—"}</td>
                    <td style={{ fontSize: 12 }}>{payment.vouchers.join(", ")}</td>
                    <td className="num">{money(payment.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}

        {expenseLoaded && expenseReport && (
          <>
            <h3 style={{ marginTop: 20 }}>Cash &amp; bank reconciliation</h3>
            <table>
              <thead>
                <tr>
                  <th>Source</th>
                  <th className="num">Money out</th>
                </tr>
              </thead>
              <tbody>
                {expenseReport.reconciliation.lines.map((line) => (
                  <tr key={line.source}>
                    <td>{line.label}</td>
                    <td className="num">{money(line.amount)}</td>
                  </tr>
                ))}
                <tr className="total">
                  <td>Total money out (cash {money(expenseReport.reconciliation.cashOut)}, bank{" "}
                    {money(expenseReport.reconciliation.bankOut)})</td>
                  <td className="num">{money(expenseReport.reconciliation.outTotal)}</td>
                </tr>
                <tr>
                  <td colSpan={2} style={{ opacity: 0.7, fontSize: 12 }}>
                    Money in over the same accounts: {money(expenseReport.reconciliation.inTotal)}.
                  </td>
                </tr>
              </tbody>
            </table>
          </>
        )}
      </div>
      )}

      {showJv && (
      <div className="card" id="report-journal-vouchers">
        <h2>Journal Vouchers{jvReport ? ` (${jvReport.voucherCount})` : ""}</h2>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <div>
            <label>Month</label>
            <SearchableSelect
              value={jvMonth?.from ?? ""}
              onChange={(next) => {
                const month = months.find((period) => period.from === next);
                if (!month) return;
                setJvFrom(month.from);
                setJvTo(month.to);
                void loadJournalVouchers({ from: month.from, to: month.to });
              }}
              placeholder="Jump to month…"
              emptyText="No matching month"
              options={months.map((period) => ({ value: period.from, label: period.label }))}
            />
          </div>
          <div>
            <label>From</label>
            <input type="date" value={jvFrom} onChange={(e) => setJvFrom(e.target.value)} />
          </div>
          <div>
            <label>To</label>
            <input type="date" value={jvTo} onChange={(e) => setJvTo(e.target.value)} />
          </div>
          <button className="primary" onClick={() => void loadJournalVouchers()} disabled={jvBusy}>
            {jvBusy ? "Loading…" : "Generate report"}
          </button>
        </div>
        <p style={{ opacity: 0.7, fontSize: 12, marginBottom: 12 }}>
          Every manual journal voucher (JV-) dated in the period, summed per account head.
          Debit is what was sent to the head, credit what was received from it, and Total is
          the movement through the head. Leave the dates empty for every voucher.
        </p>
        {jvLoaded && jvReport && (
          <table>
            <thead>
              <tr>
                <th>(ID) Account head</th>
                <th>Level</th>
                <th className="num">Vouchers</th>
                <th className="num">Debit</th>
                <th className="num">Credit</th>
                <th className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {jvReport.rows.length === 0 && (
                <tr>
                  <td colSpan={6} style={{ opacity: 0.7 }}>
                    No journal vouchers in this period.
                  </td>
                </tr>
              )}
              {jvReport.rows.map((row) => (
                <tr key={row.accountId}>
                  <td style={{ paddingLeft: 8 + (row.level - 1) * 16 }}>
                    {`(${row.displayCode}) ${row.name}`}
                  </td>
                  <td>L{row.level}</td>
                  <td className="num">{row.voucherCount}</td>
                  <td className="num">{amount(row.debit)}</td>
                  <td className="num">{amount(row.credit)}</td>
                  <td className="num">{money(row.total)}</td>
                </tr>
              ))}
              <tr className="total">
                <td colSpan={3}>Total movement ({jvReport.voucherCount} vouchers)</td>
                <td className="num">{money(jvReport.totalDebit)}</td>
                <td className="num">{money(jvReport.totalCredit)}</td>
                <td className="num">{money(jvReport.total)}</td>
              </tr>
            </tbody>
          </table>
        )}
      </div>
      )}

      {showCash && (
      <div className="card" id="report-cash-book">
        <h2>Cash Book (all cash accounts)</h2>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <div>
            <label>From</label>
            <input type="date" value={cashFrom} onChange={(e) => setCashFrom(e.target.value)} />
          </div>
          <div>
            <label>To</label>
            <input type="date" value={cashTo} onChange={(e) => setCashTo(e.target.value)} />
          </div>
          <button className="primary" onClick={() => void loadCashBook()} disabled={cashBusy}>
            {cashBusy ? "Loading…" : "Load cash book"}
          </button>
          <button
            onClick={() =>
              void exportXlsx(
                "cash",
                () => api.cashBookXlsx(cashFrom || undefined, cashTo || undefined),
                `cash-book_${periodTag(cashFrom, cashTo)}.xlsx`,
              )
            }
            disabled={xlsxBusy !== null}
          >
            {xlsxBusy === "cash" ? "Preparing…" : "Export Excel"}
          </button>
        </div>
        {cashLoaded && <LedgerTable rows={cashBook} caption="in this period" />}
      </div>
      )}
    </>
  );
}
