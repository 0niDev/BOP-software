/**
 * Note 21 "Cost of Revenue": the chart accounts the printed P&L groups under it.
 *
 * The custom P&L template builds its cost headings from this list, and the trial
 * balance groups the same accounts into one line, so the two reports can never
 * disagree about what note 21 contains.
 */
import type { AccountRow } from "../repositories/accountRepository.js";

export interface CostOfRevenueSpec {
  id: string;
  name: string;
  note: string;
  /** Chart account codes picked for the heading; a code covers its subtree. */
  codes: readonly string[];
  excludedCodes?: readonly string[];
}

export const COST_OF_REVENUE_SPECS: readonly CostOfRevenueSpec[] = [
  { id: "discount", name: "Discount", note: "21", codes: ["512"] },
  { id: "cost-of-goods-sold", name: "Cost of Goods Sold", note: "21", codes: ["511"] },
  { id: "waste", name: "Waste", note: "21", codes: ["514"] },
  {
    id: "utility-expense",
    name: "Utility Expense",
    note: "21",
    codes: ["520901", "520902", "520903", "520904", "540"],
  },
  { id: "advertisement", name: "Advertisement", note: "21", codes: ["520905"] },
  { id: "other-cost", name: "Other Expenses", note: "21", codes: ["54"] },
  { id: "raw-materials", name: "Raw Materials", note: "21", codes: ["56"] },
  {
    id: "packing-material",
    name: "Packing Material",
    note: "21",
    codes: ["58"],
    excludedCodes: ["33006"],
  },
  { id: "misc-cost", name: "Miscellaneous Expenses", note: "21", codes: ["33006"] },
  {
    id: "repair-vehicle",
    name: "Repair Vehicle",
    note: "21",
    codes: ["59"],
    excludedCodes: [
      "540",
      "5203",
      "34100",
      "34350",
      "52063",
      "64008",
      "ACCOUNT-00014",
      "34550003",
      "34550004",
    ],
  },
  { id: "depreciation", name: "Depreciation", note: "21", codes: ["5203"] },
  { id: "salaries-wages-mfg", name: "Salaries & Wages", note: "21", codes: ["34100"] },
  { id: "repair-maintenance", name: "Repair & Maintenance", note: "21", codes: ["34350"] },
  { id: "insurance", name: "Insurance", note: "21", codes: ["52063"] },
];

/** Headings whose book value the order-consumption figure replaces. */
export const MATERIAL_HEADING_IDS: readonly string[] = [
  "cost-of-goods-sold",
  "raw-materials",
  "packing-material",
];

/**
 * The accounts each note-21 heading covers: the picked code and every
 * descendant, minus the excluded subtrees — the same rule the report renderer
 * applies (a picked node under another picked node prints once, under its
 * parent).
 */
export function costOfRevenueAccountIds(
  accounts: readonly AccountRow[],
): Map<string, Set<number>> {
  const byCode = new Map(accounts.map((account) => [account.account_code, account.id]));
  const parentOf = new Map(accounts.map((account) => [account.id, account.parent_account_id]));
  const childrenByParent = new Map<number, AccountRow[]>();
  for (const account of accounts) {
    const parent = account.parent_account_id;
    if (parent == null || parent === account.id) continue;
    const siblings = childrenByParent.get(parent) ?? [];
    siblings.push(account);
    childrenByParent.set(parent, siblings);
  }

  const hasAncestorIn = (accountId: number, set: ReadonlySet<number>): boolean => {
    const seen = new Set<number>();
    let cursor = parentOf.get(accountId) ?? null;
    while (cursor != null && !seen.has(cursor)) {
      if (set.has(cursor)) return true;
      seen.add(cursor);
      cursor = parentOf.get(cursor) ?? null;
    }
    return false;
  };
  const idsOf = (codes: readonly string[]): Set<number> => {
    const ids = new Set<number>();
    for (const code of codes) {
      const id = byCode.get(code);
      if (id != null) ids.add(id);
    }
    return ids;
  };

  const byHeading = new Map<string, Set<number>>();
  for (const spec of COST_OF_REVENUE_SPECS) {
    const selected = idsOf(spec.codes);
    const excluded = idsOf(spec.excludedCodes ?? []);
    const covered = new Set<number>();
    const addSubtree = (accountId: number): void => {
      if (excluded.has(accountId) || covered.has(accountId)) return;
      covered.add(accountId);
      for (const child of childrenByParent.get(accountId) ?? []) addSubtree(child.id);
    };
    for (const id of selected) {
      if (hasAncestorIn(id, selected) || hasAncestorIn(id, excluded)) continue;
      addSubtree(id);
    }
    byHeading.set(spec.id, covered);
  }
  return byHeading;
}
