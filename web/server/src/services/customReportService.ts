/**
 * Editable Profit & Loss / Balance Sheet headings.
 *
 * A template is a list of headings. An "accounts" heading sums the
 * chart-of-accounts nodes the user picked — picking a parent covers its whole
 * subtree — and a "subtotal" heading is a signed sum of other account headings.
 * Values come from AccountingService.getTrialBalance: period movement for the
 * P&L, closing balances as at a date for the balance sheet, so a custom report
 * can never disagree with the standard one.
 *
 * Templates are stored as JSON in `settings` (group REPORTS, one key per
 * statement), so this feature needs no schema migration.
 */
import type { AccountType } from "../domain/enums.js";
import { ValidationError } from "../domain/errors.js";
import { formatDayMonthYear } from "../domain/dateValidation.js";
import { Decimal, sideOf, toStorage } from "../domain/money.js";
import type { SqlDatabase } from "../db/types.js";
import { AccountRepository, type AccountRow } from "../repositories/accountRepository.js";
import { SettingsRepository } from "../repositories/settingsRepository.js";
import {
  AccountingService,
  type TrialBalanceRow,
} from "./accountingService.js";
import { csvEscape, ReportService } from "./reportService.js";
import { COST_OF_REVENUE_SPECS, MATERIAL_HEADING_IDS } from "./costOfRevenue.js";
import { compareAccountCode } from "./trialBalanceLayout.js";
import { resolvePlFace, type PlFaceLine } from "./plFace.js";
import {
  customerAdvancesFrom,
  resolveBsFace,
  bsFaceLines,
  type BsFace,
  type PartySplit,
} from "./bsFace.js";

export type CustomReportKind = "PL" | "BS";

export interface CustomHeadingPart {
  headingId: string;
  sign: 1 | -1;
}

export interface CustomHeading {
  id: string;
  name: string;
  /** Printed note/reference number, e.g. 20-29 on the printed P&L. */
  note?: string;
  /** Print this heading's line in bold. */
  bold?: boolean;
  /** "accounts" sums CoA nodes; "subtotal" adds/subtracts other headings. */
  kind: "accounts" | "subtotal";
  /** P&L only: "opening" reads balances carried into the period. */
  basis?: "opening";
  accountIds: number[];
  /** Account headings only: subtrees left out of this heading. */
  excludedAccountIds?: number[];
  /** Subtotal headings only: the account headings it adds and subtracts. */
  parts: CustomHeadingPart[];
}

/** One printed line: a picked node, one of its sub-accounts, or an unassigned account. */
export interface CustomReportRow {
  accountId: number;
  code: string;
  name: string;
  depth: number;
  /** The account's own value (not its subtree's), in its natural sign. */
  value: number;
  /** Side the line sits on (debit- or credit-positive); "" when the value is zero. */
  side: "Dr" | "Cr" | "";
  /** Explicitly picked by the user, so it keeps a zero line. */
  selected: boolean;
  /** Has sub-account lines printed under it. */
  isHeader: boolean;
}

export interface CustomReportHeadingResult extends CustomHeading {
  value: number;
  /** Side the heading's signed total sits on; "" when it is zero. */
  side: "Dr" | "Cr" | "";
  rows: CustomReportRow[];
}

export interface CustomReportResult {
  kind: CustomReportKind;
  headings: CustomReportHeadingResult[];
  /**
   * P&L only: the fixed printed face, always rendered from the default
   * template so heading edits (which belong to the notes) cannot change it.
   */
  face?: PlFaceLine[];
  /** Balance sheet only: the fixed two-column classified face. */
  bsFace?: BsFace;
  /** Accounts no heading covers, so the report still ties out. */
  unassigned: { value: number; side: "Dr" | "Cr" | ""; rows: CustomReportRow[] };
  /** Standard-report totals for the footer. */
  footer: Array<{ label: string; value: number; side: "Dr" | "Cr" | "" }>;
  /** Balance sheet only; null for the P&L. */
  balanced: boolean | null;
}

export interface CustomReportOptions {
  from?: string | null;
  to?: string | null;
  /** Balance sheet "as at" date (defaults to `to`, else everything posted). */
  asAt?: string | null;
}

/**
 * The order-consumption value the P&L uses for its material cost of sales:
 * what the production and packing orders dated in the period actually consumed.
 */
export interface OrderConsumptionOverride {
  rawMaterials: number;
  packingMaterials: number;
  total: number;
}

const SETTINGS_GROUP = "REPORTS";
const SETTING_KEYS: Record<CustomReportKind, string> = {
  PL: "custom_pl_report",
  BS: "custom_bs_report",
};

export const MAX_CUSTOM_HEADINGS = 250;
/** Template version; older saved P&L defaults are replaced by the CoA layout. */
const PL_TEMPLATE_VERSION = 2;
const MAX_HEADING_NAME = 80;
const MAX_HEADING_ID = 40;
const MAX_NOTE = 20;
/** Virtual account id for the balance sheet's unposted profit line. */
export const NET_PROFIT_ACCOUNT_ID = 0;
const NET_PROFIT_LABEL = "Net profit (P&L)";
/** Virtual account id for profit earned before the selected P&L period. */
export const OPENING_PROFIT_ACCOUNT_ID = -1;
const OPENING_PROFIT_LABEL = "Opening profit/(loss) before period";

/** Account types each statement may reference. */
const REPORT_TYPES: Record<CustomReportKind, readonly AccountType[]> = {
  PL: ["REVENUE", "EXPENSE"],
  BS: ["ASSET", "LIABILITY", "EQUITY"],
};

/** Account types a heading may reference, including the opening-profit exception. */
function allowedTypes(kind: CustomReportKind, basis?: "opening"): ReadonlySet<AccountType> {
  return new Set(basis === "opening" ? (["EQUITY"] as const) : REPORT_TYPES[kind]);
}

function byAccountCode(a: { account_code: string }, b: { account_code: string }): number {
  return compareAccountCode(a.account_code, b.account_code);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * The P&L shows the chart of accounts, not renamed buckets: every heading that
 * sums more than one account becomes one heading per account, named exactly as
 * the account is named in the chart, and valuing only that account's own
 * balance (its children become their own headings too, so nothing counts
 * twice). Material headings keep their aggregate line because their value is
 * the order-consumption figure, not a ledger balance.
 */
function expandPlHeadings(
  headings: readonly CustomHeading[],
  accounts: readonly AccountRow[],
): CustomHeading[] {
  const byId = new Map(accounts.map((account) => [account.id, account]));
  const childrenByParent = new Map<number, AccountRow[]>();
  for (const account of accounts) {
    if (account.account_type !== "REVENUE" && account.account_type !== "EXPENSE") continue;
    const parent = account.parent_account_id;
    if (parent == null || parent === account.id) continue;
    const siblings = childrenByParent.get(parent) ?? [];
    siblings.push(account);
    childrenByParent.set(parent, siblings);
  }
  for (const siblings of childrenByParent.values()) siblings.sort(byAccountCode);

  const hasAncestorIn = (accountId: number, set: ReadonlySet<number>): boolean => {
    const seen = new Set<number>([accountId]);
    let parent = byId.get(accountId)?.parent_account_id ?? null;
    while (parent != null && !seen.has(parent)) {
      if (set.has(parent)) return true;
      seen.add(parent);
      parent = byId.get(parent)?.parent_account_id ?? null;
    }
    return false;
  };
  /** The accounts a heading covers, the same rule the renderer applies. */
  const coveredIds = (heading: CustomHeading): number[] => {
    const selected = new Set(heading.accountIds);
    const excluded = new Set(heading.excludedAccountIds ?? []);
    const covered = new Set<number>();
    const addSubtree = (accountId: number): void => {
      if (excluded.has(accountId) || covered.has(accountId)) return;
      covered.add(accountId);
      for (const child of childrenByParent.get(accountId) ?? []) addSubtree(child.id);
    };
    for (const accountId of selected) {
      if (hasAncestorIn(accountId, selected) || hasAncestorIn(accountId, excluded)) continue;
      addSubtree(accountId);
    }
    return [...covered].sort((a, b) =>
      compareAccountCode(byId.get(a)?.account_code ?? "", byId.get(b)?.account_code ?? ""),
    );
  };

  const expanded = new Map<string, string[]>();
  const usedIds = new Set(headings.map((heading) => heading.id));
  const out: CustomHeading[] = [];
  for (const heading of headings) {
    const keepAsIs =
      heading.kind !== "accounts" ||
      heading.basis === "opening" ||
      heading.accountIds.length === 0 ||
      MATERIAL_HEADING_IDS.includes(heading.id);
    if (keepAsIs) {
      // The material buckets keep their aggregate line but still wear the name
      // the chart gives the account.
      const root =
        heading.kind === "accounts" && MATERIAL_HEADING_IDS.includes(heading.id)
          ? byId.get(heading.accountIds[0] ?? -1)
          : undefined;
      out.push(root ? { ...heading, name: root.account_name } : heading);
      continue;
    }
    const accountIds = coveredIds(heading);
    if (accountIds.length === 0) {
      out.push(heading);
      continue;
    }
    // A single account keeps its heading but is named as the chart names it.
    if (accountIds.length === 1) {
      const account = byId.get(accountIds[0]!);
      out.push(account ? { ...heading, name: account.account_name } : heading);
      continue;
    }
    const replacements: string[] = [];
    for (const accountId of accountIds) {
      const account = byId.get(accountId);
      if (!account) continue;
      let id = `a${accountId}`;
      if (usedIds.has(id)) id = `${heading.id.slice(0, 32)}-${accountId}`;
      usedIds.add(id);
      replacements.push(id);
      const childIds = (childrenByParent.get(accountId) ?? []).map((child) => child.id);
      out.push({
        id,
        name: account.account_name,
        ...(heading.note ? { note: heading.note } : {}),
        kind: "accounts",
        accountIds: [accountId],
        ...(childIds.length > 0 ? { excludedAccountIds: childIds } : {}),
        parts: [],
      });
    }
    expanded.set(heading.id, replacements);
  }

  // Subtotals keep adding the same accounts, now one part per account heading.
  for (const heading of out) {
    if (heading.kind !== "subtotal") continue;
    const parts: CustomHeadingPart[] = [];
    for (const part of heading.parts) {
      const replacements = expanded.get(part.headingId);
      if (!replacements) {
        parts.push(part);
        continue;
      }
      for (const id of replacements) parts.push({ headingId: id, sign: part.sign });
    }
    heading.parts = dedupeParts(parts);
  }
  return out;
}

function dedupeParts(parts: readonly CustomHeadingPart[]): CustomHeadingPart[] {
  const seen = new Map<string, 1 | -1>();
  for (const part of parts) {
    if (!seen.has(part.headingId)) seen.set(part.headingId, part.sign);
  }
  return [...seen.entries()].map(([headingId, sign]) => ({ headingId, sign }));
}

/** Starting headings: the printed "Profit and Loss (Spinning)" and classified balance sheet. */
function defaultTemplate(kind: CustomReportKind, accounts: readonly AccountRow[]): CustomHeading[] {
  const byCode = new Map(accounts.map((account) => [account.account_code, account.id]));
  const ids = (...codes: string[]): number[] =>
    codes.flatMap((code) => {
      const id = byCode.get(code);
      return id == null ? [] : [id];
    });
  const account = (
    id: string,
    name: string,
    note: string,
    codes: string[] = [],
    excludedCodes: string[] = [],
  ): CustomHeading => {
    const excludedAccountIds = ids(...excludedCodes);
    return {
      id,
      name,
      note,
      kind: "accounts",
      accountIds: ids(...codes),
      ...(excludedAccountIds.length > 0 ? { excludedAccountIds } : {}),
      parts: [],
    };
  };
  const subtotal = (
    id: string,
    name: string,
    parts: Array<[string, 1 | -1]>,
    note?: string,
  ): CustomHeading => ({
    id,
    name,
    ...(note ? { note } : {}),
    bold: true,
    kind: "subtotal",
    accountIds: [],
    parts: parts.map(([headingId, sign]) => ({ headingId, sign })),
  });

  // Classified balance sheet. Account headings partition the chart exactly
  // once so the notes can still show the control accounts; the printed face
  // swaps Accounts Receivable / Payable for the gross supplier/customer split
  // (see bsFace.ts). "Other current assets" is the Assets tree minus everything
  // already shown (fixed, leased, inventory, cash, receivables control), so a
  // new current account can never fall off the sheet.
  if (kind === "BS") {
    const inventoryCodes = ["1200", "1210", "1220", "15230", "15250"];
    return [
      account("fixed-assets", "Fixed assets", "1", [
        "11",
        "1500",
        "1501",
        "1502",
        "1503",
        "1504",
        "1505",
      ]),
      account("leased-assets", "Leased assets", "2", ["12"]),
      account("inventory", "Inventory", "3", inventoryCodes),
      // The control account, kept for the notes; the face shows customer
      // receivables / supplier payables gross instead.
      account("receivables", "Accounts receivable", "4", ["1100"]),
      account("cash-bank", "Cash & bank", "5", ["1000", "1010", "15800"]),
      account("other-current-assets", "Other current assets", "6", ["1", "1300"], [
        "11",
        "12",
        "1000",
        "1010",
        "1100",
        "1500",
        "1501",
        "1502",
        "1503",
        "1504",
        "1505",
        "15800",
        ...inventoryCodes,
      ]),
      // "2" catches accounts filed directly under Liabilities (e.g. borrowing
      // groups created later) so they land in non-current rather than nowhere.
      account("non-current-liabilities", "Non-current liabilities", "7", ["2"], ["21"]),
      account("current-liabilities", "Accounts payable", "8", ["2000"]),
      account("taxes-other", "Taxes & other current liabilities", "9", ["21", "2100", "2200"], [
        "2000",
      ]),
      account("equity-capital", "Capital & earnings", "10", ["3", "3000", "3100"]),
      {
        id: "net-profit",
        name: "Net profit (P&L)",
        note: "11",
        kind: "accounts",
        accountIds: [NET_PROFIT_ACCOUNT_ID],
        parts: [],
      },
    ];
  }

  const costCategories: CustomHeading[] = COST_OF_REVENUE_SPECS.map((spec) =>
    account(spec.id, spec.name, spec.note, [...spec.codes], [...(spec.excludedCodes ?? [])]),
  );
  const costParts = costCategories.map((heading): [string, 1] => [heading.id, 1]);

  const adminCategories: CustomHeading[] = [
    account(
      "salaries-wages-admin",
      "Salaries & Wages",
      "22",
      ["52"],
      ["5202", "5205", "5206", "5207", "5208", "5209", "5210", "ACCOUNT-00017"],
    ),
    account("fees", "Fees", "22", ["ACCOUNT-00017"]),
    account("other-maintenance", "Other", "22", ["5202"], ["52022"]),
    account("ho-furniture", "HO Furniture", "22", ["52022"]),
    account("travel-conveyance", "Travel & Conveyance", "22", ["5205", "ACCOUNT-00014"]),
    account("zakat", "Zakat", "22", ["5207", "520906"]),
    account("fee-subscription", "Fee & Subscription", "22", ["5208"]),
    account(
      "other-overhead",
      "Other",
      "22",
      ["5209"],
      ["520901", "520902", "520903", "520904", "520905", "520906", "520910"],
    ),
    account("misc-admin", "Miscellaneous Expenses", "22", ["34550003", "64008"]),
    account("vehicle-token-tax", "Vehicle Token Tax & Others", "22", ["34550004"]),
  ];
  const adminParts = adminCategories.map((heading): [string, 1] => [heading.id, 1]);

  const financeCategories: CustomHeading[] = [
    account("financial-expenses", "Financial Expenses", "25", ["5210"], ["52101", "52102", "ACCOUNT-00013"]),
    account("bank-charges", "Bank Charges", "25", ["52102"]),
    account("interest", "Interest", "25", ["52101", "ACCOUNT-00013"]),
  ];
  const financeParts = financeCategories.map((heading): [string, 1] => [heading.id, 1]);

  const profitParts: Array<[string, 1 | -1]> = [
    ["sales-net", 1],
    ["cost-of-sales", -1],
    ["administrative-expenses", -1],
    ["selling-distribution", -1],
    ["promotional-public-relations", -1],
    ["other-income", 1],
    ["financial-charges", -1],
    ["others", -1],
  ];

  return expandPlHeadings([
    // Sales - Net = printed 411 Sales Revenue + 421 Sales Returns & Allowances.
    { ...account("sales-net", "Sales - Net", "20", ["4000", "4100"]), bold: true },
    ...costCategories,
    subtotal("cost-of-sales", "Cost of Revenue", costParts, "21"),
    subtotal("gross-profit", "Gross Profit/(Loss)", [
      ["sales-net", 1],
      ["cost-of-sales", -1],
    ]),
    ...adminCategories,
    subtotal("administrative-expenses", "Administrative Expenses", adminParts, "22"),
    account("selling-distribution", "Selling & Distribution", "23", ["6100", "5206"]),
    account("promotional-public-relations", "Promotional & Public Relations", "23", ["520910"]),
    subtotal("selling-distribution-expenses", "Selling & Distribution Expenses", [
      ["selling-distribution", 1],
      ["promotional-public-relations", 1],
    ]),
    subtotal("operating-expenses", "Operating Expenses", [
      ["administrative-expenses", 1],
      ["selling-distribution-expenses", 1],
    ]),
    subtotal("operating-profit", "Operating Profit/(Loss)", [
      ["sales-net", 1],
      ["cost-of-sales", -1],
      ["administrative-expenses", -1],
      ["selling-distribution-expenses", -1],
    ]),
    account("other-income", "Other Income", "24"),
    ...financeCategories,
    subtotal("financial-charges", "Finance Cost", financeParts, "25"),
    account("others", "Others", "26"),
    subtotal("profit-before-tax", "Profit Before Taxation", profitParts),
    account("taxation-current", "Income Tax", "27", ["53"]),
    subtotal("profit-after-tax", "Net Profit After Tax", [
      ...profitParts,
      ["taxation-current", -1],
    ]),
    account("prior-year-adjustment", "Prior Year Adjustment", "28"),
    {
      id: "accumulated-profit-bf",
      name: "Acc. Profit/(Loss) B/F (y/opening)",
      note: "29",
      kind: "accounts",
      basis: "opening",
      accountIds: [OPENING_PROFIT_ACCOUNT_ID],
      parts: [],
    },
    subtotal("profit-cf", "Profit/(Loss) C/F to B/Sheet", [
      ...profitParts,
      ["taxation-current", -1],
      ["prior-year-adjustment", 1],
      ["accumulated-profit-bf", 1],
    ]),
  ], accounts);
}

/**
 * Stored template → headings, dropping anything that no longer exists (deleted
 * accounts, renamed/deleted headings). A missing or unreadable template falls
 * back to the defaults, so a corrupt row can never take the report down.
 */
function readTemplate(
  raw: unknown,
  kind: CustomReportKind,
  accounts: readonly AccountRow[],
): CustomHeading[] | null {
  const record = asRecord(raw);
  if (!record || !Array.isArray(record.headings)) return null;

  const accountsById = new Map(accounts.map((account) => [account.id, account]));
  const headings: CustomHeading[] = [];
  const ids = new Set<string>();

  for (const item of record.headings) {
    const heading = asRecord(item);
    if (!heading) continue;
    const id = typeof heading.id === "string" ? heading.id.trim().slice(0, MAX_HEADING_ID) : "";
    const name = typeof heading.name === "string" ? heading.name.trim().slice(0, MAX_HEADING_NAME) : "";
    const note =
      typeof heading.note === "string" ? heading.note.trim().slice(0, MAX_NOTE) || undefined : undefined;
    const bold = typeof heading.bold === "boolean" ? heading.bold : undefined;
    if (!id || !name || ids.has(id)) continue;
    ids.add(id);

    if (heading.kind === "subtotal") {
      const parts = Array.isArray(heading.parts)
        ? heading.parts.flatMap((rawPart): CustomHeadingPart[] => {
            const part = asRecord(rawPart);
            if (!part || typeof part.headingId !== "string" || !part.headingId.trim()) return [];
            return [{ headingId: part.headingId.trim(), sign: part.sign === -1 ? -1 : 1 }];
          })
        : [];
      headings.push({
        id,
        name,
        ...(note ? { note } : {}),
        ...(bold !== undefined ? { bold } : {}),
        kind: "subtotal",
        accountIds: [],
        parts: dedupeParts(parts),
      });
      continue;
    }

    const basis = kind === "PL" && heading.basis === "opening" ? "opening" : undefined;
    const allowed = allowedTypes(kind, basis);
    const accountIds: number[] = [];
    for (const rawId of Array.isArray(heading.accountIds) ? heading.accountIds : []) {
      const accountId = Number(rawId);
      if (!Number.isInteger(accountId) || accountIds.includes(accountId)) continue;
      if (accountId === NET_PROFIT_ACCOUNT_ID) {
        if (kind === "BS") accountIds.push(accountId);
        continue;
      }
      if (accountId === OPENING_PROFIT_ACCOUNT_ID) {
        if (basis === "opening") accountIds.push(accountId);
        continue;
      }
      const account = accountsById.get(accountId);
      if (account && allowed.has(account.account_type)) accountIds.push(accountId);
    }
    const excludedAccountIds: number[] = [];
    for (const rawId of Array.isArray(heading.excludedAccountIds)
      ? heading.excludedAccountIds
      : []) {
      const accountId = Number(rawId);
      if (!Number.isInteger(accountId) || accountId <= 0) continue;
      if (accountIds.includes(accountId) || excludedAccountIds.includes(accountId)) continue;
      const account = accountsById.get(accountId);
      if (account && allowed.has(account.account_type)) excludedAccountIds.push(accountId);
    }
    headings.push({
      id,
      name,
      ...(note ? { note } : {}),
      ...(bold !== undefined ? { bold } : {}),
      ...(basis ? { basis } : {}),
      kind: "accounts",
      accountIds,
      ...(excludedAccountIds.length > 0 ? { excludedAccountIds } : {}),
      parts: [],
    });
  }

  // Subtotal parts may name an account heading anywhere, or an earlier
  // subtotal (never a later one, so the values stay acyclic), and never itself.
  const accountHeadingIds = new Set(
    headings.filter((heading) => heading.kind === "accounts").map((heading) => heading.id),
  );
  const subtotalIndex = new Map(
    headings.flatMap((heading, index) =>
      heading.kind === "subtotal" ? [[heading.id, index] as const] : [],
    ),
  );
  headings.forEach((heading, index) => {
    if (heading.kind !== "subtotal") return;
    heading.parts = dedupeParts(
      heading.parts.filter((part) => {
        if (part.headingId === heading.id) return false;
        if (accountHeadingIds.has(part.headingId)) return true;
        const partIndex = subtotalIndex.get(part.headingId);
        return partIndex != null && partIndex < index;
      }),
    );
  });
  return headings;
}

/** Strict counterpart of readTemplate, for a template being saved. */
function validateTemplate(
  raw: unknown,
  kind: CustomReportKind,
  accounts: readonly AccountRow[],
): CustomHeading[] {
  const record = asRecord(raw);
  if (!record || !Array.isArray(record.headings)) {
    throw new ValidationError("A custom report needs a headings list.");
  }
  if (record.headings.length > MAX_CUSTOM_HEADINGS) {
    throw new ValidationError(`A custom report can have at most ${MAX_CUSTOM_HEADINGS} headings.`);
  }

  const accountsById = new Map(accounts.map((account) => [account.id, account]));
  const ids = new Set<string>();
  const headings: CustomHeading[] = record.headings.map((item, index) => {
    const heading = asRecord(item);
    if (!heading) throw new ValidationError(`Heading ${index + 1} is invalid.`);
    const id = typeof heading.id === "string" ? heading.id.trim() : "";
    const name = typeof heading.name === "string" ? heading.name.trim() : "";
    if (!id || id.length > MAX_HEADING_ID) {
      throw new ValidationError(`Heading ${index + 1} needs an id of at most ${MAX_HEADING_ID} characters.`);
    }
    if (!name || name.length > MAX_HEADING_NAME) {
      throw new ValidationError(`Heading ${index + 1} needs a name of at most ${MAX_HEADING_NAME} characters.`);
    }
    if (ids.has(id)) throw new ValidationError(`Duplicate heading id '${id}'.`);
    ids.add(id);
    if (heading.note != null && typeof heading.note !== "string") {
      throw new ValidationError(`Heading '${name}' has an invalid note.`);
    }
    const note = typeof heading.note === "string" ? heading.note.trim() : "";
    if (note.length > MAX_NOTE) {
      throw new ValidationError(`Heading '${name}' has a note longer than ${MAX_NOTE} characters.`);
    }
    if (heading.bold != null && typeof heading.bold !== "boolean") {
      throw new ValidationError(`Heading '${name}' has an invalid bold flag.`);
    }
    const bold = typeof heading.bold === "boolean" ? heading.bold : undefined;
    if (heading.basis != null && heading.basis !== "opening") {
      throw new ValidationError(`Heading '${name}' has an invalid value basis.`);
    }
    const basis = heading.basis === "opening" ? "opening" : undefined;
    if (basis && kind !== "PL") {
      throw new ValidationError("Only the profit & loss can use opening balances.");
    }

    if (heading.kind === "subtotal") {
      if (basis) throw new ValidationError(`Heading '${name}' cannot be a subtotal and use opening balances.`);
      const rawParts = Array.isArray(heading.parts) ? heading.parts : [];
      const parts: CustomHeadingPart[] = rawParts.map((rawPart, partIndex) => {
        const part = asRecord(rawPart);
        const headingId = part && typeof part.headingId === "string" ? part.headingId.trim() : "";
        if (!headingId) {
          throw new ValidationError(`Heading '${name}' has an invalid subtotal line ${partIndex + 1}.`);
        }
        if (part?.sign !== 1 && part?.sign !== -1) {
          throw new ValidationError(`Heading '${name}' has an invalid sign on '${headingId}'.`);
        }
        return { headingId, sign: part.sign };
      });
      if (new Set(parts.map((part) => part.headingId)).size !== parts.length) {
        throw new ValidationError(`Heading '${name}' lists the same heading twice.`);
      }
      if (parts.some((part) => part.headingId === id)) {
        throw new ValidationError(`Heading '${name}' cannot add itself.`);
      }
      return {
        id,
        name,
        ...(note ? { note } : {}),
        ...(bold !== undefined ? { bold } : {}),
        kind: "subtotal",
        accountIds: [],
        parts,
      };
    }

    if (heading.kind !== "accounts") {
      throw new ValidationError(`Heading '${name}' is neither an accounts nor a subtotal heading.`);
    }
    const allowed = allowedTypes(kind, basis);
    const accountIds: number[] = [];
    for (const rawId of Array.isArray(heading.accountIds) ? heading.accountIds : []) {
      const accountId = Number(rawId);
      if (!Number.isInteger(accountId)) {
        throw new ValidationError(`Heading '${name}' has an invalid account.`);
      }
      if (accountId === NET_PROFIT_ACCOUNT_ID) {
        if (kind === "BS") accountIds.push(accountId);
        continue;
      }
      if (accountId === OPENING_PROFIT_ACCOUNT_ID) {
        if (basis === "opening") accountIds.push(accountId);
        continue;
      }
      if (accountId < 0) {
        throw new ValidationError(`Heading '${name}' has an invalid account.`);
      }
      // A CoA row deleted after the template was saved is dropped, not an error.
      const account = accountsById.get(accountId);
      if (!account) continue;
      if (!allowed.has(account.account_type)) {
        throw new ValidationError(
          `Account '${account.account_code}' cannot be used on this report.`,
        );
      }
      if (!accountIds.includes(accountId)) accountIds.push(accountId);
    }
    const excludedAccountIds: number[] = [];
    for (const rawId of Array.isArray(heading.excludedAccountIds)
      ? heading.excludedAccountIds
      : []) {
      const accountId = Number(rawId);
      if (!Number.isInteger(accountId) || accountId <= 0) {
        throw new ValidationError(`Heading '${name}' has an invalid excluded account.`);
      }
      if (accountIds.includes(accountId)) {
        throw new ValidationError(`Heading '${name}' both includes and excludes the same account.`);
      }
      if (excludedAccountIds.includes(accountId)) continue;
      const account = accountsById.get(accountId);
      if (!account) continue;
      if (!allowed.has(account.account_type)) {
        throw new ValidationError(
          `Account '${account.account_code}' cannot be used on this report.`,
        );
      }
      excludedAccountIds.push(accountId);
    }
    return {
      id,
      name,
      ...(note ? { note } : {}),
      ...(bold !== undefined ? { bold } : {}),
      ...(basis ? { basis } : {}),
      kind: "accounts",
      accountIds,
      ...(excludedAccountIds.length > 0 ? { excludedAccountIds } : {}),
      parts: [],
    };
  });

  const accountHeadingIds = new Set(
    headings.filter((heading) => heading.kind === "accounts").map((heading) => heading.id),
  );
  const subtotalIndex = new Map(
    headings.flatMap((heading, index) =>
      heading.kind === "subtotal" ? [[heading.id, index] as const] : [],
    ),
  );
  headings.forEach((heading, index) => {
    if (heading.kind !== "subtotal") return;
    for (const part of heading.parts) {
      if (accountHeadingIds.has(part.headingId)) continue;
      const partIndex = subtotalIndex.get(part.headingId);
      if (partIndex != null && partIndex < index) continue;
      throw new ValidationError(
        `Heading '${heading.name}' adds '${part.headingId}', which is not an account heading or an earlier subtotal.`,
      );
    }
  });
  return headings;
}

/** The original, unmapped P&L defaults, saved before the CoA was mapped. */
const LEGACY_DEFAULT_HEADING_IDS = [
  "sales-net",
  "cost-of-sales",
  "gross-profit",
  "operating-expenses",
  "administrative-expenses",
  "selling-distribution",
  "operating-profit",
  "other-income",
  "financial-charges",
  "others",
  "profit-before-tax",
  "taxation-current",
  "profit-after-tax",
  "prior-year-adjustment",
  "accumulated-profit-bf",
  "profit-cf",
];

function isLegacyDefaultTemplate(headings: readonly CustomHeading[]): boolean {
  if (headings.length !== LEGACY_DEFAULT_HEADING_IDS.length) return false;
  if (!headings.every((heading, index) => heading.id === LEGACY_DEFAULT_HEADING_IDS[index])) {
    return false;
  }
  // Any real account selection means the user made the template their own.
  return headings.every(
    (heading) =>
      heading.kind === "subtotal" ||
      heading.accountIds.every((id) => id === OPENING_PROFIT_ACCOUNT_ID),
  );
}

/** Keep names/notes, replace the unmapped layout with the mapped defaults. */
function upgradeLegacyDefault(
  saved: readonly CustomHeading[],
  accounts: readonly AccountRow[],
): CustomHeading[] {
  const oldById = new Map(saved.map((heading) => [heading.id, heading]));
  return defaultTemplate("PL", accounts).map((heading) => {
    const old = oldById.get(heading.id);
    if (!old) return heading;
    return {
      ...heading,
      name: old.name,
      ...(old.note ? { note: old.note } : {}),
    };
  });
}

/**
 * The mapped P&L default saved before version 2, when each heading named a
 * bucket instead of the chart accounts inside it. An untouched saved copy is
 * replaced by the chart-of-accounts layout; a user-edited one is kept.
 */
const MAPPED_DEFAULT_PL_IDS = [
  "sales-net",
  "discount",
  "cost-of-goods-sold",
  "waste",
  "utility-expense",
  "advertisement",
  "other-cost",
  "raw-materials",
  "packing-material",
  "misc-cost",
  "repair-vehicle",
  "depreciation",
  "salaries-wages-mfg",
  "repair-maintenance",
  "insurance",
  "cost-of-sales",
  "gross-profit",
  "salaries-wages-admin",
  "fees",
  "other-maintenance",
  "ho-furniture",
  "travel-conveyance",
  "zakat",
  "fee-subscription",
  "other-overhead",
  "misc-admin",
  "vehicle-token-tax",
  "administrative-expenses",
  "selling-distribution",
  "promotional-public-relations",
  "selling-distribution-expenses",
  "operating-expenses",
  "operating-profit",
  "other-income",
  "financial-expenses",
  "bank-charges",
  "interest",
  "financial-charges",
  "others",
  "profit-before-tax",
  "taxation-current",
  "profit-after-tax",
  "prior-year-adjustment",
  "accumulated-profit-bf",
  "profit-cf",
];

function isMappedDefaultTemplate(headings: readonly CustomHeading[]): boolean {
  return (
    headings.length === MAPPED_DEFAULT_PL_IDS.length &&
    headings.every((heading, index) => heading.id === MAPPED_DEFAULT_PL_IDS[index])
  );
}

/** The old three-line balance sheet, replaced by the classified headings. */
function isLegacyBsTemplate(headings: readonly CustomHeading[]): boolean {
  const ids = ["assets", "liabilities", "equity"];
  return headings.length === ids.length && headings.every((heading, index) => heading.id === ids[index]);
}

/** Account value in its natural sign for the statement. */
function accountValue(
  row: TrialBalanceRow,
  kind: CustomReportKind,
  opening = false,
): number {
  if (kind === "PL") {
    const debit = new Decimal(opening ? row.openingDebit : row.debit);
    const credit = new Decimal(opening ? row.openingCredit : row.credit);
    if (row.accountType === "REVENUE" || (opening && row.accountType === "EQUITY")) {
      return toStorage(credit.minus(debit));
    }
    if (row.accountType === "EXPENSE") return toStorage(debit.minus(credit));
    return 0;
  }
  const closingDebit = new Decimal(row.closingDebit);
  const closingCredit = new Decimal(row.closingCredit);
  if (row.accountType === "ASSET") return toStorage(closingDebit.minus(closingCredit));
  if (row.accountType === "LIABILITY" || row.accountType === "EQUITY") {
    return toStorage(closingCredit.minus(closingDebit));
  }
  return 0;
}

/**
 * The account's balance as a debit-positive figure, so its side follows from
 * the sign: assets and expenses sit Dr, revenue and liabilities Cr.
 */
function debitValue(row: TrialBalanceRow, kind: CustomReportKind, opening = false): number {
  const period = kind === "PL" && !opening;
  const debit = new Decimal(period ? row.debit : opening ? row.openingDebit : row.closingDebit);
  const credit = new Decimal(period ? row.credit : opening ? row.openingCredit : row.closingCredit);
  return toStorage(debit.minus(credit));
}

/** Revenue less expenses earned before the selected period starts. */
function openingNetProfit(rows: readonly TrialBalanceRow[]): Decimal {
  let revenue = new Decimal(0);
  let expenses = new Decimal(0);
  for (const row of rows) {
    if (row.accountType === "REVENUE") {
      revenue = revenue.plus(row.openingCredit).minus(row.openingDebit);
    } else if (row.accountType === "EXPENSE") {
      expenses = expenses.plus(row.openingDebit).minus(row.openingCredit);
    }
  }
  return revenue.minus(expenses);
}

/** Revenue less expenses as at the balance-sheet date, from the closing columns. */
function balanceSheetNetProfit(rows: readonly TrialBalanceRow[]): Decimal {
  let revenue = new Decimal(0);
  let expenses = new Decimal(0);
  for (const row of rows) {
    if (row.accountType === "REVENUE") {
      revenue = revenue.plus(row.closingCredit).minus(row.closingDebit);
    } else if (row.accountType === "EXPENSE") {
      expenses = expenses.plus(row.closingDebit).minus(row.closingCredit);
    }
  }
  return revenue.minus(expenses);
}

export class CustomReportService {
  private readonly accounts: AccountRepository;
  private readonly settings: SettingsRepository;
  private readonly accounting: AccountingService;

  constructor(
    private readonly db: SqlDatabase,
    private readonly companyId = 1,
  ) {
    this.accounts = new AccountRepository(db);
    this.settings = new SettingsRepository(db);
    this.accounting = new AccountingService(db, companyId);
  }

  /** The saved template, or the defaults when nothing is saved yet. */
  async getTemplate(kind: CustomReportKind): Promise<CustomHeading[]> {
    const accounts = await this.accountRows();
    const stored = await this.settings.getSetting(
      this.companyId,
      SETTING_KEYS[kind],
      SETTINGS_GROUP,
    );
    const saved = readTemplate(stored, kind, accounts);
    const record = asRecord(stored);
    const version = typeof record?.version === "number" ? record.version : 0;
    // An untouched pre-version-2 P&L default moves to the CoA layout.
    if (saved && kind === "PL" && version < PL_TEMPLATE_VERSION) {
      if (isMappedDefaultTemplate(saved)) return defaultTemplate("PL", accounts);
    }
    if (saved && kind === "PL" && isLegacyDefaultTemplate(saved)) {
      return upgradeLegacyDefault(saved, accounts);
    }
    if (saved && kind === "BS" && isLegacyBsTemplate(saved)) {
      return defaultTemplate("BS", accounts);
    }
    return saved ?? defaultTemplate(kind, accounts);
  }

  /** Validate and store a template; returns the normalized headings. */
  async saveTemplate(kind: CustomReportKind, input: unknown): Promise<CustomHeading[]> {
    const headings = validateTemplate(input, kind, await this.accountRows());
    await this.settings.setSetting(
      this.companyId,
      SETTING_KEYS[kind],
      { version: PL_TEMPLATE_VERSION, headings },
      SETTINGS_GROUP,
    );
    return headings;
  }

  /** Headings with their values and lines, the unassigned line, and the footer checks. */
  async build(
    kind: CustomReportKind,
    options: CustomReportOptions = {},
  ): Promise<CustomReportResult> {
    const asAt = options.asAt ?? options.to ?? null;
    const rows = await this.accounting.getTrialBalance(
      this.companyId,
      kind === "PL" ? { from: options.from, to: options.to } : { to: asAt },
    );
    return this.buildFromRows(kind, rows, {
      asAt,
      from: options.from,
      to: options.to,
    });
  }

  /** Render from trial-balance rows another report call already fetched. */
  async buildFromRows(
    kind: CustomReportKind,
    rows: readonly TrialBalanceRow[],
    options: { asAt?: string | null; from?: string | null; to?: string | null } = {},
  ): Promise<CustomReportResult> {
    const template = await this.getTemplate(kind);
    const accounts = await this.accountRows();
    // The P&L material cost of sales is the order-consumption value, not the
    // periodic book COGS. The rest of Cost of Sales (utilities, manufacturing
    // salaries, repairs) stays on its own headings.
    const orderConsumption =
      kind === "PL"
        ? await new ReportService(this.db, this.companyId).orderConsumption(
            options.from ?? null,
            options.to ?? null,
          )
        : null;
    const report = this.render(kind, template, accounts, rows, orderConsumption);
    // The printed face keeps its own (default) template, independent of the notes.
    const base = this.render(
      kind,
      defaultTemplate(kind, accounts),
      accounts,
      rows,
      orderConsumption,
    );
    if (kind === "PL") return { ...report, face: resolvePlFace(base.headings) };
    return {
      ...report,
      bsFace: resolveBsFace(base, await this.partySplit(base, options.asAt ?? null)),
    };
  }

  /**
   * The face's gross receivables / payables split. Supplier payables and the
   * receivable control come straight from the account headings (so they always
   * agree with the books); customer advances come from the party sub-ledger and
   * are added back onto receivables — the same amount on both sides, so the
   * sheet stays balanced whatever the legacy sub-ledger looks like.
   *
   * An early `from` makes partyBalances() return the closing balance at `to`
   * (without it the period loop ignores `to`), which is what "as at" means.
   */
  private async partySplit(
    base: CustomReportResult,
    asAt: string | null,
  ): Promise<PartySplit> {
    const reports = new ReportService(this.db, this.companyId);
    const balances = await reports.partyBalances("1900-01-01", asAt ?? undefined);
    const advances = customerAdvancesFrom(balances);
    const byId = new Map(base.headings.map((heading) => [heading.id, heading]));
    return {
      customerReceivable: (byId.get("receivables")?.value ?? 0) + advances,
      supplierPayable: byId.get("current-liabilities")?.value ?? 0,
      customerAdvances: advances,
    };
  }

  /** CSV of the same lines the screen and workbook show; `includeDetail` adds the account rows. */
  async customCsv(
    kind: CustomReportKind,
    options: CustomReportOptions = {},
    includeDetail = true,
  ): Promise<string> {
    const report = await this.build(kind, options);
    const title =
      kind === "PL"
        ? `Custom Profit & Loss (${formatDayMonthYear(options.from) || "start"} to ${formatDayMonthYear(options.to) || "today"})`
        : `Custom Balance Sheet (as at ${formatDayMonthYear(options.asAt ?? options.to ?? "") || "today"})`;
    const lines = [title, "Heading,Account Code,Account,Amount,Dr/Cr,Note"];
    const line = (
      heading: string,
      code: string,
      account: string,
      value: number | null,
      side = "",
      note = "",
    ): string =>
      [
        csvEscape(heading),
        csvEscape(code),
        csvEscape(account),
        value == null ? "" : value.toFixed(2),
        side,
        csvEscape(note),
      ].join(",");

    // The summary is the printed face the screen shows. Ticking "include
    // account detail" switches to the full heading tree underneath it.
    if (kind === "PL" && !includeDetail) {
      for (const face of report.face ?? []) {
        lines.push(
          line(
            face.label,
            "",
            "",
            face.noAmount ? null : face.value,
            face.noAmount ? "" : face.side,
            face.note,
          ),
        );
      }
      return lines.join("\n");
    }
    if (kind === "BS" && !includeDetail && report.bsFace) {
      for (const face of bsFaceLines(report.bsFace)) {
        lines.push(
          line(
            face.label,
            "",
            "",
            face.noAmount ? null : face.value,
            face.noAmount ? "" : face.side,
            face.note,
          ),
        );
      }
      return lines.join("\n");
    }

    for (const heading of report.headings) {
      lines.push(line(heading.name, "", "", heading.value, heading.side, heading.note));
      if (!includeDetail) continue;
      for (const row of heading.rows) {
        lines.push(
          line("", row.code, `${"  ".repeat(row.depth + 1)}${row.name}`, row.value, row.side),
        );
      }
    }
    if (report.unassigned.rows.length > 0) {
      lines.push(
        line("Unassigned (not in any heading)", "", "", report.unassigned.value, report.unassigned.side),
      );
      for (const row of report.unassigned.rows) {
        lines.push(line("", row.code, `${"  ".repeat(row.depth + 1)}${row.name}`, row.value, row.side));
      }
    }
    lines.push("");
    for (const footerLine of report.footer) {
      lines.push(line(footerLine.label, "", "", footerLine.value, footerLine.side));
    }
    if (report.balanced !== null) {
      lines.push(line("Balanced", "", "", report.balanced ? 1 : 0));
    }
    return lines.join("\n");
  }

  private async accountRows(): Promise<AccountRow[]> {
    // Inactive accounts are kept: a deactivated parent may still own active
    // sub-accounts with balances, and the rows must not drop out of the tree.
    return this.accounts.listForCompany(this.companyId, false);
  }

  private render(
    kind: CustomReportKind,
    headings: readonly CustomHeading[],
    accounts: readonly AccountRow[],
    rows: readonly TrialBalanceRow[],
    orderConsumption: OrderConsumptionOverride | null = null,
  ): CustomReportResult {
    const allowed = new Set<AccountType>(REPORT_TYPES[kind]);
    if (kind === "PL") allowed.add("EQUITY");
    const accountsById = new Map(accounts.map((account) => [account.id, account]));
    const values = new Map<number, number>();
    const openingValues = new Map<number, number>();
    const debitValues = new Map<number, number>();
    const openingDebitValues = new Map<number, number>();
    for (const row of rows) {
      values.set(row.accountId, accountValue(row, kind));
      debitValues.set(row.accountId, debitValue(row, kind));
      if (kind === "PL") {
        openingValues.set(row.accountId, accountValue(row, kind, true));
        openingDebitValues.set(row.accountId, debitValue(row, kind, true));
      }
    }
    const netProfit = balanceSheetNetProfit(rows);
    const openingProfit = openingNetProfit(rows);

    const childrenByParent = new Map<number, AccountRow[]>();
    for (const account of accounts) {
      if (!allowed.has(account.account_type)) continue;
      const parent = account.parent_account_id;
      if (parent == null || parent === account.id) continue;
      const siblings = childrenByParent.get(parent) ?? [];
      siblings.push(account);
      childrenByParent.set(parent, siblings);
    }
    for (const siblings of childrenByParent.values()) siblings.sort(byAccountCode);

    const valueOf = (accountId: number, opening = false): Decimal => {
      if (accountId === OPENING_PROFIT_ACCOUNT_ID) return openingProfit;
      if (accountId === NET_PROFIT_ACCOUNT_ID) return new Decimal(netProfit);
      const source = opening ? openingValues : values;
      return new Decimal(source.get(accountId) ?? 0);
    };
    /** The same line as a debit-positive figure, so `sideOf` names its side. */
    const debitOf = (accountId: number, opening = false): Decimal => {
      if (accountId === OPENING_PROFIT_ACCOUNT_ID) return openingProfit.negated();
      if (accountId === NET_PROFIT_ACCOUNT_ID) return netProfit.negated();
      const source = opening ? openingDebitValues : debitValues;
      return new Decimal(source.get(accountId) ?? 0);
    };

    const codeOf = (accountId: number): string =>
      accountId <= 0 ? "" : (accountsById.get(accountId)?.account_code ?? "");
    const nameOf = (accountId: number): string => {
      if (accountId === OPENING_PROFIT_ACCOUNT_ID) return OPENING_PROFIT_LABEL;
      if (accountId === NET_PROFIT_ACCOUNT_ID) return NET_PROFIT_LABEL;
      return accountsById.get(accountId)?.account_name ?? "";
    };

    const childrenOf = (accountId: number): AccountRow[] =>
      accountId <= 0 ? [] : (childrenByParent.get(accountId) ?? []);

    const assigned = new Set<number>();
    const accountResults = new Map<string, CustomReportHeadingResult>();
    /** Each heading's total as a debit-positive figure, for its side. */
    const headingDebits = new Map<string, Decimal>();

    for (const heading of headings) {
      if (heading.kind !== "accounts") continue;
      const opening = heading.basis === "opening";
      const selected = new Set(heading.accountIds);
      const excluded = new Set(heading.excludedAccountIds ?? []);

      // A picked node covered by another picked node in the same heading is
      // printed once, under its parent, and never counted twice.
      const hasSelectedAncestor = (accountId: number): boolean => {
        const seen = new Set<number>([accountId]);
        let parent = accountsById.get(accountId)?.parent_account_id ?? null;
        while (parent != null && !seen.has(parent)) {
          if (selected.has(parent)) return true;
          seen.add(parent);
          parent = accountsById.get(parent)?.parent_account_id ?? null;
        }
        return false;
      };
      const hasExcludedAncestor = (accountId: number): boolean => {
        const seen = new Set<number>();
        let cursor: number | null = accountId;
        while (cursor != null && !seen.has(cursor)) {
          if (excluded.has(cursor)) return true;
          seen.add(cursor);
          cursor = accountsById.get(cursor)?.parent_account_id ?? null;
        }
        return false;
      };
      const roots = [...selected]
        .filter((accountId) => !hasSelectedAncestor(accountId) && !hasExcludedAncestor(accountId))
        .sort((a, b) => compareAccountCode(codeOf(a), codeOf(b)));

      const covered = new Set<number>();
      const addSubtree = (accountId: number): void => {
        if (excluded.has(accountId) || covered.has(accountId)) return;
        covered.add(accountId);
        for (const child of childrenOf(accountId)) addSubtree(child.id);
      };
      for (const root of roots) addSubtree(root);
      if (!opening) {
        for (const accountId of covered) assigned.add(accountId);
      }

      let value = new Decimal(0);
      let debit = new Decimal(0);
      for (const accountId of covered) {
        value = value.plus(valueOf(accountId, opening));
        debit = debit.plus(debitOf(accountId, opening));
      }

      const buildRows = (accountId: number, depth: number): CustomReportRow[] => {
        if (excluded.has(accountId)) return [];
        const childRows = childrenOf(accountId).flatMap((child) => buildRows(child.id, depth + 1));
        const own = valueOf(accountId, opening);
        const isSelected = selected.has(accountId);
        // Zero lines the user did not pick are noise; a picked node stays.
        if (!isSelected && own.isZero() && childRows.length === 0) return [];
        return [
          {
            accountId,
            code: codeOf(accountId),
            name: nameOf(accountId),
            depth,
            value: toStorage(own),
            side: sideOf(debitOf(accountId, opening)),
            selected: isSelected,
            isHeader: childRows.length > 0,
          },
          ...childRows,
        ];
      };
      const lines = roots.flatMap((root) => buildRows(root, 0));

      accountResults.set(heading.id, {
        ...heading,
        value: toStorage(value),
        side: sideOf(debit),
        rows: lines,
      });
      headingDebits.set(heading.id, debit);
    }

    // Put the order-consumption value in place of the book COGS / raw / packing
    // headings. The remaining Cost of Sales headings (utilities, salaries,
    // repairs …) keep their ledger values, so the subtotal still adds up.
    let expenseAdjustment = 0;
    if (orderConsumption && kind === "PL") {
      const present = MATERIAL_HEADING_IDS.filter((id) => accountResults.has(id));
      if (present.length > 0) {
        let bookMaterial = new Decimal(0);
        for (const id of present) {
          bookMaterial = bookMaterial.plus(accountResults.get(id)?.value ?? 0);
        }
        let remaining = new Decimal(orderConsumption.total);
        const setMaterial = (
          id: string,
          value: Decimal,
          label: string,
        ): void => {
          const result = accountResults.get(id);
          if (!result) return;
          // Name the line as the chart names the account, not as a bucket.
          const accountName = accountsById.get(result.accountIds[0] ?? -1)?.account_name;
          const lineName = accountName ?? label;
          const amount = toStorage(value);
          const rows: CustomReportRow[] =
            amount === 0
              ? []
              : [
                  {
                    accountId: 0,
                    code: "",
                    name: lineName,
                    depth: 0,
                    value: amount,
                    side: sideOf(value),
                    selected: false,
                    isHeader: false,
                  },
                ];
          accountResults.set(id, {
            ...result,
            value: amount,
            side: sideOf(value),
            rows,
          });
          headingDebits.set(id, value);
        };

        const rawHeading = accountResults.has("raw-materials")
          ? "raw-materials"
          : null;
        const packingHeading = accountResults.has("packing-material")
          ? "packing-material"
          : null;
        if (rawHeading) {
          const raw = new Decimal(orderConsumption.rawMaterials);
          setMaterial(rawHeading, raw, "Raw materials consumed (orders)");
          remaining = remaining.minus(raw);
        }
        if (packingHeading) {
          const packing = new Decimal(orderConsumption.packingMaterials);
          setMaterial(packingHeading, packing, "Packing materials consumed (orders)");
          remaining = remaining.minus(packing);
        }
        // A template without the split headings carries the whole value on COGS,
        // and any part not split stays there (or on the first material heading).
        if (accountResults.has("cost-of-goods-sold")) {
          setMaterial("cost-of-goods-sold", remaining, "Materials consumed (orders)");
        } else if (!remaining.isZero()) {
          const fallback = present[0]!;
          const current = new Decimal(accountResults.get(fallback)?.value ?? 0);
          setMaterial(fallback, current.plus(remaining), "Materials consumed (orders)");
        }
        expenseAdjustment = toStorage(
          new Decimal(orderConsumption.total).minus(bookMaterial),
        );
      }
    }

    // Account headings are all known now, so subtotals can read them (and any
    // earlier subtotal) in one pass while still allowing forward account refs.
    const subtotalValues = new Map<string, number>();
    for (const heading of headings) {
      if (heading.kind !== "subtotal") continue;
      let value = new Decimal(0);
      let debit = new Decimal(0);
      for (const part of heading.parts) {
        const referenced =
          accountResults.get(part.headingId)?.value ?? subtotalValues.get(part.headingId);
        const referencedDebit = headingDebits.get(part.headingId);
        if (referenced == null) continue;
        value = part.sign === 1 ? value.plus(referenced) : value.minus(referenced);
        if (referencedDebit) {
          debit = part.sign === 1 ? debit.plus(referencedDebit) : debit.minus(referencedDebit);
        }
      }
      subtotalValues.set(heading.id, toStorage(value));
      headingDebits.set(heading.id, debit);
    }

    const results = headings.map((heading): CustomReportHeadingResult => {
      if (heading.kind === "accounts") {
        return accountResults.get(heading.id) ?? { ...heading, value: 0, side: "", rows: [] };
      }
      return {
        ...heading,
        value: subtotalValues.get(heading.id) ?? 0,
        side: sideOf(headingDebits.get(heading.id) ?? 0),
        rows: [],
      };
    });

    // Debit-positive total of the unassigned lines, so the block itself can
    // state which side it sits on.
    let unassignedDebit = new Decimal(0);
    const unassignedRows: CustomReportRow[] = [...values.entries()]
      .filter(([accountId, value]) => value !== 0 && !assigned.has(accountId))
      .map(([accountId, value]) => {
        const debit = new Decimal(debitValues.get(accountId) ?? 0);
        unassignedDebit = unassignedDebit.plus(debit);
        return {
          accountId,
          code: accountsById.get(accountId)?.account_code ?? "",
          name: accountsById.get(accountId)?.account_name ?? "",
          depth: 0,
          value,
          side: sideOf(debit),
          selected: false,
          isHeader: false,
        };
      })
      .sort((a, b) => compareAccountCode(a.code, b.code));
    if (kind === "BS" && !assigned.has(NET_PROFIT_ACCOUNT_ID) && !netProfit.isZero()) {
      // Net profit is credit-positive, so as a debit-positive figure it is negated.
      unassignedDebit = unassignedDebit.plus(netProfit.negated());
      unassignedRows.push({
        accountId: NET_PROFIT_ACCOUNT_ID,
        code: "",
        name: NET_PROFIT_LABEL,
        depth: 0,
        value: toStorage(netProfit),
        side: sideOf(netProfit.negated()),
        selected: false,
        isHeader: false,
      });
    }
    const unassignedValue = unassignedRows.reduce(
      (total, row) => total.plus(row.value),
      new Decimal(0),
    );

    return {
      kind,
      headings: results,
      unassigned: {
        value: toStorage(unassignedValue),
        side: sideOf(unassignedDebit),
        rows: unassignedRows,
      },
      ...this.footer(kind, rows, netProfit, expenseAdjustment),
    };
  }

  /** Standard-report totals, so the custom view can be checked against them. */
  private footer(
    kind: CustomReportKind,
    rows: readonly TrialBalanceRow[],
    netProfit: Decimal,
    expenseAdjustment = 0,
  ): { footer: Array<{ label: string; value: number; side: "Dr" | "Cr" | "" }>; balanced: boolean | null } {
    if (kind === "PL") {
      let revenue = new Decimal(0);
      let expenses = new Decimal(0);
      for (const row of rows) {
        if (row.accountType === "REVENUE") {
          revenue = revenue.plus(row.credit).minus(row.debit);
        } else if (row.accountType === "EXPENSE") {
          expenses = expenses.plus(row.debit).minus(row.credit);
        }
      }
      // The report values the material part at order consumption, so its own
      // totals move by the same difference rather than showing the book figure.
      expenses = expenses.plus(expenseAdjustment);
      netProfit = revenue.minus(expenses);
      return {
        footer: [
          { label: "Revenue", value: toStorage(revenue), side: sideOf(revenue.negated()) },
          { label: "Expenses", value: toStorage(expenses), side: sideOf(expenses) },
          {
            label: "Net profit",
            value: toStorage(revenue.minus(expenses)),
            side: sideOf(revenue.minus(expenses).negated()),
          },
        ],
        balanced: null,
      };
    }

    let assets = new Decimal(0);
    let liabilities = new Decimal(0);
    let equity = new Decimal(0);
    for (const row of rows) {
      const debit = new Decimal(row.closingDebit);
      const credit = new Decimal(row.closingCredit);
      if (row.accountType === "ASSET") assets = assets.plus(debit).minus(credit);
      else if (row.accountType === "LIABILITY") liabilities = liabilities.plus(credit).minus(debit);
      else if (row.accountType === "EQUITY") equity = equity.plus(credit).minus(debit);
    }
    const equityWithProfit = equity.plus(netProfit);
    return {
      footer: [
        { label: "Assets", value: toStorage(assets), side: sideOf(assets) },
        { label: "Liabilities", value: toStorage(liabilities), side: sideOf(liabilities.negated()) },
        {
          label: "Equity (incl. net profit)",
          value: toStorage(equityWithProfit),
          side: sideOf(equityWithProfit.negated()),
        },
        { label: "Net profit", value: toStorage(netProfit), side: sideOf(netProfit.negated()) },
      ],
      balanced: assets
        .minus(liabilities)
        .minus(equityWithProfit)
        .abs()
        .lessThan(new Decimal("0.01")),
    };
  }
}
