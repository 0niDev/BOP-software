import type { Row, SqlDatabase } from "../db/types.js";
import { formatDayMonthYear } from "../domain/dateValidation.js";
import {
  SystemAccountCodes,
  isDebitNormal,
  type AccountType,
  type ItemType,
  type PartyType,
} from "../domain/enums.js";
import { Decimal, round2, sideOf, toStorage } from "../domain/money.js";
import { NotFoundError } from "../domain/errors.js";
import { AccountRepository, type AccountRow } from "../repositories/accountRepository.js";
import { ItemTagRepository } from "../repositories/itemTagRepository.js";
import { PartyRepository, type PartyRow } from "../repositories/partyRepository.js";
import { SystemAccountResolver } from "../repositories/systemAccounts.js";
import {
  AccountingService,
  type DateRangeOptions,
  type TrialBalanceRow,
} from "./accountingService.js";
import { assignDisplayCodes } from "./displayCodes.js";
import { compareAccountCode, layoutTrialBalance } from "./trialBalanceLayout.js";
import {
  MATERIAL_HEADING_IDS,
  costOfRevenueAccountIds,
} from "./costOfRevenue.js";
import type { PlFaceLine } from "./plFace.js";
import { bsFaceLines, type BsFace } from "./bsFace.js";

/** Informational material figures shown beside the trial balance; never in its totals. */
export interface MaterialSummary {
  /**
   * Purchase-invoice line totals, split by item type. Stock corrections and
   * journal-voucher movements are not purchases and are left out.
   */
  rawPurchase: number;
  packingPurchase: number;
  /** What the production/packing consumption entries used, at their own cost. */
  rawConsumed: number;
  packingConsumed: number;
}

export interface TrialBalanceResult {
  rows: TrialBalanceRow[];
  totalDebit: number;
  totalCredit: number;
  balanced: boolean;
  materials: MaterialSummary;
}

/**
 * First day of the books this system reports on. Anything dated 31 Oct 2026 or
 * earlier is opening stock, never consumption — a consumption report cannot be
 * asked to show it, whatever period is requested.
 */
export const CONSUMPTION_CUTOVER_DATE = "2026-11-01";

/** Inventory account code → the item type whose stock it holds. */
const INVENTORY_ITEM_TYPE_BY_CODE: Record<string, ItemType> = {
  [SystemAccountCodes.INVENTORY_RAW_MATERIALS]: "RAW_MATERIAL",
  [SystemAccountCodes.INVENTORY_PACKING_MATERIALS]: "PACKING_MATERIAL",
  [SystemAccountCodes.INVENTORY_FINISHED_GOODS]: "FINISHED_GOOD",
};

export interface ProfitAndLossResult {
  revenue: number;
  expenses: number;
  netProfit: number;
}

export interface BalanceSheetResult {
  assets: number;
  liabilities: number;
  equity: number;
  netProfit: number;
  balanced: boolean;
}

/**
 * One inventory account in the periodic-consumption report: what was on hand at
 * the start, what came in, what the count says is left, and the difference.
 */
export interface MaterialsConsumptionRow {
  itemType: ItemType | "TOTAL";
  /** Inventory balance before `from` (what the books carried in). */
  opening: number;
  /** Purchase-invoice debits dated on/after `from`. */
  purchases: number;
  /** Other debits (stock returned from reversed production orders, adjustments). */
  otherIn: number;
  /** Physical stock value right now — the closing figure. Null when the report ends in the past. */
  counted: number | null;
  /** opening + purchases + otherIn − closing. */
  consumed: number;
  /**
   * The stock-in effect of manufacturing entries posted after the period end
   * for orders dated inside it. Reopening and repacking an old order changes
   * this, so the formula reflects the edit without moving the whole history.
   */
  manufacturingEdits: number;
  /** What the inventory account says is left, for comparison with `counted`. */
  bookClosing: number;
  /** bookClosing − counted: how far the ledger has drifted from the shelf. Null when the report ends in the past. */
  difference: number | null;
  /** Quantity the production and packing orders dated in the period took out of the store. */
  orderQty: number;
  /** The same quantity valued at the unit cost each consumption row was posted at (FIFO layers). */
  orderValue: number;
  /** How many consumption rows that value comes from, and how many orders they belong to. */
  orderLines: number;
  orderCount: number;
  /** Quantity taken out at no cost at all, so `orderValue` understates it. */
  orderUnpricedQty: number;
}

export interface MaterialsConsumptionResult {
  from: string | null;
  /** Report end. Null means the report runs to today and closes on the count. */
  to: string | null;
  rows: MaterialsConsumptionRow[];
  total: MaterialsConsumptionRow;
}

/** What the manufacturing orders dated in a period consumed, at their own posted cost. */
export interface OrderConsumptionValue {
  from: string;
  to: string | null;
  rawMaterials: number;
  packingMaterials: number;
  /** Raw + packing, the value of the complete order-consumption method. */
  total: number;
  rawQuantity: number;
  packingQuantity: number;
  orderCount: number;
  /** Quantity consumed from batches carrying no cost, so `total` understates it. */
  unpricedQuantity: number;
}

/**
 * One tag's share of the material consumed in a period, valued at the unit
 * cost each consumption row was posted at (the same figure the order
 * consumption tab shows).
 */
export interface TagConsumptionRow {
  /** The tag name; null for the bucket holding every untagged item. */
  tag: string | null;
  /** Items that consumed material in the period under this tag. */
  items: number;
  /** Raw material consumed, at each line's posted unit cost. */
  rawMaterials: number;
  /** Packing material consumed, on the same basis. */
  packingMaterials: number;
  /** Raw + packing. */
  total: number;
  rawQuantity: number;
  packingQuantity: number;
}

/** One consumed item, with the quantity and value the period drew from it. */
export interface TagConsumptionItem {
  itemId: number;
  itemName: string;
  quantity: number;
  value: number;
}

export interface TagConsumptionResult {
  from: string | null;
  to: string | null;
  /**
   * Every tag of the company, biggest consumption first. An item carrying
   * several tags is counted under each of them, so these rows can add up to
   * more than `total`.
   */
  rows: TagConsumptionRow[];
  /**
   * Raw material is reported item by item — there is no untagged bucket for
   * it — so every raw material consumed in the period is listed here with its
   * own quantity and value, tagged or not.
   */
  rawMaterials: TagConsumptionItem[];
  /** Packing materials no tag points at: each item's own quantity and value. */
  untaggedPackingMaterials: TagConsumptionItem[];
  /** The period's whole consumption, so no item is counted twice. */
  total: TagConsumptionRow;
}

/** One party's ledger with its closing balance, for the all-parties report. */
export interface PartyLedgerWithBalance {
  partyId: number;
  code: string;
  name: string;
  partyType: string;
  entries: LedgerEntry[];
  /** Closing balance: the last entry's running balance, else zero. */
  closingBalance: number;
}

export interface AllPartyLedgersResult {
  parties: PartyLedgerWithBalance[];
  /** Sum of every party's closing balance. */
  grandTotal: number;
}

/** One product a party bought, summed across all its sale invoices. */
export interface PartyProductRow {
  itemId: number;
  itemName: string;
  /** Total spent on this product (net of discounts and tax, as invoiced). */
  value: number;
}

/** One party's product purchases inside the party-product-sales report. */
export interface PartyProductSalesParty {
  partyId: number;
  code: string;
  name: string;
  products: PartyProductRow[];
  /** Sum of every product's value for this party. */
  total: number;
}

export interface PartyProductSalesResult {
  parties: PartyProductSalesParty[];
  grandTotal: number;
}

export interface LedgerEntry {
  date: string;
  voucherNumber: string;
  voucherType: string;
  description: string | null;
  notes: string | null;
  debit: number;
  credit: number;
  balance: number;
  /** Invoice already settled at creation (cash/bank/cheque): shown, not owed. */
  settled?: boolean;
  /** Dated before the party's opening date: shown, but the balance ignores it. */
  beforeOpening?: boolean;
}

export type RecoveryMethod = "CASH" | "BANK" | "CHEQUE";

/** One customer receipt inside the customer-recovery report. */
export interface CustomerRecoveryReceipt {
  receiptId: number;
  voucherNumber: string;
  receiptDate: string;
  paymentMethod: RecoveryMethod;
  amount: number;
  notes: string | null;
}

/** One customer's collections for the period, with its subtotal. */
export interface CustomerRecoveryParty {
  partyId: number;
  code: string;
  name: string;
  receipts: CustomerRecoveryReceipt[];
  total: number;
}

/** Cash recovered from customers in a period: the money received against credit sales. */
export interface CustomerRecoveryResult {
  from: string | null;
  to: string | null;
  parties: CustomerRecoveryParty[];
  total: number;
  byMethod: Record<RecoveryMethod, number>;
  receiptCount: number;
}

/** Month names of the expense report's monthly columns, January first. */
export const EXPENSE_REPORT_MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/** Where an expense-report row comes from. */
export type ExpenseReportRowKind = "ACCOUNT" | "COGS";

/** One line of the expense report: a ledger account or a COGS component. */
export interface ExpenseReportRow {
  /** Unique row id: the account, the COGS source, or the payment voucher. */
  key: string;
  /** Chart account behind the row; 0 for the COGS and payment rows. */
  accountId: number;
  /** What the row is. */
  kind: ExpenseReportRowKind;
  /** Hierarchical display code the trial balance prints, e.g. 528 / 5231 / 52a12. */
  code: string;
  /** Stored chart-of-accounts code, kept for reference and exports. */
  accountCode: string;
  name: string;
  /** CoA depth: 1 for a root, 2 under it, and so on. */
  level: number;
  /** Net period movement (debit − credit), the amount the level spent. */
  amount: number;
  /**
   * The period movement broken into the report year's calendar months,
   * January first. Months outside the requested dates stay zero, so the
   * columns always add up to `amount` for a period inside one year.
   */
  monthly: number[];
  debit: number;
  credit: number;
  /** Parent chart account, so the client can indent the tree. */
  parentAccountId: number | null;
  /** A heading whose amount is the subtotal of the accounts beneath it. */
  isHeading: boolean;
}

/** One party paid during the period, and the vouchers that paid them. */
export interface ExpensePartyPayment {
  /** The party; `null` when no line or source could name one. */
  partyId: number | null;
  name: string;
  partyType: PartyType | null;
  amount: number;
  /** Voucher numbers that made up the amount, in date order. */
  vouchers: string[];
}

/** One source of money leaving the cash and bank accounts. */
export interface ExpenseReconciliationLine {
  source: string;
  label: string;
  amount: number;
}

/** Cash and bank movement in the period, split by what caused it. */
export interface ExpenseReconciliation {
  /** Every credit to a cash or bank account. */
  outTotal: number;
  /** Every debit to a cash or bank account (receipts, refunds, transfers in). */
  inTotal: number;
  cashOut: number;
  bankOut: number;
  lines: ExpenseReconciliationLine[];
}

/** Money spent in a period, taken from the expense accounts' trial-balance movement. */
export interface ExpenseReportResult {
  from: string | null;
  to: string | null;
  /** Calendar year the monthly columns belong to. */
  year: number;
  /** Column headings: January … December. */
  months: readonly string[];
  rows: ExpenseReportRow[];
  /** Sum of the leaf expense lines (debit − credit); headings are not added twice. */
  total: number;
  /** Each month's total across the leaf lines, January first. */
  monthTotals: number[];
  /** Leaf lines that spent money in the period. */
  count: number;
  /** Every party paid in the period, suppliers and customers alike. */
  partyPayments: ExpensePartyPayment[];
  /** Sum of `partyPayments`. Kept out of `total` so nothing is counted twice. */
  partyPaymentsTotal: number;
  /** Cash and bank movement, split by source, for tying to the cash book. */
  reconciliation: ExpenseReconciliation;
}

/**
 * One account head's manual journal-voucher movement in a period. Rows are the
 * accounts the voucher lines actually hit — a heading's own postings are never
 * mixed into its children.
 */
export interface JournalVoucherHeadRow {
  accountId: number;
  accountCode: string;
  /** Hierarchical display code (1 / 11 / 111), as the trial balance prints it. */
  displayCode: string;
  name: string;
  accountType: AccountType;
  /** Chart-of-accounts level: 1 for a root. */
  level: number;
  parentAccountId: number | null;
  /** Amount sent to this head (debits). */
  debit: number;
  /** Amount received from this head (credits). */
  credit: number;
  /** Movement through the head, debit + credit. */
  total: number;
  /** Manual vouchers with at least one line on this account. */
  voucherCount: number;
}

/** Manual journal vouchers (JV-) of a period, summed per account head. */
export interface JournalVoucherReportResult {
  from: string | null;
  to: string | null;
  rows: JournalVoucherHeadRow[];
  totalDebit: number;
  totalCredit: number;
  /** Movement through every head, debit + credit. */
  total: number;
  /** Manual vouchers dated inside the period. */
  voucherCount: number;
}

/** One posted line of a chart account's sub-ledger, with the account it hit. */
export interface AccountLedgerRow extends LedgerEntry {
  /** Sub-account the line was posted to: the picked account or one below it. */
  accountCode: string;
  accountName: string;
}

/** The working behind one level-3/4 chart account, date by date. */
export interface AccountLedgerResult {
  accountId: number;
  accountCode: string;
  accountName: string;
  accountType: AccountType;
  /** CoA level of the picked account: 3 for a group, 4 for a leaf. */
  level: number;
  /** Accounts covered: the picked one plus every sub-account. */
  accountCount: number;
  /** Detail lines in the period, the "Opening balance" row first. */
  entries: AccountLedgerRow[];
  /** Period movement, excluding the opening row. */
  totalDebit: number;
  totalCredit: number;
  /** Balance carried in (the opening row), debit-positive. */
  openingBalance: number;
  /** Closing balance, debit-positive. */
  closingBalance: number;
}

/** Which report a party's closing balance belongs on. */
export type PartyBalanceSide = "PAYABLE" | "RECEIVABLE" | "ZERO";

/** One party's sub-ledger balance, for the Chart of Accounts. */
export interface PartyBalanceRow {
  partyId: number;
  /**
   * Control account the sub-ledger sits under, chosen by balance direction
   * (asset when the party owes us, liability when we owe them), or 0 for a
   * settled party — the page lists those under "Balanced Parties".
   */
  accountId: number;
  code: string;
  name: string;
  partyType: string;
  isActive: number;
  /** Opening balance for the requested period, debit-positive. */
  opening: number;
  /** Debits / credits posted inside the requested period. */
  debit: number;
  credit: number;
  /** Closing balance, debit-positive (what the party owes us). */
  balance: number;
  /** Direction of the closing balance: the payables / receivables split. */
  side: PartyBalanceSide;
  /** A customer in credit (prepaid) or a supplier in debit (we prepaid). */
  advance: boolean;
}

export function csvEscape(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export class ReportService {
  private readonly accounting: AccountingService;
  private readonly parties: PartyRepository;

  constructor(
    private readonly db: SqlDatabase,
    private readonly companyId = 1,
  ) {
    this.accounting = new AccountingService(db, companyId);
    this.parties = new PartyRepository(db);
  }

  /**
   * Totals come from the **closing** columns so a scoped report still balances
   * (opening + period movement), while `rows[].debit/credit` remain the
   * movement inside the requested period.
   */
  async trialBalance(opts: DateRangeOptions = {}): Promise<TrialBalanceResult> {
    const rows = await this.accounting.getTrialBalance(this.companyId, opts);
    return this.trialBalanceFrom(rows, opts.from ?? null, opts.to || null);
  }

  /** Trial balance from rows another report call already fetched. */
  async trialBalanceFrom(
    rows: TrialBalanceRow[],
    from: string | null = null,
    to: string | null = null,
  ): Promise<TrialBalanceResult> {
    await this.attachInventoryTags(rows, from, to);
    const materials = await this.materialSummary(from, to);
    for (const row of rows) {
      const itemType = INVENTORY_ITEM_TYPE_BY_CODE[row.accountCode];
      if (itemType === "RAW_MATERIAL") row.purchasedValue = materials.rawPurchase;
      if (itemType === "PACKING_MATERIAL") row.purchasedValue = materials.packingPurchase;
    }
    const cost = await this.costOfRevenue(rows, from, to);
    // Note 21 prints as one line; its accounts leave the list and one grouped
    // row takes their place. The inventory offset keeps the sheet balanced: the
    // P&L values materials consumed by order, the books carry the periodic COGS.
    const out: TrialBalanceRow[] = [];
    let openingNet = new Decimal(0);
    for (const row of rows) {
      if (cost.accounts.has(row.accountId)) {
        openingNet = openingNet.plus(
          new Decimal(row.openingDebit).minus(new Decimal(row.openingCredit)),
        );
        continue;
      }
      out.push(row);
    }
    if (cost.accounts.size > 0) {
      const total = new Decimal(cost.total);
      const closingNet = openingNet.plus(total);
      out.push({
        accountId: 0,
        accountCode: "",
        displayCode: "",
        accountName: "Cost of Revenue (note 21)",
        accountType: "EXPENSE",
        parentAccountId: null,
        openingDebit: toStorage(Decimal.max(openingNet, 0)),
        openingCredit: toStorage(Decimal.max(openingNet.negated(), 0)),
        debit: toStorage(Decimal.max(total, 0)),
        credit: toStorage(Decimal.max(total.negated(), 0)),
        closingDebit: toStorage(Decimal.max(closingNet, 0)),
        closingCredit: toStorage(Decimal.max(closingNet.negated(), 0)),
      });
      await this.restateFinishedGoods(out, new Decimal(cost.book).minus(total));
    }
    // Finished goods is disclosed inside the inventory note, not as its own
    // ledger line, so the account is left off the printed trial balance. Its
    // figures stay in the totals: dropping a posting account from the list must
    // not untie the sheet.
    const printed = out.filter(
      (row) => row.accountCode !== SystemAccountCodes.INVENTORY_FINISHED_GOODS,
    );
    const totalDebit = out.reduce((acc, r) => acc.plus(r.closingDebit), new Decimal(0));
    const totalCredit = out.reduce((acc, r) => acc.plus(r.closingCredit), new Decimal(0));
    return {
      rows: printed,
      totalDebit: toStorage(totalDebit),
      totalCredit: toStorage(totalCredit),
      balanced: totalDebit.minus(totalCredit).abs().lessThan(new Decimal("0.01")),
      materials,
    };
  }

  /**
   * Note 21 "Cost of Revenue": its ledger value and the figure it should print.
   * The material headings take the order-consumption value instead of the
   * periodic book COGS, exactly as the printed P&L face does; the rest of the
   * group keeps its ledger value.
   */
  private async costOfRevenue(
    rows: readonly TrialBalanceRow[],
    from: string | null,
    to: string | null,
  ): Promise<{
    total: number;
    book: number;
    accounts: Set<number>;
    materialAccounts: Set<number>;
    consumption: OrderConsumptionValue;
  }> {
    const accounts = await new AccountRepository(this.db).listForCompany(this.companyId, false);
    const byHeading = costOfRevenueAccountIds(accounts);
    const valueById = new Map<number, Decimal>();
    for (const row of rows) {
      valueById.set(row.accountId, new Decimal(row.debit).minus(new Decimal(row.credit)));
    }

    let book = new Decimal(0);
    let bookMaterial = new Decimal(0);
    const covered = new Set<number>();
    const material = new Set<number>();
    for (const [headingId, ids] of byHeading) {
      const isMaterial = MATERIAL_HEADING_IDS.includes(headingId);
      for (const accountId of ids) {
        covered.add(accountId);
        const value = valueById.get(accountId) ?? new Decimal(0);
        book = book.plus(value);
        if (isMaterial) {
          material.add(accountId);
          bookMaterial = bookMaterial.plus(value);
        }
      }
    }
    const consumption = await this.orderConsumption(from, to);
    return {
      total: toStorage(book.minus(bookMaterial).plus(consumption.total)),
      book: toStorage(book),
      accounts: covered,
      materialAccounts: material,
      consumption,
    };
  }

  /** Put note 21's variance against the contractual COGS on finished goods. */
  private async restateFinishedGoods(rows: TrialBalanceRow[], offset: Decimal): Promise<void> {
    if (offset.isZero()) return;
    const code = SystemAccountCodes.INVENTORY_FINISHED_GOODS;
    let index = rows.findIndex((row) => row.accountCode === code);
    if (index < 0) {
      const account = await new AccountRepository(this.db).findByCode(code, this.companyId);
      if (!account) return;
      rows.push({
        accountId: account.id,
        accountCode: account.account_code,
        displayCode: account.account_code,
        accountName: account.account_name,
        accountType: account.account_type,
        parentAccountId: account.parent_account_id,
        openingDebit: 0,
        openingCredit: 0,
        debit: 0,
        credit: 0,
        closingDebit: 0,
        closingCredit: 0,
      });
      index = rows.length - 1;
    }
    const row = { ...rows[index]! };
    if (offset.greaterThan(0)) {
      row.debit = toStorage(new Decimal(row.debit).plus(offset));
      row.closingDebit = toStorage(new Decimal(row.closingDebit).plus(offset));
    } else {
      const amount = offset.negated();
      row.credit = toStorage(new Decimal(row.credit).plus(amount));
      row.closingCredit = toStorage(new Decimal(row.closingCredit).plus(amount));
    }
    rows[index] = row;
  }

  /**
   * Material purchases and consumption for the report period. Purchases are the
   * purchase-invoice lines (each line keeps its own price, so a mid-month price
   * change cannot be flattened) plus journal vouchers posted to the inventory
   * account; consumption comes from the production/packing consumption entries,
   * each at the unit cost it was posted at. Informational only: the trial
   * balance keeps its ledger totals.
   */
  private async materialSummary(
    from: string | null,
    to: string | null,
  ): Promise<MaterialSummary> {
    const [purchases, consumed] = await Promise.all([
      this.materialPurchases(from, to),
      this.orderConsumption(from, to),
    ]);
    return {
      rawPurchase: purchases.get("RAW_MATERIAL") ?? 0,
      packingPurchase: purchases.get("PACKING_MATERIAL") ?? 0,
      rawConsumed: consumed.rawMaterials,
      packingConsumed: consumed.packingMaterials,
    };
  }

  /**
   * What the purchase invoices brought into the raw and packing material
   * accounts in the period, by item type. Only the invoice lines count: a
   * journal voucher that debits an inventory account is a stock movement or a
   * correction (opening stock, a consumption true-up, an inventory rebuild), so
   * treating its debit as a purchase inflates the figure — often doubles it.
   * This is the same definition the materials-consumption report uses for its
   * purchases column, so the two reports cannot disagree — including the same
   * cutover: the books begin on 1 November, so an invoice dated before it (the
   * October purchases that are already inside the opening stock) is not a
   * purchase of the period.
   */
  private async materialPurchases(
    from: string | null,
    to: string | null,
  ): Promise<Map<string, number>> {
    const start = from && from > CONSUMPTION_CUTOVER_DATE ? from : CONSUMPTION_CUTOVER_DATE;
    const end = to || null;
    // A window that closes before the books begin has no purchases to report.
    if (end !== null && end < CONSUMPTION_CUTOVER_DATE) return new Map();
    const rows = await this.db.all<{ item_type: string; value: number }>(
      `SELECT i.item_type, ROUND(SUM(pii.line_total), 2) value
         FROM purchase_invoice_items pii
         JOIN purchase_invoices pi ON pi.id = pii.invoice_id
         JOIN items i ON i.id = pii.item_id
        WHERE pi.company_id = ?
          AND COALESCE(pi.status, '') <> 'CANCELLED'
          AND date(pi.invoice_date) >= date(?)
          AND (? IS NULL OR date(pi.invoice_date) <= date(?))
        GROUP BY i.item_type`,
      [this.companyId, start, end, end],
    );
    const map = new Map<string, number>();
    for (const row of rows) map.set(row.item_type, toStorage(round2(Number(row.value ?? 0))));
    return map;
  }

  /**
   * Attach the per-tag stock breakdown to the three inventory accounts. Tag
   * membership is replayed from item_tag_history as at the report end, so a
   * past report shows the tags an item carried then. The value uses the
   * historical quantity but the batch's current unit cost (costs are not
   * versioned). Memo data only: account balances and totals are untouched.
   */
  private async attachInventoryTags(
    rows: TrialBalanceRow[],
    from: string | null,
    to: string | null,
  ): Promise<void> {
    const inventoryRows = rows.filter((row) => INVENTORY_ITEM_TYPE_BY_CODE[row.accountCode]);
    if (inventoryRows.length === 0) return;

    const values = await this.inventoryTagValues(to);
    const byType = new Map<string, Map<string, number>>();
    for (const row of values) {
      const perTag = byType.get(row.item_type) ?? new Map<string, number>();
      perTag.set(row.tag ?? "Untagged", toStorage(row.value));
      byType.set(row.item_type, perTag);
    }

    for (const row of inventoryRows) {
      const itemType = INVENTORY_ITEM_TYPE_BY_CODE[row.accountCode];
      // Finished goods show only what the invoices sold — no tag split, no count.
      if (!itemType || itemType === "FINISHED_GOOD") continue;
      const perTag = byType.get(itemType);
      if (!perTag) continue;
      row.tagBreakdown = [...perTag.entries()]
        .map(([name, value]) => ({ name, value }))
        .sort((a, b) => {
          if (a.name === "Untagged") return 1;
          if (b.name === "Untagged") return -1;
          return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
        });
    }

    // Finished goods report one figure: what the sales invoices sold. It is
    // built from the invoices themselves, so a sale that never relieved stock
    // still counts.
    const fgRow = inventoryRows.find(
      (row) => INVENTORY_ITEM_TYPE_BY_CODE[row.accountCode] === "FINISHED_GOOD",
    );
    if (fgRow) {
      fgRow.soldValue = await this.soldFinishedGoods(to);
    }

    // Raw and packing material get the mirror treatment: what the production
    // and packing orders dated in the period took out of the store, and what is
    // still there. The value is the order consumption the materials consumption
    // page shows — each consumption line at the price it was costed at — so it
    // follows the bills of materials and FIFO layers instead of the ledger's
    // manufacturing credits.
    const consumed = await this.orderConsumption(from, to);
    for (const row of inventoryRows) {
      const itemType = INVENTORY_ITEM_TYPE_BY_CODE[row.accountCode];
      if (itemType === "RAW_MATERIAL") row.usedValue = consumed.rawMaterials;
      if (itemType === "PACKING_MATERIAL") row.usedValue = consumed.packingMaterials;
    }

    // The periodic consumption (opening + purchases − closing) beside the posted
    // one. With a date range the closing is the ledger balance at `to`; without
    // a range it is today's count.
    const periodic = await this.materialsConsumption(from, to);
    for (const row of inventoryRows) {
      const itemType = INVENTORY_ITEM_TYPE_BY_CODE[row.accountCode];
      if (itemType !== "RAW_MATERIAL" && itemType !== "PACKING_MATERIAL") continue;
      const line = periodic.rows.find((candidate) => candidate.itemType === itemType);
      row.consumedValue = line?.consumed ?? 0;
      row.consumedOpening = line?.opening ?? 0;
      // The closing the consumption was measured against: the count on a live
      // report, the inventory account on a dated one.
      row.consumedClosing = line == null ? 0 : line.counted ?? line.bookClosing;
    }

    // What is behind each figure but carries no cost, so it values at zero.
    for (const row of inventoryRows) {
      const itemType = INVENTORY_ITEM_TYPE_BY_CODE[row.accountCode];
      if (!itemType || itemType === "FINISHED_GOOD") continue;
      row.unpricedItems = await this.unpricedStockItems(itemType);
    }
  }

  /** Items held in the store whose every batch has no cost, so they value at zero. */
  private async unpricedStockItems(
    itemType: ItemType,
  ): Promise<Array<{ name: string; quantity: number }>> {
    return this.db.all<{ name: string; quantity: number }>(
      `SELECT i.item_name AS name, SUM(sb.quantity_in_stock) AS quantity
         FROM stock_batches sb
         JOIN items i ON i.id = sb.item_id
        WHERE sb.is_active = 1 AND i.is_active = 1 AND i.company_id = ?
          AND i.item_type = ?
          AND sb.quantity_in_stock > 0
          AND sb.purchase_price = 0
          AND (sb.raw_unit_cost + sb.packing_unit_cost) = 0
        GROUP BY i.id, i.item_name
        ORDER BY quantity DESC`,
      [this.companyId, itemType],
    );
  }

  /**
   * Value of every finished good sold as at `to`, taken from the invoices:
   * each sales-invoice line contributes its own quantity and line total. That
   * is what the goods were billed at, so it does not depend on the posting
   * code having relieved stock or on how the batches are costed.
   */
  private async soldFinishedGoods(to: string | null): Promise<number> {
    const row = await this.db.get<{ value: number }>(
      `SELECT SUM(sii.line_total) AS value
         FROM sales_invoice_items sii
         JOIN sales_invoices si ON si.id = sii.invoice_id
         JOIN items it ON it.id = sii.item_id
        WHERE it.item_type = 'FINISHED_GOOD' AND it.company_id = ?
          ${to ? "AND date(si.invoice_date) <= date(?)" : ""}`,
      to ? [this.companyId, to] : [this.companyId],
    );
    return toStorage(row?.value ?? 0);
  }

  /** Stock value by item type and tag, as at `to` (null = current stock). */
  private async inventoryTagValues(
    to: string | null,
  ): Promise<Array<{ item_type: string; tag: string | null; value: number }>> {
    if (to === null) {
      return this.db.all(
        `SELECT i.item_type, t.name AS tag,
                SUM(sb.quantity_in_stock *
                    CASE WHEN (sb.raw_unit_cost + sb.packing_unit_cost) > 0
                         THEN sb.raw_unit_cost + sb.packing_unit_cost
                         ELSE sb.purchase_price END) AS value
           FROM stock_batches sb
           JOIN items i ON i.id = sb.item_id
           LEFT JOIN item_tag_links l ON l.item_id = i.id
           LEFT JOIN item_tags t ON t.id = l.tag_id
          WHERE sb.is_active = 1 AND i.is_active = 1 AND i.company_id = ?
            AND sb.quantity_in_stock > 0
          GROUP BY i.item_type, t.id`,
        [this.companyId],
      );
    }

    return this.db.all(
      `WITH latest AS (
         SELECT h.item_id, h.tag_id, h.action,
                ROW_NUMBER() OVER (PARTITION BY h.item_id, h.tag_id
                                   ORDER BY h.changed_at DESC, h.id DESC) AS rn
           FROM item_tag_history h
          WHERE date(h.changed_at) <= date(?)
       ),
       membership AS (
         SELECT item_id, tag_id FROM latest WHERE rn = 1 AND action = 'ADD'
       ),
       qty AS (
         SELECT sb.item_id,
                CASE
                  WHEN EXISTS (SELECT 1 FROM stock_movements m0 WHERE m0.batch_id = sb.id)
                    THEN MAX(0, COALESCE((SELECT SUM(m.quantity)
                                            FROM stock_movements m
                                           WHERE m.batch_id = sb.id
                                             AND date(m.movement_date) <= date(?)), 0))
                  WHEN date(sb.received_date) <= date(?) THEN MAX(0, sb.quantity_in_stock)
                  ELSE 0
                END AS quantity,
                CASE WHEN (sb.raw_unit_cost + sb.packing_unit_cost) > 0
                     THEN sb.raw_unit_cost + sb.packing_unit_cost
                     ELSE sb.purchase_price END AS unit_cost
           FROM stock_batches sb
          WHERE sb.is_active = 1
       )
       SELECT i.item_type, t.name AS tag, SUM(q.quantity * q.unit_cost) AS value
         FROM qty q
         JOIN items i ON i.id = q.item_id
         LEFT JOIN membership m ON m.item_id = i.id
         LEFT JOIN item_tags t ON t.id = m.tag_id
        WHERE i.is_active = 1 AND i.company_id = ?
        GROUP BY i.item_type, t.id`,
      [to, to, to, this.companyId],
    );
  }

  /** Revenue and expenses for the period (P&L is a period statement). */
  async profitAndLoss(opts: DateRangeOptions = {}): Promise<ProfitAndLossResult> {
    const rows = await this.accounting.getTrialBalance(this.companyId, opts);
    return this.profitAndLossFrom(rows);
  }

  /** Revenue and expenses from rows another report call already fetched. */
  profitAndLossFrom(rows: readonly TrialBalanceRow[]): ProfitAndLossResult {
    let revenue = new Decimal(0);
    let expenses = new Decimal(0);
    for (const row of rows) {
      if (row.accountType === "REVENUE") revenue = revenue.plus(row.credit).minus(row.debit);
      if (row.accountType === "EXPENSE") expenses = expenses.plus(row.debit).minus(row.credit);
    }
    return {
      revenue: toStorage(revenue),
      expenses: toStorage(expenses),
      netProfit: toStorage(revenue.minus(expenses)),
    };
  }

  /**
   * Position as at a date (cumulative, so the *closing* columns are used).
   * Without `asAt` this is the position as of everything posted.
   */
  async balanceSheet(asAt?: string | null): Promise<BalanceSheetResult> {
    const rows = await this.accounting.getTrialBalance(this.companyId, { to: asAt ?? null });
    return this.balanceSheetFrom(rows);
  }

  /** Position as at a date, from rows another report call already fetched. */
  balanceSheetFrom(rows: readonly TrialBalanceRow[]): BalanceSheetResult {
    let assets = new Decimal(0);
    let liabilities = new Decimal(0);
    let equity = new Decimal(0);
    let netProfit = new Decimal(0);
    for (const row of rows) {
      const debit = new Decimal(row.closingDebit);
      const credit = new Decimal(row.closingCredit);
      switch (row.accountType) {
        case "ASSET":
          assets = assets.plus(debit).minus(credit);
          break;
        case "LIABILITY":
          liabilities = liabilities.plus(credit).minus(debit);
          break;
        case "EQUITY":
          equity = equity.plus(credit).minus(debit);
          break;
        case "REVENUE":
          netProfit = netProfit.plus(credit).minus(debit);
          break;
        case "EXPENSE":
          netProfit = netProfit.minus(debit).plus(credit);
          break;
      }
    }
    const equityWithProfit = equity.plus(netProfit);
    return {
      assets: toStorage(assets),
      liabilities: toStorage(liabilities),
      equity: toStorage(equityWithProfit),
      netProfit: toStorage(netProfit),
      balanced: assets
        .minus(liabilities)
        .minus(equityWithProfit)
        .abs()
        .lessThan(new Decimal("0.01")),
    };
  }

  /**
   * Materials consumed on the old software's periodic basis:
   * `opening + purchases − closing`.
   *
   * Without `to` the closing figure is the physical count (today's stock), so a
   * wrong BOM or an unpriced item cannot move the number — only a wrong count
   * can. With `to` the closing figure is the inventory account's balance at that
   * date, because a past count does not exist; the answer is then what the books
   * say was consumed in the period.
   *
   * The books begin on 1 November 2026. Everything dated 31 October or earlier
   * is opening stock: the period can never start before the cutover, so no
   * consumption figure ever includes a pre-November entry.
   */
  async materialsConsumption(
    from?: string | null,
    to?: string | null,
  ): Promise<MaterialsConsumptionResult> {
    const start =
      from && from > CONSUMPTION_CUTOVER_DATE ? from : CONSUMPTION_CUTOVER_DATE;
    const end = to || null;

    // A window that closes before the books begin has nothing to report.
    if (end !== null && end < CONSUMPTION_CUTOVER_DATE) {
      const empty = (
        itemType: MaterialsConsumptionRow["itemType"],
      ): MaterialsConsumptionRow => ({
        itemType,
        opening: 0,
        purchases: 0,
        otherIn: 0,
        counted: null,
        consumed: 0,
        manufacturingEdits: 0,
        bookClosing: 0,
        difference: null,
        orderQty: 0,
        orderValue: 0,
        orderLines: 0,
        orderCount: 0,
        orderUnpricedQty: 0,
      });
      return {
        from: start,
        to: end,
        rows: [empty("RAW_MATERIAL"), empty("PACKING_MATERIAL")],
        total: empty("TOTAL"),
      };
    }

    const ledger = await this.db.all<{
      account_code: string;
      opening: number;
      purchases: number;
      other_in: number;
      correction_in: number;
      closing: number;
    }>(
      `SELECT a.account_code,
              ROUND(SUM(CASE WHEN je.entry_date < ? THEN jel.debit - jel.credit ELSE 0 END), 2) opening,
              ROUND(SUM(CASE WHEN je.entry_date >= ? AND (? IS NULL OR je.entry_date <= ?)
                              AND je.voucher_type = 'PURCHASE' THEN jel.debit ELSE 0 END), 2) purchases,
              -- A stock correction restates the account to the count; counting it
              -- as stock coming in would inflate consumption by its own amount.
              -- Matched anywhere in the reference, not just at the end: the
              -- correction scripts post OPENING-STOCK-CORR-2 / PERIODIC-STOCK-CORR-2,
              -- and a suffix would slip past a trailing-only pattern.
              ROUND(SUM(CASE WHEN je.entry_date >= ? AND (? IS NULL OR je.entry_date <= ?)
                              AND je.voucher_type <> 'PURCHASE'
                              AND COALESCE(je.reference_no, '') NOT LIKE '%STOCK-CORR%'
                        THEN jel.debit ELSE 0 END), 2) other_in,
              ROUND(SUM(CASE WHEN je.entry_date >= ? AND (? IS NULL OR je.entry_date <= ?)
                              AND je.voucher_type <> 'PURCHASE'
                              AND COALESCE(je.reference_no, '') LIKE '%STOCK-CORR%'
                        THEN jel.debit ELSE 0 END), 2) correction_in,
              ROUND(SUM(CASE WHEN (? IS NULL OR je.entry_date <= ?)
                        THEN jel.debit - jel.credit ELSE 0 END), 2) closing
       FROM journal_entry_lines jel
       JOIN accounts a ON a.id = jel.account_id
       JOIN journal_entries je ON je.id = jel.journal_entry_id
       WHERE je.company_id = ? AND a.account_code IN (?, ?)
       GROUP BY a.id`,
      [
        // opening
        start,
        // purchases
        start,
        end,
        end,
        // other_in
        start,
        end,
        end,
        // correction_in
        start,
        end,
        end,
        // closing
        end,
        end,
        this.companyId,
        SystemAccountCodes.INVENTORY_RAW_MATERIALS,
        SystemAccountCodes.INVENTORY_PACKING_MATERIALS,
      ],
    );

    // A past count only exists for a report that ends today.
    const counted = new Map<string, number>();
    for (const row of end
      ? []
      : await this.db.all<{ item_type: string; counted: number }>(
          `SELECT i.item_type,
                  ROUND(SUM(sb.quantity_in_stock
                            * COALESCE(NULLIF(sb.purchase_price, 0), i.purchase_price, 0)), 2) counted
           FROM stock_batches sb
           JOIN items i ON i.id = sb.item_id
           WHERE i.company_id = ? AND sb.quantity_in_stock > 0 AND sb.is_active = 1
             AND i.item_type IN ('RAW_MATERIAL', 'PACKING_MATERIAL')
           GROUP BY i.item_type`,
          [this.companyId],
        )) {
      counted.set(row.item_type, Number(row.counted));
    }

    const edits = end ? await this.manufacturingEdits(start, end) : new Map<string, number>();

    // The other way to count consumption: what the production and packing orders
    // dated in the period actually took off the shelf, priced at the unit cost
    // their consumption rows were posted at. This one follows the bills of
    // materials and the FIFO layers instead of the inventory account's balance.
    const orderUsage = await this.orderUsage(start, end);

    const rows: MaterialsConsumptionRow[] = (
      [
        [SystemAccountCodes.INVENTORY_RAW_MATERIALS, "RAW_MATERIAL"],
        [SystemAccountCodes.INVENTORY_PACKING_MATERIALS, "PACKING_MATERIAL"],
      ] as const
    ).map(([code, itemType]) => {
      const found = ledger.find((row) => row.account_code === code);
      const opening = Number(found?.opening ?? 0);
      const purchases = Number(found?.purchases ?? 0);
      // A stock correction is a restatement, not material bought. When the
      // report closes on the count it must stay out of "stock in", or the
      // correction would inflate the consumption by its own amount. When it
      // closes on the ledger it has to be in, because the closing balance
      // contains it and the row must add up.
      const otherIn = toStorage(
        round2(Number(found?.other_in ?? 0) + (end ? Number(found?.correction_in ?? 0) : 0)),
      );
      const bookClosing = toStorage(round2(Number(found?.closing ?? 0)));
      const closing = end ? bookClosing : counted.get(itemType) ?? 0;
      const usage = orderUsage.get(itemType);
      return {
        itemType,
        opening,
        purchases,
        otherIn,
        counted: end ? null : closing,
        consumed: toStorage(
          round2(
            opening +
              purchases +
              Number(otherIn) +
              Number(edits.get(itemType) ?? 0) -
              closing,
          ),
        ),
        manufacturingEdits: toStorage(round2(edits.get(itemType) ?? 0)),
        bookClosing,
        difference: end ? null : toStorage(round2(bookClosing - closing)),
        orderQty: toStorage(round2(usage?.qty ?? 0)),
        orderValue: toStorage(round2(usage?.value ?? 0)),
        orderLines: usage?.lines ?? 0,
        orderCount: usage?.orders ?? 0,
        orderUnpricedQty: toStorage(round2(usage?.unpricedQty ?? 0)),
      };
    });

    const sum = (pick: (row: MaterialsConsumptionRow) => number): number =>
      toStorage(round2(rows.reduce((acc, row) => acc + pick(row), 0)));
    const total: MaterialsConsumptionRow = {
      itemType: "TOTAL",
      opening: sum((row) => row.opening),
      purchases: sum((row) => row.purchases),
      otherIn: sum((row) => row.otherIn),
      counted: end ? null : sum((row) => row.counted ?? 0),
      consumed: sum((row) => row.consumed),
      manufacturingEdits: sum((row) => row.manufacturingEdits),
      bookClosing: sum((row) => row.bookClosing),
      difference: end ? null : sum((row) => row.difference ?? 0),
      orderQty: sum((row) => row.orderQty),
      orderValue: sum((row) => row.orderValue),
      orderLines: rows.reduce((acc, row) => acc + row.orderLines, 0),
      orderCount: rows.reduce((acc, row) => acc + row.orderCount, 0),
      orderUnpricedQty: sum((row) => row.orderUnpricedQty),
    };

    return { from: start, to: end, rows, total };
  }

  /**
   * The order-consumption value for a period: what the production and packing
   * orders dated inside it actually drew from the store, priced line by line at
   * the unit cost each consumption row was posted at. This is the figure the
   * P&L uses for its material cost of sales instead of the periodic books one.
   * The books begin on 1 November 2026, so the period is clamped to that date.
   */
  async orderConsumption(
    from?: string | null,
    to?: string | null,
  ): Promise<OrderConsumptionValue> {
    const start = from && from > CONSUMPTION_CUTOVER_DATE ? from : CONSUMPTION_CUTOVER_DATE;
    const end = to || null;
    const empty: OrderConsumptionValue = {
      from: start,
      to: end,
      rawMaterials: 0,
      packingMaterials: 0,
      total: 0,
      rawQuantity: 0,
      packingQuantity: 0,
      orderCount: 0,
      unpricedQuantity: 0,
    };
    if (end !== null && end < CONSUMPTION_CUTOVER_DATE) return empty;

    const usage = await this.orderUsage(start, end);
    const raw = usage.get("RAW_MATERIAL");
    const packing = usage.get("PACKING_MATERIAL");
    const rawMaterials = toStorage(round2(raw?.value ?? 0));
    const packingMaterials = toStorage(round2(packing?.value ?? 0));
    return {
      from: start,
      to: end,
      rawMaterials,
      packingMaterials,
      total: toStorage(round2(rawMaterials + packingMaterials)),
      rawQuantity: toStorage(round2(raw?.qty ?? 0)),
      packingQuantity: toStorage(round2(packing?.qty ?? 0)),
      orderCount: (raw?.orders ?? 0) + (packing?.orders ?? 0),
      unpricedQuantity: toStorage(round2((raw?.unpricedQty ?? 0) + (packing?.unpricedQty ?? 0))),
    };
  }

  /**
   * Consumption in a period grouped by item tag: what the production and
   * packing orders dated inside it drew from the store, split into raw
   * material and packing material, and bucketed by the tags the consumed
   * items carry today. Membership is the current assignment, not the one the
   * item had on the order date, so retagging an item moves its whole period
   * consumption to the new tag.
   *
   * Raw material is never bucketed as untagged: it is returned item by item,
   * so the report shows how much of each raw item was consumed and what it was
   * worth. Packing material with no tag is returned item by item in
   * `untaggedPackingMaterials`, which is the whole of its value. An item with
   * several tags is counted under each, which is why the tag rows can add up
   * to more than `total`; `total` is computed from the consumption lines
   * instead of from the rows.
   */
  async tagConsumption(
    from?: string | null,
    to?: string | null,
  ): Promise<TagConsumptionResult> {
    const start =
      from && from > CONSUMPTION_CUTOVER_DATE ? from : CONSUMPTION_CUTOVER_DATE;
    const end = to || null;
    const blank = (tag: string | null): TagConsumptionRow => ({
      tag,
      items: 0,
      rawMaterials: 0,
      packingMaterials: 0,
      total: 0,
      rawQuantity: 0,
      packingQuantity: 0,
    });

    const tags = new ItemTagRepository(this.db);
    const allTags = await tags.list(this.companyId);
    const rows = new Map<string, TagConsumptionRow>();
    for (const tag of allTags) rows.set(tag.name, blank(tag.name));
    const total = blank(null);
    const rawMaterials: TagConsumptionItem[] = [];
    const untaggedPackingMaterials: TagConsumptionItem[] = [];
    // A window that closes before the books begin has nothing to report.
    if (end !== null && end < CONSUMPTION_CUTOVER_DATE) {
      return {
        from: start,
        to: end,
        rows: [...rows.values()],
        rawMaterials,
        untaggedPackingMaterials,
        total,
      };
    }

    // Per item, so the tag grouping happens in one place and a shared item is
    // never multiplied by the join itself.
    const consumed = await this.db.all<{
      item_id: number;
      item_name: string;
      item_type: string;
      qty: number;
      value: number;
    }>(
      `SELECT c.component_item_id item_id, i.item_name, i.item_type,
              ROUND(SUM(c.quantity_consumed), 4) qty,
              ROUND(SUM(c.quantity_consumed * c.unit_cost), 2) value
         FROM (
           SELECT po.id AS order_id, po.manufacturing_date, pc.component_item_id,
                  pc.quantity_consumed, pc.unit_cost
             FROM production_consumption pc
             JOIN production_orders po ON po.id = pc.production_order_id
            WHERE po.company_id = ?
           UNION ALL
           SELECT pk.id, pk.manufacturing_date, kc.component_item_id,
                  kc.quantity_consumed, kc.unit_cost
             FROM packing_consumption kc
             JOIN packing_orders pk ON pk.id = kc.packing_order_id
            WHERE pk.company_id = ?
         ) c
         JOIN items i ON i.id = c.component_item_id
        WHERE i.company_id = ?
          AND c.manufacturing_date >= ?
          AND (? IS NULL OR c.manufacturing_date <= ?)
          AND i.item_type IN ('RAW_MATERIAL', 'PACKING_MATERIAL')
        GROUP BY i.id`,
      [this.companyId, this.companyId, this.companyId, start, end, end],
    );

    const namesById = new Map(allTags.map((tag) => [tag.id, tag.name]));
    const tagsByItem = new Map<number, string[]>();
    for (const link of await tags.listLinks(this.companyId)) {
      const name = namesById.get(link.tag_id);
      if (!name) continue;
      const names = tagsByItem.get(link.item_id) ?? [];
      names.push(name);
      tagsByItem.set(link.item_id, names);
    }

    const add = (row: TagConsumptionRow, itemType: string, qty: number, value: number) => {
      row.items += 1;
      if (itemType === "RAW_MATERIAL") {
        row.rawMaterials += value;
        row.rawQuantity += qty;
      } else {
        row.packingMaterials += value;
        row.packingQuantity += qty;
      }
      row.total += value;
    };

    for (const item of consumed) {
      const qty = Number(item.qty ?? 0);
      const value = Number(item.value ?? 0);
      const line: TagConsumptionItem = {
        itemId: item.item_id,
        itemName: item.item_name,
        quantity: toStorage(round2(qty)),
        value: toStorage(round2(value)),
      };
      add(total, item.item_type, qty, value);
      // Raw material is reported item by item, never as an untagged bucket.
      if (item.item_type === "RAW_MATERIAL") rawMaterials.push(line);
      const names = tagsByItem.get(item.item_id) ?? [];
      if (names.length === 0) {
        if (item.item_type === "PACKING_MATERIAL") untaggedPackingMaterials.push(line);
        continue;
      }
      for (const name of names) {
        const row = rows.get(name);
        if (row) add(row, item.item_type, qty, value);
      }
    }

    const byValue = (a: TagConsumptionItem, b: TagConsumptionItem): number =>
      b.value - a.value || a.itemName.localeCompare(b.itemName);
    rawMaterials.sort(byValue);
    untaggedPackingMaterials.sort(byValue);

    const finish = (row: TagConsumptionRow): TagConsumptionRow => ({
      tag: row.tag,
      items: row.items,
      rawMaterials: toStorage(round2(row.rawMaterials)),
      packingMaterials: toStorage(round2(row.packingMaterials)),
      total: toStorage(round2(row.total)),
      rawQuantity: toStorage(round2(row.rawQuantity)),
      packingQuantity: toStorage(round2(row.packingQuantity)),
    });

    return {
      from: start,
      to: end,
      rows: [...rows.values()]
        .map(finish)
        .sort((a, b) => b.total - a.total || (a.tag ?? "").localeCompare(b.tag ?? "")),
      rawMaterials,
      untaggedPackingMaterials,
      total: finish(total),
    };
  }

  /** Consumption rows of the production and packing orders in a period, by material type. */
  private async orderUsage(
    start: string,
    end: string | null,
  ): Promise<Map<string, { qty: number; value: number; lines: number; orders: number; unpricedQty: number }>> {
    const usage = new Map<
      string,
      { qty: number; value: number; lines: number; orders: number; unpricedQty: number }
    >();
    const usageRows = await this.db.all<{
      item_type: string;
      qty: number;
      value: number;
      lines: number;
      orders: number;
      unpriced_qty: number;
    }>(
      `SELECT i.item_type,
              ROUND(SUM(c.quantity_consumed), 4) qty,
              ROUND(SUM(c.quantity_consumed * c.unit_cost), 2) value,
              COUNT(*) lines,
              COUNT(DISTINCT c.order_id) orders,
              ROUND(SUM(CASE WHEN c.unit_cost > 0 THEN 0 ELSE c.quantity_consumed END), 4) unpriced_qty
         FROM (
           SELECT po.id AS order_id, po.manufacturing_date, pc.component_item_id,
                  pc.quantity_consumed, pc.unit_cost
             FROM production_consumption pc
             JOIN production_orders po ON po.id = pc.production_order_id
            WHERE po.company_id = ?
           UNION ALL
           SELECT pk.id, pk.manufacturing_date, kc.component_item_id,
                  kc.quantity_consumed, kc.unit_cost
             FROM packing_consumption kc
             JOIN packing_orders pk ON pk.id = kc.packing_order_id
            WHERE pk.company_id = ?
         ) c
         JOIN items i ON i.id = c.component_item_id
        WHERE i.company_id = ?
          AND c.manufacturing_date >= ?
          AND (? IS NULL OR c.manufacturing_date <= ?)
          AND i.item_type IN ('RAW_MATERIAL', 'PACKING_MATERIAL')
        GROUP BY i.item_type`,
      [this.companyId, this.companyId, this.companyId, start, end, end],
    );
    for (const row of usageRows) {
      usage.set(row.item_type, {
        qty: Number(row.qty ?? 0),
        value: Number(row.value ?? 0),
        lines: Number(row.lines ?? 0),
        orders: Number(row.orders ?? 0),
        unpricedQty: Number(row.unpriced_qty ?? 0),
      });
    }
    return usage;
  }

  /**
   * The same order consumption, spread over the twelve months of `year` so the
   * expense chart's material rows carry the note-21 figure month by month.
   */
  private async orderConsumptionByMonth(
    year: number,
    from: string | null,
    to: string | null,
  ): Promise<{ raw: number[]; packing: number[] }> {
    const raw = new Array<number>(12).fill(0);
    const packing = new Array<number>(12).fill(0);
    const start = from && from > CONSUMPTION_CUTOVER_DATE ? from : CONSUMPTION_CUTOVER_DATE;
    const end = to || null;
    if (end !== null && end < CONSUMPTION_CUTOVER_DATE) return { raw, packing };

    const rows = await this.db.all<{ item_type: string; month: number; value: number }>(
      `SELECT i.item_type,
              CAST(strftime('%m', c.manufacturing_date) AS INTEGER) - 1 AS month,
              ROUND(SUM(c.quantity_consumed * c.unit_cost), 2) AS value
         FROM (
           SELECT po.id AS order_id, po.manufacturing_date, pc.component_item_id,
                  pc.quantity_consumed, pc.unit_cost
             FROM production_consumption pc
             JOIN production_orders po ON po.id = pc.production_order_id
            WHERE po.company_id = ?
           UNION ALL
           SELECT pk.id, pk.manufacturing_date, kc.component_item_id,
                  kc.quantity_consumed, kc.unit_cost
             FROM packing_consumption kc
             JOIN packing_orders pk ON pk.id = kc.packing_order_id
            WHERE pk.company_id = ?
         ) c
         JOIN items i ON i.id = c.component_item_id
        WHERE i.company_id = ?
          AND c.manufacturing_date >= ?
          AND (? IS NULL OR c.manufacturing_date <= ?)
          AND strftime('%Y', c.manufacturing_date) = ?
          AND i.item_type IN ('RAW_MATERIAL', 'PACKING_MATERIAL')
        GROUP BY i.item_type, month`,
      [
        this.companyId,
        this.companyId,
        this.companyId,
        start,
        end,
        end,
        String(year),
      ],
    );
    for (const row of rows) {
      const index = Number(row.month);
      if (index < 0 || index > 11) continue;
      const target = row.item_type === "RAW_MATERIAL" ? raw : packing;
      target[index] = toStorage(round2((target[index] ?? 0) + Number(row.value ?? 0)));
    }
    return { raw, packing };
  }

  /**
   * The edit delta for orders dated in the period: the net stock-in effect of
   * the first reversal posted after the period end and everything after it.
   * The original posting stays where it was, so this adds only what the
   * reopen/repack changed, not the whole consumption again.
   */
  private async manufacturingEdits(
    from: string,
    to: string,
  ): Promise<Map<string, number>> {
    const rows = await this.db.all<{ account_code: string; adjustment: number }>(
      `SELECT a.account_code, ROUND(SUM(jel.credit - jel.debit), 2) adjustment
         FROM journal_entry_lines jel
         JOIN accounts a ON a.id = jel.account_id
         JOIN journal_entries je ON je.id = jel.journal_entry_id
         JOIN (
           SELECT 'production_orders' AS source_table, id AS source_id, manufacturing_date
             FROM production_orders
            WHERE company_id = ?
           UNION ALL
           SELECT 'packing_orders', id, manufacturing_date
             FROM packing_orders
            WHERE company_id = ?
         ) o ON o.source_table = je.source_table AND o.source_id = je.source_id
        WHERE je.company_id = ?
          AND a.account_code IN (?, ?)
          AND o.manufacturing_date >= ?
          AND o.manufacturing_date <= ?
          AND je.entry_date > ?
          AND je.id >= (
            SELECT MIN(rev.id) FROM journal_entries rev
             WHERE rev.source_table = je.source_table
               AND rev.source_id = je.source_id
               AND rev.narration LIKE 'Reversal%'
               AND rev.entry_date > ?
          )
        GROUP BY a.account_code`,
      [
        this.companyId,
        this.companyId,
        this.companyId,
        SystemAccountCodes.INVENTORY_RAW_MATERIALS,
        SystemAccountCodes.INVENTORY_PACKING_MATERIALS,
        from,
        to,
        to,
        to,
      ],
    );
    const map = new Map<string, number>();
    for (const row of rows) {
      const itemType =
        row.account_code === SystemAccountCodes.INVENTORY_RAW_MATERIALS
          ? "RAW_MATERIAL"
          : "PACKING_MATERIAL";
      map.set(itemType, Number(row.adjustment));
    }
    return map;
  }

  /**
   * Transaction ledger for a party, with a running balance.
   *
   * The party's opening balance is carried forward from its opening date: the
   * OPENING journal lines themselves are excluded (the stored opening already
   * represents them, so re-saving or moving the date cannot double-count) and
   * one synthetic "Opening balance" row seeds the balance. Invoices dated
   * before that date are still listed but never move the balance; on/after the
   * date counts. Payments, receipts and exports inherit this.
   */
  async partyLedger(partyId: number, from?: string, to?: string): Promise<LedgerEntry[]> {
    const party = await this.parties.requireById(partyId);
    const openingDate = await this.partyOpeningDate(party);
    const openingBalance = new Decimal(Number(party.opening_balance ?? 0));

    let sql = `
      SELECT je.entry_date AS date, je.id AS entry_id, je.voucher_number, je.voucher_type,
             COALESCE(jel.description, je.narration) AS description,
             COALESCE(si.notes, pi.notes, pay.notes, rc.notes) AS notes,
             jel.debit, jel.credit,
             CASE WHEN (si.payment_type IS NOT NULL AND si.payment_type <> 'CREDIT')
                    OR (pi.payment_type IS NOT NULL AND pi.payment_type <> 'CREDIT')
                    OR (ex.status = 'PAID' AND ex.settlement_journal_entry_id IS NULL)
                  THEN 1 ELSE 0 END AS settled
      FROM journal_entry_lines jel
      JOIN journal_entries je ON je.id = jel.journal_entry_id
      LEFT JOIN sales_invoices si
             ON je.source_table = 'sales_invoices' AND si.id = je.source_id
      LEFT JOIN purchase_invoices pi
             ON je.source_table = 'purchase_invoices' AND pi.id = je.source_id
      LEFT JOIN expenses ex
             ON je.source_table = 'expenses' AND ex.id = je.source_id
      -- Payment/receipt entries carry no source link; their voucher number is
      -- unique per company and type, so it is the join key.
      LEFT JOIN payments pay
             ON je.voucher_type = 'PAYMENT' AND pay.company_id = je.company_id
            AND pay.voucher_number = je.voucher_number
      LEFT JOIN receipts rc
             ON je.voucher_type = 'RECEIPT' AND rc.company_id = je.company_id
            AND rc.voucher_number = je.voucher_number
      WHERE jel.party_id = ? AND je.is_posted = 1
        AND NOT (je.voucher_type = 'OPENING' AND je.source_table = 'parties')`;
    const params: Array<string | number> = [partyId];
    // A requested start later than the opening date still needs the lines in
    // between, so the opening row can carry their net balance into the window.
    if (from && openingDate) {
      sql += " AND je.entry_date >= ?";
      params.push(from < openingDate ? from : openingDate);
    } else if (from) {
      sql += " AND je.entry_date >= ?";
      params.push(from);
    }
    if (to) {
      sql += " AND je.entry_date <= ?";
      params.push(to);
    }
    sql += " ORDER BY je.entry_date, je.id";
    const rows = await this.db.all<Row>(sql, params);
    const inWindow = rows.filter((row) => !from || String(row.date ?? "") >= from);

    let openingRow: Row | null = null;
    if (openingDate) {
      let carried = openingBalance;
      let openingRowDate = openingDate;
      if (from && from > openingDate) {
        // Fold everything between the opening date and the window start into
        // the opening row so a period view still starts at the right balance.
        for (const row of rows) {
          if (String(row.date ?? "") >= from) break;
          if (Number(row.settled ?? 0) === 0) {
            carried = carried
              .plus(new Decimal(Number(row.debit ?? 0)))
              .minus(new Decimal(Number(row.credit ?? 0)));
          }
        }
        openingRowDate = from;
      }
      openingRow = {
        date: openingRowDate,
        entry_id: 0,
        voucher_number: "",
        voucher_type: "OPENING",
        description: "Opening balance",
        notes: null,
        debit: toStorage(carried.greaterThan(0) ? carried : new Decimal(0)),
        credit: toStorage(carried.lessThan(0) ? carried.abs() : new Decimal(0)),
        settled: 0,
        synthetic: 1,
      };
    }

    const combined: Row[] = openingRow ? [openingRow, ...inWindow] : inWindow;
    combined.sort((a, b) => {
      const dateA = String(a.date ?? "");
      const dateB = String(b.date ?? "");
      if (dateA !== dateB) return dateA < dateB ? -1 : 1;
      const syntheticA = Number(a.synthetic ?? 0);
      const syntheticB = Number(b.synthetic ?? 0);
      if (syntheticA !== syntheticB) return syntheticB - syntheticA;
      return Number(a.entry_id ?? 0) - Number(b.entry_id ?? 0);
    });
    return this.withRunningBalance(combined, { openingDate });
  }

  /**
   * The working behind one chart account, date by date: the account's own
   * posted lines plus every sub-account's, with a running balance. This is the
   * sub-ledger for a level-3 group or a level-4 leaf.
   *
   * The balance is debit-positive throughout — the sign LedgerEntry.balance
   * uses — so a liability group reads negative for its credit balance. The
   * opening row carries the accounts' stored opening balances plus everything
   * posted before `from`; the period columns are exactly what moved inside the
   * window, and closing = opening + debits − credits.
   */
  async accountLedger(
    accountId: number,
    from?: string | null,
    to?: string | null,
  ): Promise<AccountLedgerResult> {
    const accounts = await new AccountRepository(this.db).listForCompany(this.companyId, false);
    const byId = new Map(accounts.map((account) => [account.id, account]));
    const picked = byId.get(accountId);
    if (!picked) throw new NotFoundError(`Account ${accountId} not found.`);

    // The picked account and every sub-account beneath it, at any depth.
    const childrenByParent = new Map<number, number[]>();
    for (const account of accounts) {
      const parentId = account.parent_account_id;
      if (parentId == null || !byId.has(parentId)) continue;
      childrenByParent.set(parentId, [...(childrenByParent.get(parentId) ?? []), account.id]);
    }
    const covered: number[] = [];
    const collect = (id: number): void => {
      covered.push(id);
      for (const child of childrenByParent.get(id) ?? []) collect(child);
    };
    collect(picked.id);

    // CoA depth: a root is level 1, so a group sits at 3 and its leaves at 4.
    let level = 1;
    let cursor: AccountRow | undefined = picked;
    const seen = new Set<number>([picked.id]);
    while (cursor?.parent_account_id != null) {
      const parent = byId.get(cursor.parent_account_id);
      if (!parent || seen.has(parent.id)) break;
      seen.add(parent.id);
      level += 1;
      cursor = parent;
    }

    const marks = covered.map(() => "?").join(", ");
    // Stored openings are in each account's normal sign; the ledger is
    // debit-positive, so credit-normal accounts enter negated.
    let opening = covered.reduce((acc, id) => {
      const account = byId.get(id)!;
      const stored = new Decimal(Number(account.opening_balance ?? 0));
      return acc.plus(isDebitNormal(account.account_type) ? stored : stored.negated());
    }, new Decimal(0));

    if (from) {
      const before = await this.db.get<{ debit: number; credit: number }>(
        `SELECT COALESCE(SUM(jel.debit), 0) AS debit, COALESCE(SUM(jel.credit), 0) AS credit
           FROM journal_entry_lines jel
           JOIN journal_entries je ON je.id = jel.journal_entry_id
          WHERE je.company_id = ? AND je.is_posted = 1
            AND je.entry_date < ?
            AND jel.account_id IN (${marks})`,
        [this.companyId, from, ...covered],
      );
      opening = opening
        .plus(new Decimal(Number(before?.debit ?? 0)))
        .minus(new Decimal(Number(before?.credit ?? 0)));
    }

    const params: Array<string | number> = [this.companyId, ...covered];
    let sql = `
      SELECT je.entry_date AS date, je.id AS entry_id, je.voucher_number, je.voucher_type,
             COALESCE(jel.description, je.narration) AS description,
             COALESCE(si.notes, pi.notes, pay.notes, rc.notes) AS notes,
             jel.debit, jel.credit,
             a.account_code, a.account_name
        FROM journal_entry_lines jel
        JOIN journal_entries je ON je.id = jel.journal_entry_id
        JOIN accounts a ON a.id = jel.account_id
        LEFT JOIN sales_invoices si
               ON je.source_table = 'sales_invoices' AND si.id = je.source_id
        LEFT JOIN purchase_invoices pi
               ON je.source_table = 'purchase_invoices' AND pi.id = je.source_id
        LEFT JOIN payments pay
               ON je.voucher_type = 'PAYMENT' AND pay.company_id = je.company_id
              AND pay.voucher_number = je.voucher_number
        LEFT JOIN receipts rc
               ON je.voucher_type = 'RECEIPT' AND rc.company_id = je.company_id
              AND rc.voucher_number = je.voucher_number
       WHERE je.company_id = ? AND je.is_posted = 1
         AND jel.account_id IN (${marks})`;
    if (from) {
      sql += " AND je.entry_date >= ?";
      params.push(from);
    }
    if (to) {
      sql += " AND je.entry_date <= ?";
      params.push(to);
    }
    sql += " ORDER BY je.entry_date, je.id, jel.id";
    const rows = await this.db.all<{
      date: string;
      voucher_number: string;
      voucher_type: string;
      description: string | null;
      notes: string | null;
      debit: number;
      credit: number;
      account_code: string;
      account_name: string;
    }>(sql, params);

    const entries: AccountLedgerRow[] = [
      {
        // With no start date the opening has no date of its own, so it prints
        // first as the report's header row.
        date: from ?? "",
        voucherNumber: "",
        voucherType: "OPENING",
        description: "Opening balance",
        notes: null,
        debit: toStorage(opening.greaterThan(0) ? opening : new Decimal(0)),
        credit: toStorage(opening.lessThan(0) ? opening.abs() : new Decimal(0)),
        balance: toStorage(opening),
        accountCode: picked.account_code,
        accountName: picked.account_name,
      },
    ];

    let running = opening;
    let totalDebit = new Decimal(0);
    let totalCredit = new Decimal(0);
    for (const row of rows) {
      const debit = new Decimal(Number(row.debit ?? 0));
      const credit = new Decimal(Number(row.credit ?? 0));
      totalDebit = totalDebit.plus(debit);
      totalCredit = totalCredit.plus(credit);
      running = running.plus(debit).minus(credit);
      entries.push({
        date: String(row.date ?? ""),
        voucherNumber: String(row.voucher_number ?? ""),
        voucherType: String(row.voucher_type ?? ""),
        description: row.description ?? null,
        notes: row.notes ?? null,
        debit: toStorage(debit),
        credit: toStorage(credit),
        balance: toStorage(running),
        accountCode: String(row.account_code),
        accountName: String(row.account_name),
      });
    }

    return {
      accountId: picked.id,
      accountCode: picked.account_code,
      accountName: picked.account_name,
      accountType: picked.account_type,
      level,
      accountCount: covered.length,
      entries,
      totalDebit: toStorage(totalDebit),
      totalCredit: toStorage(totalCredit),
      openingBalance: toStorage(opening),
      closingBalance: toStorage(running),
    };
  }

  /**
   * The party's cutover date: the stored column, or — for openings posted
   * before this feature existed — the date of its latest OPENING entry.
   */
  private async partyOpeningDate(party: PartyRow): Promise<string | null> {
    if (party.opening_balance_date) return String(party.opening_balance_date);
    if (Number(party.opening_balance ?? 0) === 0) return null;
    const row = await this.db.get<{ entry_date: string | null }>(
      `SELECT MAX(je.entry_date) AS entry_date
         FROM journal_entry_lines jel
         JOIN journal_entries je ON je.id = jel.journal_entry_id
        WHERE jel.party_id = ? AND je.is_posted = 1
          AND je.voucher_type = 'OPENING' AND je.source_table = 'parties'`,
      [party.id],
    );
    const fallback = String(party.created_at ?? "").slice(0, 10);
    return row?.entry_date ?? (fallback || null);
  }

  /**
   * Closing balance of every party, so the Chart of Accounts can list the
   * sub-ledger under Accounts Receivable / Payable. Three queries total (every
   * party, every party line, the OPENING cutover dates) and the same rules as
   * partyLedger(): the stored opening seeds the balance, OPENING entries are
   * excluded, and settled (cash/bank invoice or paid expense) or pre-opening
   * lines do not move it.
   *
   * Placement follows the balance, not the party type: debit (party owes us,
   * or we pre-paid a supplier) is an asset, credit (we owe them — a customer
   * advance, or a supplier payable) is a liability, and a zero balance gets
   * accountId 0.
   *
   * With `from` / `to` the same rules become a period report: lines before
   * `from` fold into the opening balance, lines up to `to` into the period,
   * and the stored opening counts as a line on the party's cutover date.
   */
  async partyBalances(from?: string, to?: string): Promise<PartyBalanceRow[]> {
    const parties = await this.parties.list(this.companyId, { activeOnly: false });
    if (parties.length === 0) return [];

    const resolver = new SystemAccountResolver(this.db, this.companyId);
    const receivableId = await resolver.idFor(SystemAccountCodes.ACCOUNTS_RECEIVABLE);
    const payableId = await resolver.idFor(SystemAccountCodes.ACCOUNTS_PAYABLE);
    // 1550002 is imported, not seeded: tolerate its absence by leaving a
    // supplier advance on the payable side, as it was before.
    const advanceAccount = await this.db.get<{ id: number }>(
      "SELECT id FROM accounts WHERE account_code = '1550002' AND company_id = ?",
      [this.companyId],
    );
    const advanceToSuppliersId = advanceAccount?.id ?? payableId;

    const lines = await this.db.all<{
      party_id: number;
      date: string;
      debit: number;
      credit: number;
      settled: number;
    }>(
      `SELECT jel.party_id, je.entry_date AS date, jel.debit, jel.credit,
              CASE WHEN (si.payment_type IS NOT NULL AND si.payment_type <> 'CREDIT')
                     OR (pi.payment_type IS NOT NULL AND pi.payment_type <> 'CREDIT')
                     OR (ex.status = 'PAID' AND ex.settlement_journal_entry_id IS NULL)
                   THEN 1 ELSE 0 END AS settled
         FROM journal_entry_lines jel
         JOIN journal_entries je ON je.id = jel.journal_entry_id
         LEFT JOIN sales_invoices si
                ON je.source_table = 'sales_invoices' AND si.id = je.source_id
         LEFT JOIN purchase_invoices pi
                ON je.source_table = 'purchase_invoices' AND pi.id = je.source_id
         LEFT JOIN expenses ex
                ON je.source_table = 'expenses' AND ex.id = je.source_id
        WHERE jel.party_id IS NOT NULL AND je.is_posted = 1 AND je.company_id = ?
          AND NOT (je.voucher_type = 'OPENING' AND je.source_table = 'parties')`,
      [this.companyId],
    );
    const openDates = new Map(
      (
        await this.db.all<{ party_id: number; date: string }>(
          `SELECT jel.party_id, MAX(je.entry_date) AS date
             FROM journal_entry_lines jel
             JOIN journal_entries je ON je.id = jel.journal_entry_id
            WHERE je.is_posted = 1 AND je.company_id = ?
              AND je.voucher_type = 'OPENING' AND je.source_table = 'parties'
            GROUP BY jel.party_id`,
          [this.companyId],
        )
      ).map((row) => [Number(row.party_id), String(row.date)]),
    );

    const linesByParty = new Map<number, typeof lines>();
    for (const line of lines) {
      const key = Number(line.party_id);
      linesByParty.set(key, [...(linesByParty.get(key) ?? []), line]);
    }

    return parties.map((party) => {
      const stored = new Decimal(Number(party.opening_balance ?? 0));
      const openingDate =
        party.opening_balance_date ??
        (stored.isZero()
          ? null
          : openDates.get(party.id) ?? (String(party.created_at ?? "").slice(0, 10) || null));
      let opening = new Decimal(0);
      const period = { debit: new Decimal(0), credit: new Decimal(0) };

      const addPeriod = (signed: Decimal): void => {
        if (signed.isNegative()) period.credit = period.credit.plus(signed.abs());
        else period.debit = period.debit.plus(signed);
      };

      // The stored balance is a line dated at the party's cutover. A report
      // with no start date shows it as the opening, as the CoA always has.
      if (!from) {
        if (!to || openingDate === null || openingDate <= to) opening = opening.plus(stored);
      } else if (openingDate !== null && from > openingDate) {
        opening = opening.plus(stored);
      } else if (openingDate !== null && (!to || openingDate <= to)) {
        addPeriod(stored);
      }

      for (const line of linesByParty.get(party.id) ?? []) {
        if (Number(line.settled) === 1) continue;
        const date = String(line.date ?? "");
        if (openingDate !== null && date < openingDate) continue;
        const signed = new Decimal(Number(line.debit ?? 0)).minus(
          new Decimal(Number(line.credit ?? 0)),
        );
        if (!from) {
          addPeriod(signed);
        } else if (date < from) {
          opening = opening.plus(signed);
        } else if (!to || date <= to) {
          addPeriod(signed);
        }
      }

      const balance = opening.plus(period.debit).minus(period.credit);
      const side: PartyBalanceSide = balance.isZero()
        ? "ZERO"
        : balance.isNegative()
          ? "PAYABLE"
          : "RECEIVABLE";
      const accountId =
        side === "ZERO"
          ? 0
          : side === "PAYABLE"
            ? payableId
            : party.party_type === "SUPPLIER"
              ? advanceToSuppliersId
              : receivableId;
      return {
        partyId: party.id,
        accountId,
        code: party.code,
        name: party.name,
        partyType: party.party_type,
        isActive: party.is_active,
        opening: toStorage(opening),
        debit: toStorage(period.debit),
        credit: toStorage(period.credit),
        balance: toStorage(balance),
        side,
        advance:
          (party.party_type === "CUSTOMER" && side === "PAYABLE") ||
          (party.party_type === "SUPPLIER" && side === "RECEIVABLE"),
      };
    });
  }

  /**
   * Every active party's full ledger in one report: per party the entries and
   * closing balance, plus the grand total of all closing balances. Reuses
   * partyLedger() so the figures match the single-party report exactly. With
   * `showOpening` (off by default) the synthetic opening row is dropped and
   * balances are recomputed from zero, so the report shows period activity
   * only.
   */
  async allPartyLedgers(
    from?: string,
    to?: string,
    opts: { showOpening?: boolean; partyType?: PartyType } = {},
  ): Promise<AllPartyLedgersResult> {
    const parties = await this.parties.list(this.companyId, {
      activeOnly: true,
      type: opts.partyType,
    });
    const result: PartyLedgerWithBalance[] = [];
    let grandTotal = new Decimal(0);
    for (const party of parties) {
      const ledger = await this.partyLedger(party.id, from, to);
      const entries =
        opts.showOpening === true
          ? ledger
          : ledger.filter((entry) => entry.voucherType !== "OPENING");
      // Parties with nothing on their ledger carry no information here.
      if (entries.length === 0) continue;
      if (opts.showOpening !== true) {
        let balance = new Decimal(0);
        for (const entry of entries) {
          if (!entry.settled && !entry.beforeOpening) {
            balance = balance
              .plus(new Decimal(entry.debit))
              .minus(new Decimal(entry.credit));
          }
          entry.balance = toStorage(balance);
        }
      }
      const last = entries[entries.length - 1];
      if (!last) continue;
      const closing = new Decimal(last.balance);
      grandTotal = grandTotal.plus(closing);
      result.push({
        partyId: party.id,
        code: party.code,
        name: party.name,
        partyType: party.party_type,
        entries,
        closingBalance: toStorage(closing),
      });
    }
    return { parties: result, grandTotal: toStorage(grandTotal) };
  }

  /**
   * What every party bought: one row per product they appear on across all
   * their confirmed sale invoices, with the party's total spend and the grand
   * total. Repeated purchases of the same product collapse into one summed row.
   * Sales returns are netted in: they reduce the same party/product row, so a
   * product can carry a negative value when more came back than went out.
   */
  async partyProductSales(from?: string, to?: string): Promise<PartyProductSalesResult> {
    const salesParams: Array<string | number> = [this.companyId];
    let salesSql = `
      SELECT si.customer_id AS party_id, sii.item_id AS item_id,
             sii.line_total AS value
      FROM sales_invoice_items sii
      JOIN sales_invoices si ON si.id = sii.invoice_id
      WHERE si.company_id = ? AND si.status = 'CONFIRMED'`;
    if (from) {
      salesSql += " AND si.invoice_date >= ?";
      salesParams.push(from);
    }
    if (to) {
      salesSql += " AND si.invoice_date <= ?";
      salesParams.push(to);
    }

    // A return gives value back, so it enters the union negated.
    const returnParams: Array<string | number> = [this.companyId];
    let returnSql = `
      SELECT sr.party_id AS party_id, sri.item_id AS item_id,
             -sri.line_total AS value
      FROM sales_return_items sri
      JOIN sales_returns sr ON sr.id = sri.return_id
      WHERE sr.company_id = ?`;
    if (from) {
      returnSql += " AND sr.return_date >= ?";
      returnParams.push(from);
    }
    if (to) {
      returnSql += " AND sr.return_date <= ?";
      returnParams.push(to);
    }

    const sql = `
      SELECT p.id AS party_id, p.code AS party_code, p.name AS party_name,
             i.id AS item_id, i.item_name,
             SUM(lines.value) AS value
      FROM (${salesSql} UNION ALL ${returnSql}) lines
      JOIN parties p ON p.id = lines.party_id
      JOIN items i ON i.id = lines.item_id
      GROUP BY p.id, i.id ORDER BY p.name, p.code, i.item_name`;
    const rows = await this.db.all<Row>(sql, [...salesParams, ...returnParams]);

    const parties = new Map<number, PartyProductSalesParty>();
    let grandTotal = new Decimal(0);
    for (const row of rows) {
      const partyId = Number(row.party_id);
      let party = parties.get(partyId);
      if (!party) {
        party = {
          partyId,
          code: String(row.party_code ?? ""),
          name: String(row.party_name ?? ""),
          products: [],
          total: 0,
        };
        parties.set(partyId, party);
      }
      const value = new Decimal(Number(row.value ?? 0));
      party.products.push({
        itemId: Number(row.item_id),
        itemName: String(row.item_name ?? ""),
        value: toStorage(value),
      });
      party.total = toStorage(new Decimal(party.total).plus(value));
      grandTotal = grandTotal.plus(value);
    }
    return { parties: [...parties.values()], grandTotal: toStorage(grandTotal) };
  }

  /**
   * What every party supplied: one row per product across all their confirmed
   * purchase invoices, with the party's total spend and the grand total. The
   * mirror of partyProductSales() for the buying side. Purchase returns are
   * netted in: they reduce the same party/product row, so a product can carry a
   * negative value when more came back than went in.
   */
  async partyProductPurchases(from?: string, to?: string): Promise<PartyProductSalesResult> {
    const purchaseParams: Array<string | number> = [this.companyId];
    let purchaseSql = `
      SELECT pi.supplier_id AS party_id, pii.item_id AS item_id,
             pii.line_total AS value
      FROM purchase_invoice_items pii
      JOIN purchase_invoices pi ON pi.id = pii.invoice_id
      WHERE pi.company_id = ? AND pi.status = 'CONFIRMED'`;
    if (from) {
      purchaseSql += " AND pi.invoice_date >= ?";
      purchaseParams.push(from);
    }
    if (to) {
      purchaseSql += " AND pi.invoice_date <= ?";
      purchaseParams.push(to);
    }

    // A return gives value back, so it enters the union negated.
    const returnParams: Array<string | number> = [this.companyId];
    let returnSql = `
      SELECT pr.party_id AS party_id, pri.item_id AS item_id,
             -pri.line_total AS value
      FROM purchase_return_items pri
      JOIN purchase_returns pr ON pr.id = pri.return_id
      WHERE pr.company_id = ?`;
    if (from) {
      returnSql += " AND pr.return_date >= ?";
      returnParams.push(from);
    }
    if (to) {
      returnSql += " AND pr.return_date <= ?";
      returnParams.push(to);
    }

    const sql = `
      SELECT p.id AS party_id, p.code AS party_code, p.name AS party_name,
             i.id AS item_id, i.item_name,
             SUM(lines.value) AS value
      FROM (${purchaseSql} UNION ALL ${returnSql}) lines
      JOIN parties p ON p.id = lines.party_id
      JOIN items i ON i.id = lines.item_id
      GROUP BY p.id, i.id ORDER BY p.name, p.code, i.item_name`;
    const rows = await this.db.all<Row>(sql, [...purchaseParams, ...returnParams]);

    const parties = new Map<number, PartyProductSalesParty>();
    let grandTotal = new Decimal(0);
    for (const row of rows) {
      const partyId = Number(row.party_id);
      let party = parties.get(partyId);
      if (!party) {
        party = {
          partyId,
          code: String(row.party_code ?? ""),
          name: String(row.party_name ?? ""),
          products: [],
          total: 0,
        };
        parties.set(partyId, party);
      }
      const value = new Decimal(Number(row.value ?? 0));
      party.products.push({
        itemId: Number(row.item_id),
        itemName: String(row.item_name ?? ""),
        value: toStorage(value),
      });
      party.total = toStorage(new Decimal(party.total).plus(value));
      grandTotal = grandTotal.plus(value);
    }
    return { parties: [...parties.values()], grandTotal: toStorage(grandTotal) };
  }

  /**
   * Manual journal vouchers (JV-) for a period, summed per account head: the
   * total debited to each head (money sent to it), the total credited (money
   * received from it) and how many vouchers touched it. Postings to a heading
   * and to its children stay separate rows, so nothing is counted twice.
   *
   * Only manual vouchers are included. Expenses, banking, assets and the
   * month-end stock corrections also post `JOURNAL`-type entries, but each is
   * its own document with its own report; `source_table = 'journal_entries'`
   * (a manual voucher pointing at itself) is the discriminator.
   */
  async journalVoucherReport(
    from?: string,
    to?: string,
  ): Promise<JournalVoucherReportResult> {
    const accounts = await new AccountRepository(this.db).listForCompany(
      this.companyId,
      false,
    );
    const byId = new Map(accounts.map((account) => [account.id, account]));
    const displayCodes = assignDisplayCodes(
      accounts.map((account) => ({
        id: account.id,
        parentAccountId: account.parent_account_id ?? null,
        accountCode: account.account_code,
        isActive: account.is_active === 1,
      })),
    );
    const levelOf = (accountId: number): number => {
      let level = 1;
      const seen = new Set<number>([accountId]);
      let current = byId.get(accountId);
      while (
        current?.parent_account_id != null &&
        byId.has(current.parent_account_id) &&
        !seen.has(current.parent_account_id)
      ) {
        seen.add(current.parent_account_id);
        level += 1;
        current = byId.get(current.parent_account_id);
      }
      return level;
    };

    const where = [
      "je.company_id = ?",
      "je.voucher_type = 'JOURNAL'",
      "je.source_table = 'journal_entries'",
      "je.is_posted = 1",
    ];
    const params: Array<string | number> = [this.companyId];
    if (from) {
      where.push("je.entry_date >= ?");
      params.push(from);
    }
    if (to) {
      where.push("je.entry_date <= ?");
      params.push(to);
    }
    const scope = where.join(" AND ");

    const lines = await this.db.all<{
      account_id: number;
      debit: number;
      credit: number;
      voucher_count: number;
    }>(
      `SELECT jel.account_id,
              COALESCE(SUM(jel.debit), 0) AS debit,
              COALESCE(SUM(jel.credit), 0) AS credit,
              COUNT(DISTINCT je.id) AS voucher_count
         FROM journal_entry_lines jel
         JOIN journal_entries je ON je.id = jel.journal_entry_id
        WHERE ${scope}
        GROUP BY jel.account_id`,
      params,
    );
    const counted = await this.db.get<{ voucher_count: number }>(
      `SELECT COUNT(DISTINCT je.id) AS voucher_count
         FROM journal_entries je
        WHERE ${scope}`,
      params,
    );

    const rows = lines
      .map((line): JournalVoucherHeadRow | null => {
        const account = byId.get(line.account_id);
        if (!account) return null;
        const debit = toStorage(round2(Number(line.debit)));
        const credit = toStorage(round2(Number(line.credit)));
        return {
          accountId: account.id,
          accountCode: account.account_code,
          displayCode: displayCodes.get(account.id) ?? account.account_code,
          name: account.account_name,
          accountType: account.account_type,
          level: levelOf(account.id),
          parentAccountId: account.parent_account_id ?? null,
          debit,
          credit,
          total: toStorage(round2(debit + credit)),
          voucherCount: Number(line.voucher_count),
        };
      })
      .filter((row): row is JournalVoucherHeadRow => row !== null)
      .sort((a, b) => compareAccountCode(a.accountCode, b.accountCode));

    const totalDebit = toStorage(round2(rows.reduce((sum, row) => sum + row.debit, 0)));
    const totalCredit = toStorage(round2(rows.reduce((sum, row) => sum + row.credit, 0)));
    return {
      from: from ?? null,
      to: to ?? null,
      rows,
      totalDebit,
      totalCredit,
      total: toStorage(round2(totalDebit + totalCredit)),
      voucherCount: Number(counted?.voucher_count ?? 0),
    };
  }

  /**
   * Cash book: every posted movement on the cash accounts — Cash in Hand and
   * every cash account beneath it (head office, mills, any added later), on one
   * date-ordered running balance. Bank accounts are not cash and stay out.
   */
  async cashBook(from?: string, to?: string): Promise<LedgerEntry[]> {
    const accountIds = await this.cashAccountIds();
    if (accountIds.length === 0) return [];
    const marks = accountIds.map(() => "?").join(", ");
    let sql = `
      SELECT je.entry_date AS date, je.voucher_number, je.voucher_type,
             COALESCE(jel.description, je.narration) AS description,
             jel.debit, jel.credit
      FROM journal_entry_lines jel
      JOIN journal_entries je ON je.id = jel.journal_entry_id
      WHERE jel.account_id IN (${marks}) AND je.is_posted = 1`;
    const params: Array<string | number> = [...accountIds];
    if (from) {
      sql += " AND je.entry_date >= ?";
      params.push(from);
    }
    if (to) {
      sql += " AND je.entry_date <= ?";
      params.push(to);
    }
    sql += " ORDER BY je.entry_date, je.id, jel.id";
    return this.withRunningBalance(await this.db.all<Row>(sql, params));
  }

  /** Cash in Hand plus every cash account nested under it, at any depth. */
  private async cashAccountIds(): Promise<number[]> {
    return (await this.moneyAccountIds()).cash;
  }

  /**
   * Every account money physically passes through: the Cash in Hand tree,
   * the imported Cash at Head Office / Mills accounts (1581*), and the bank
   * tree. Bank is kept apart so the cash book can stay cash-only.
   */
  private async moneyAccountIds(): Promise<{ cash: number[]; bank: number[] }> {
    const accounts = await new AccountRepository(this.db).listForCompany(this.companyId, false);
    const byId = new Map(accounts.map((account) => [account.id, account]));
    const childrenByParent = new Map<number, number[]>();
    for (const account of accounts) {
      const parentId = account.parent_account_id;
      if (parentId == null || !byId.has(parentId)) continue;
      childrenByParent.set(parentId, [...(childrenByParent.get(parentId) ?? []), account.id]);
    }
    const collect = (roots: AccountRow[]): number[] => {
      const ids: number[] = [];
      const push = (id: number): void => {
        // Guard a mis-parented cycle rather than recursing forever.
        if (ids.includes(id)) return;
        ids.push(id);
        for (const child of childrenByParent.get(id) ?? []) push(child);
      };
      for (const root of roots) push(root.id);
      return ids;
    };
    const cashRoots = accounts.filter(
      (account) =>
        account.account_code === SystemAccountCodes.CASH_IN_HAND ||
        account.account_code.startsWith("1581"),
    );
    const bankRoots = accounts.filter(
      (account) => account.account_code === SystemAccountCodes.BANK_ACCOUNTS,
    );
    return { cash: collect(cashRoots), bank: collect(bankRoots) };
  }

  /**
   * Customer recovery: every receipt from a customer in the period, grouped by
   * customer with a subtotal, plus the grand total and its CASH/BANK/CHEQUE
   * split. Only recorded receipts count — a cash/bank/cheque sale settled at
   * invoice creation is not a receipt.
   */
  async customerRecovery(from?: string, to?: string): Promise<CustomerRecoveryResult> {
    let sql = `
      SELECT r.id AS receipt_id, r.voucher_number, r.receipt_date,
             r.payment_method, r.amount, r.notes,
             p.id AS party_id, p.code AS party_code, p.name AS party_name
      FROM receipts r
      JOIN parties p ON p.id = r.party_id
      WHERE r.company_id = ?`;
    const params: Array<string | number> = [this.companyId];
    if (from) {
      sql += " AND r.receipt_date >= ?";
      params.push(from);
    }
    if (to) {
      sql += " AND r.receipt_date <= ?";
      params.push(to);
    }
    sql += " ORDER BY p.name, p.code, r.receipt_date, r.id";

    const rows = await this.db.all<Row>(sql, params);
    const parties = new Map<number, CustomerRecoveryParty>();
    const byMethod: Record<RecoveryMethod, Decimal> = {
      CASH: new Decimal(0),
      BANK: new Decimal(0),
      CHEQUE: new Decimal(0),
    };
    let total = new Decimal(0);
    let receiptCount = 0;

    for (const row of rows) {
      const partyId = Number(row.party_id);
      let party = parties.get(partyId);
      if (!party) {
        party = {
          partyId,
          code: String(row.party_code ?? ""),
          name: String(row.party_name ?? ""),
          receipts: [],
          total: 0,
        };
        parties.set(partyId, party);
      }
      const amount = new Decimal(Number(row.amount ?? 0));
      const method = String(row.payment_method) as RecoveryMethod;
      party.receipts.push({
        receiptId: Number(row.receipt_id),
        voucherNumber: String(row.voucher_number ?? ""),
        receiptDate: String(row.receipt_date ?? ""),
        paymentMethod: method,
        amount: toStorage(amount),
        notes: row.notes == null ? null : String(row.notes),
      });
      party.total = toStorage(new Decimal(party.total).plus(amount));
      byMethod[method] = byMethod[method].plus(amount);
      total = total.plus(amount);
      receiptCount += 1;
    }

    return {
      from: from ?? null,
      to: to ?? null,
      parties: [...parties.values()],
      total: toStorage(total),
      byMethod: {
        CASH: toStorage(byMethod.CASH),
        BANK: toStorage(byMethod.BANK),
        CHEQUE: toStorage(byMethod.CHEQUE),
      },
      receiptCount,
    };
  }

  /**
   * Expenses for a period: every expense account with movement in it, at the
   * exact figures the trial balance carries (debit − credit for the period,
   * display codes included), so the report always ties back to the TB's
   * Expenses section. Zero-movement accounts are left out, matching the
   * printed report; the total is the sum of what is listed.
   *
   * Cost of Goods Sold is not printed as one lump: it is broken out by where
   * the cost came from (finished goods sold, materials consumed, an inventory
   * Cost of Goods Sold is valued the way the printed P&L note 21 values it:
   * materials consumed by the production and packing orders, not the periodic
   * book COGS. The two material rows stand in for those accounts; every cash
   * payment to a supplier in the period is listed too, one line per payment,
   * and counts in the total.
   *
   * Each row also carries its period movement split into the twelve calendar
   * months of the report year — the monthly columns of the printed expense
   * chart. The year is the period's own year; with no dates it is the year of
   * the latest posted entry, so a report of everything still prints columns.
   */
  async expenseReport(from?: string, to?: string): Promise<ExpenseReportResult> {
    const tbRows = await this.accounting.getTrialBalance(this.companyId, {
      from: from ?? null,
      to: to ?? null,
    });
    const year = await this.expenseReportYear(from, to);
    const monthlyByAccount = await this.expenseMonthlyMovement(year, from, to);
    const cost = await this.costOfRevenue(tbRows, from ?? null, to ?? null);

    const depthById = new Map<number, number>();
    const byId = new Map(tbRows.map((row) => [row.accountId, row]));
    const depthOf = (accountId: number): number => {
      const cached = depthById.get(accountId);
      if (cached != null) return cached;
      let depth = 1;
      const seen = new Set<number>();
      let cursor = byId.get(accountId);
      while (cursor?.parentAccountId != null && byId.has(cursor.parentAccountId)) {
        if (seen.has(cursor.accountId)) break;
        seen.add(cursor.accountId);
        depth += 1;
        cursor = byId.get(cursor.parentAccountId);
      }
      depthById.set(accountId, depth);
      return depth;
    };

    // Own movement of every expense account with activity. Headings are summed
    // from these, so a level never counts its children twice.
    const own = new Map<
      number,
      { amount: number; monthly: number[]; debit: number; credit: number }
    >();
    for (const row of tbRows) {
      if (row.accountType !== "EXPENSE") continue;
      // The material accounts are printed as consumed-by-order rows below.
      if (cost.materialAccounts.has(row.accountId)) continue;
      const monthly = monthlyByAccount.get(row.accountId) ?? new Array(12).fill(0);
      const amount = toStorage(new Decimal(row.debit).minus(row.credit));
      // An account can close the period at zero and still have spent money in
      // a month (a refund wiped it out), so either stale is reason to list it.
      if (amount === 0 && !monthly.some((value: number) => value !== 0)) continue;
      own.set(row.accountId, { amount, monthly, debit: row.debit, credit: row.credit });
    }

    // Include every expense ancestor of an active account so the tree prints
    // its headings even when a heading has no postings of its own.
    const rowIds = new Set(own.keys());
    for (const id of [...own.keys()]) {
      let cursor = byId.get(id)?.parentAccountId ?? null;
      const seen = new Set<number>();
      while (cursor != null && byId.has(cursor) && !seen.has(cursor)) {
        seen.add(cursor);
        const parent = byId.get(cursor)!;
        if (parent.accountType !== "EXPENSE") break;
        rowIds.add(cursor);
        cursor = parent.parentAccountId;
      }
    }

    // Subtotals: each active account's movement lands on itself and every
    // expense ancestor, so a heading row already holds its whole branch.
    const totals = new Map<
      number,
      { amount: number; monthly: number[]; debit: number; credit: number }
    >();
    const headings = new Set<number>();
    for (const [id, values] of own) {
      let cursor: number | null = id;
      let first = true;
      const seen = new Set<number>();
      while (cursor != null && byId.has(cursor) && !seen.has(cursor)) {
        seen.add(cursor);
        const account: TrialBalanceRow = byId.get(cursor)!;
        if (account.accountType !== "EXPENSE") break;
        if (!first) headings.add(cursor);
        first = false;
        const sum = totals.get(cursor) ?? {
          amount: 0,
          monthly: new Array(12).fill(0),
          debit: 0,
          credit: 0,
        };
        sum.amount = toStorage(round2(sum.amount + values.amount));
        sum.debit = toStorage(round2(sum.debit + values.debit));
        sum.credit = toStorage(round2(sum.credit + values.credit));
        for (let index = 0; index < 12; index += 1) {
          sum.monthly[index] = toStorage(
            round2(sum.monthly[index] + (values.monthly[index] ?? 0)),
          );
        }
        totals.set(cursor, sum);
        cursor = account.parentAccountId;
      }
    }

    const accountRows: ExpenseReportRow[] = [...rowIds].map((id) => {
      const row = byId.get(id)!;
      const sum = totals.get(id) ?? { amount: 0, monthly: new Array(12).fill(0), debit: 0, credit: 0 };
      return {
        key: `account-${id}`,
        accountId: id,
        kind: "ACCOUNT" as const,
        code: row.displayCode || row.accountCode,
        accountCode: row.accountCode,
        name: row.accountName,
        level: depthOf(id),
        amount: toStorage(sum.amount),
        monthly: sum.monthly.map((value) => toStorage(value)),
        debit: toStorage(sum.debit),
        credit: toStorage(sum.credit),
        parentAccountId: row.parentAccountId,
        isHeading: headings.has(id),
      };
    });

    const cogsRows: ExpenseReportRow[] = [];
    if (cost.materialAccounts.size > 0) {
      const monthly = await this.orderConsumptionByMonth(year, from ?? null, to ?? null);
      const materialRow = (
        key: string,
        code: string,
        name: string,
        amount: number,
        monthlyValues: number[],
      ): ExpenseReportRow => ({
        key,
        accountId: 0,
        kind: "COGS",
        code,
        accountCode: code,
        name,
        level: 1,
        amount,
        monthly: monthlyValues,
        debit: toStorage(Decimal.max(amount, 0)),
        credit: toStorage(Decimal.max(-amount, 0)),
        parentAccountId: null,
        isHeading: false,
      });
      cogsRows.push(
        materialRow(
          "cogs-raw-materials",
          "5002",
          "Raw materials consumed (orders)",
          cost.consumption.rawMaterials,
          monthly.raw,
        ),
        materialRow(
          "cogs-packing-materials",
          "5001",
          "Packing materials consumed (orders)",
          cost.consumption.packingMaterials,
          monthly.packing,
        ),
      );
    }
    const rows = [...accountRows, ...cogsRows].sort((a, b) => compareAccountCode(a.code, b.code));

    // Own movement only: a heading's figure is already its branch's subtotal,
    // so adding both would double the branch.
    const ownValues = [...own.values()];
    const total = [...ownValues.map((value) => value.amount), ...cogsRows.map((row) => row.amount)].reduce(
      (sum, amount) => sum.plus(amount),
      new Decimal(0),
    );
    const monthTotals = EXPENSE_REPORT_MONTHS.map((_, index) =>
      toStorage(
        ownValues.reduce((sum, value) => sum + (value.monthly[index] ?? 0), 0) +
          cogsRows.reduce((sum, row) => sum + (row.monthly[index] ?? 0), 0),
      ),
    );

    const partyPayments = await this.partyPaymentRows(from, to);
    const reconciliation = await this.cashReconciliation(from, to);

    return {
      from: from ?? null,
      to: to ?? null,
      year,
      months: EXPENSE_REPORT_MONTHS,
      rows,
      total: toStorage(total),
      monthTotals,
      count: own.size + cogsRows.length,
      partyPayments,
      partyPaymentsTotal: toStorage(
        partyPayments.reduce((sum, payment) => sum.plus(payment.amount), new Decimal(0)),
      ),
      reconciliation,
    };
  }

  /**
   * Every party paid in the period — suppliers and customers alike. One
   * journal entry is one voucher; its party is the line's tag, else the
   * purchase invoice's supplier, else the expense/payment/receipt party.
   *
   * A manual voucher that was reversed is netted against its reversal (the
   * reversal's reference is the original's voucher number), so a reversed
   * payment disappears from the party's total instead of being counted out
   * while the money that came back is ignored as an inflow.
   */
  private async partyPaymentRows(
    from?: string | null,
    to?: string | null,
  ): Promise<ExpensePartyPayment[]> {
    const money = await this.moneyAccountIds();
    const ids = [...new Set([...money.cash, ...money.bank])];
    if (ids.length === 0) return [];
    const marks = ids.map(() => "?").join(", ");
    const rows = await this.db.all<{
      id: number;
      voucher_number: string;
      entry_date: string;
      reference_no: string | null;
      is_manual: number;
      party_id: number | null;
      amount: number;
    }>(
      `SELECT je.id, je.voucher_number, je.entry_date, je.reference_no,
              CASE WHEN je.voucher_type = 'JOURNAL' AND je.source_table = 'journal_entries'
                   THEN 1 ELSE 0 END AS is_manual,
              COALESCE(
                (SELECT l.party_id FROM journal_entry_lines l
                  WHERE l.journal_entry_id = je.id AND l.party_id IS NOT NULL LIMIT 1),
                (SELECT pi.supplier_id FROM purchase_invoices pi
                  WHERE je.source_table = 'purchase_invoices' AND pi.id = je.source_id),
                (SELECT pay.party_id FROM payments pay
                  WHERE je.source_table = 'payments' AND pay.id = je.source_id),
                (SELECT r.party_id FROM receipts r
                  WHERE je.source_table = 'receipts' AND r.id = je.source_id)
              ) AS party_id,
              ROUND(SUM(jel.credit - jel.debit), 2) AS amount
         FROM journal_entries je
         JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
        WHERE je.company_id = ? AND je.is_posted = 1
          AND jel.account_id IN (${marks})
          AND (? IS NULL OR je.entry_date >= ?)
          AND (? IS NULL OR je.entry_date <= ?)
        GROUP BY je.id
        ORDER BY je.entry_date, je.voucher_number`,
      [this.companyId, ...ids, from ?? null, from ?? null, to ?? null, to ?? null],
    );
    if (rows.length === 0) return [];

    // Match each reversal to the manual voucher it points at, then fold its
    // (negative) cash movement into that original. Both must fall inside the
    // reported period: a reversal dated after it leaves the original showing,
    // which is how the ledger read at that time.
    const manualByVoucher = new Map(
      rows
        .filter((row) => Number(row.is_manual) === 1)
        .map((row) => [String(row.voucher_number), row]),
    );
    const reversalIds = new Set<number>();
    const reversedByOriginal = new Map<number, number>();
    for (const row of rows) {
      if (Number(row.is_manual) !== 1 || !row.reference_no) continue;
      const original = manualByVoucher.get(String(row.reference_no));
      if (!original || original.id === row.id) continue;
      reversalIds.add(row.id);
      reversedByOriginal.set(
        original.id,
        (reversedByOriginal.get(original.id) ?? 0) + Number(row.amount ?? 0),
      );
    }

    const partyIds = [...new Set(rows.map((row) => row.party_id).filter((id): id is number => id != null))];
    const parties = new Map<number, { name: string; type: PartyType }>();
    if (partyIds.length > 0) {
      const marksParty = partyIds.map(() => "?").join(", ");
      const found = await this.db.all<{ id: number; name: string; party_type: PartyType }>(
        `SELECT id, name, party_type FROM parties WHERE id IN (${marksParty})`,
        partyIds,
      );
      for (const party of found) parties.set(party.id, { name: party.name, type: party.party_type });
    }

    const byParty = new Map<number | null, ExpensePartyPayment>();
    for (const row of rows) {
      if (reversalIds.has(row.id)) continue;
      // A reversal can only reduce the payment it opposes; a fully reversed
      // voucher nets to zero and drops out of the list altogether.
      const amount = round2(
        Number(row.amount ?? 0) + (reversedByOriginal.get(row.id) ?? 0),
      ).toNumber();
      if (amount <= 0.004) continue;
      const id = row.party_id ?? null;
      const party = id == null ? null : parties.get(id);
      const entry = byParty.get(id) ?? {
        partyId: id,
        name: party?.name ?? (id == null ? "Unassigned" : `Party #${id}`),
        partyType: party?.type ?? null,
        amount: 0,
        vouchers: [],
      };
      entry.amount = toStorage(round2(entry.amount + amount));
      entry.vouchers.push(String(row.voucher_number ?? ""));
      byParty.set(id, entry);
    }
    return [...byParty.values()].sort((a, b) => b.amount - a.amount);
  }

  /**
   * Cash and bank movement in the period, grouped by what caused it. This is
   * the bridge between the expense report and the cash book: the same journal
   * lines, split by source instead of by expense head.
   */
  private async cashReconciliation(
    from?: string | null,
    to?: string | null,
  ): Promise<ExpenseReconciliation> {
    const money = await this.moneyAccountIds();
    const ids = [...new Set([...money.cash, ...money.bank])];
    if (ids.length === 0) {
      return { outTotal: 0, inTotal: 0, cashOut: 0, bankOut: 0, lines: [] };
    }
    const marks = ids.map(() => "?").join(", ");
    const cashMarks = money.cash.length > 0 ? money.cash.map(() => "?").join(", ") : "NULL";
    const rows = await this.db.all<{
      source: string;
      out_total: number;
      in_total: number;
      cash_out: number;
    }>(
      `SELECT COALESCE(NULLIF(je.source_table, ''), je.voucher_type) AS source,
              ROUND(SUM(CASE WHEN jel.credit > jel.debit
                             THEN jel.credit - jel.debit ELSE 0 END), 2) AS out_total,
              ROUND(SUM(CASE WHEN jel.debit > jel.credit
                             THEN jel.debit - jel.credit ELSE 0 END), 2) AS in_total,
              ROUND(SUM(CASE WHEN jel.credit > jel.debit
                              AND jel.account_id IN (${cashMarks})
                             THEN jel.credit - jel.debit ELSE 0 END), 2) AS cash_out
         FROM journal_entry_lines jel
         JOIN journal_entries je ON je.id = jel.journal_entry_id
        WHERE je.company_id = ? AND je.is_posted = 1
          AND jel.account_id IN (${marks})
          AND (? IS NULL OR je.entry_date >= ?)
          AND (? IS NULL OR je.entry_date <= ?)
        GROUP BY source
        ORDER BY out_total DESC`,
      [
        ...money.cash,
        this.companyId,
        ...ids,
        from ?? null,
        from ?? null,
        to ?? null,
        to ?? null,
      ],
    );

    const label = (source: string): string => {
      switch (source) {
        case "expenses":
          return "Expense vouchers";
        case "purchase_invoices":
          return "Purchases paid at invoice";
        case "payments":
        case "PAYMENT":
          return "Payment vouchers";
        case "receipts":
        case "RECEIPT":
          return "Receipts (money in)";
        case "journal_entries":
        case "JOURNAL":
          return "Journal vouchers";
        default:
          return source;
      }
    };

    const lines = rows
      .map((row) => ({
        source: row.source,
        label: label(row.source),
        amount: toStorage(round2(Number(row.out_total ?? 0))),
      }))
      .filter((line) => line.amount !== 0);
    return {
      outTotal: toStorage(rows.reduce((sum, row) => sum + Number(row.out_total ?? 0), 0)),
      inTotal: toStorage(rows.reduce((sum, row) => sum + Number(row.in_total ?? 0), 0)),
      cashOut: toStorage(rows.reduce((sum, row) => sum + Number(row.cash_out ?? 0), 0)),
      bankOut: toStorage(rows.reduce((sum, row) => sum + Number(row.out_total ?? 0) - Number(row.cash_out ?? 0), 0)),
      lines,
    };
  }

  /**
   * The calendar year the expense chart's columns belong to: the period's own
   * year, else the year of the latest posted entry, else today. Reading the
   * latest entry (rather than the clock) keeps a no-date report stable.
   */
  private async expenseReportYear(from?: string | null, to?: string | null): Promise<number> {
    const reference = to || from;
    if (reference) {
      const parsed = Number(reference.slice(0, 4));
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    }
    const row = await this.db.get<{ latest: string | null }>(
      `SELECT MAX(entry_date) AS latest
         FROM journal_entries
        WHERE company_id = ? AND is_posted = 1`,
      [this.companyId],
    );
    const latest = row?.latest ? Number(String(row.latest).slice(0, 4)) : NaN;
    return Number.isInteger(latest) && latest > 0 ? latest : new Date().getFullYear();
  }

  /**
   * Every account's posted period movement inside each month of `year`, as
   * debit − credit. Same ``is_posted`` / date rules as the trial balance, so a
   * month column is just that slice of the row's `debit`/`credit`.
   */
  private async expenseMonthlyMovement(
    year: number,
    from?: string | null,
    to?: string | null,
  ): Promise<Map<number, number[]>> {
    const rows = await this.db.all<{ account_id: number; month: number; amount: number }>(
      `SELECT jel.account_id,
              CAST(strftime('%m', je.entry_date) AS INTEGER) - 1 AS month,
              ROUND(SUM(jel.debit - jel.credit), 2) AS amount
         FROM journal_entry_lines jel
         JOIN journal_entries je ON je.id = jel.journal_entry_id
        WHERE je.company_id = ? AND je.is_posted = 1
          AND strftime('%Y', je.entry_date) = ?
          AND (? IS NULL OR date(je.entry_date) >= date(?))
          AND (? IS NULL OR date(je.entry_date) <= date(?))
        GROUP BY jel.account_id, month`,
      [this.companyId, String(year), from ?? null, from ?? null, to ?? null, to ?? null],
    );
    const monthly = new Map<number, number[]>();
    for (const row of rows) {
      const buckets = monthly.get(row.account_id) ?? new Array(12).fill(0);
      const index = Number(row.month);
      if (index < 0 || index > 11) continue;
      buckets[index] = toStorage(round2(buckets[index] + Number(row.amount ?? 0)));
      monthly.set(row.account_id, buckets);
    }
    return monthly;
  }

  private withRunningBalance(
    rows: Row[],
    opts: { openingDate?: string | null } = {},
  ): LedgerEntry[] {
    let balance = new Decimal(0);
    const openingDate = opts.openingDate ?? null;
    return rows.map((row) => {
      const debit = new Decimal(Number(row.debit ?? 0));
      const credit = new Decimal(Number(row.credit ?? 0));
      const settled = Number(row.settled ?? 0) === 1;
      const beforeOpening =
        openingDate !== null && String(row.date ?? "") < openingDate;
      // A settled invoice line (cash/bank/cheque) is informational only: it
      // must not move the running balance, which tracks what the party owes.
      // A line dated before the party's opening is likewise already reflected
      // in its opening balance.
      if (!settled && !beforeOpening) balance = balance.plus(debit).minus(credit);
      return {
        date: String(row.date ?? ""),
        voucherNumber: String(row.voucher_number ?? ""),
        voucherType: String(row.voucher_type ?? ""),
        description: row.description == null ? null : String(row.description),
        notes: row.notes == null ? null : String(row.notes),
        debit: toStorage(debit),
        credit: toStorage(credit),
        balance: toStorage(balance),
        settled,
        ...(beforeOpening ? { beforeOpening: true } : {}),
      };
    });
  }

  /**
   * Memo lines printed under an inventory account: one per tag, then the gap
   * between the tag total (stock, per batch) and the account's GL balance.
   * `label` applies the caller's escaping and indentation.
   */
  private inventoryMemoCsv(
    row: TrialBalanceRow,
    label: (text: string) => string,
  ): string[] {
    const line = (name: string, value: number): string =>
      ["", label(name), "", "", "", "", "", value.toFixed(2), ""].join(",");
    // Finished goods report one figure: what the invoices sold.
    if (row.soldValue != null) {
      return [line("↳ Sold FG (per invoices)", row.soldValue)];
    }
    const lines: string[] = [];
    if (row.purchasedValue != null) {
      lines.push(line("↳ Purchases (invoices)", row.purchasedValue));
    }
    if (row.usedValue != null) {
      lines.push(line("↳ Consumed by orders", row.usedValue));
    }
    const tags = row.tagBreakdown ?? [];
    if (tags.length === 0) return lines;
    const stock = tags.reduce((total, tag) => total.plus(tag.value), new Decimal(0));
    return [
      ...lines,
      ...tags.map((tag) => line(`↳ ${tag.name}`, tag.value)),
      line("Difference (stock - GL)", toStorage(stock.minus(row.closingDebit))),
    ];
  }

  /** Informational material block appended after the trial-balance totals. */
  private materialSummaryCsvLines(
    materials: MaterialSummary,
    escape: (value: string) => string,
  ): string[] {
    const line = (label: string, value: number): string =>
      ["", escape(label), "", "", "", "", "", "", value.toFixed(2)].join(",");
    return [
      "",
      ["", escape("MATERIAL SUMMARY (INFORMATIONAL)"), ...Array(7).fill("")].join(","),
      line("Raw Material Purchase (invoices)", materials.rawPurchase),
      line("Packing Material Purchase (invoices)", materials.packingPurchase),
      line("Raw Material Consumed", materials.rawConsumed),
      line("Packing Material Consumed", materials.packingConsumed),
    ];
  }

  /** CSV lines for the "Unpriced items" breakdown under an inventory account. */
  private unpricedCsvRows(
    row: TrialBalanceRow,
    label: (text: string) => string,
  ): string[] {
    const items = row.unpricedItems ?? [];
    if (items.length === 0) return [];
    const line = (name: string, qty: number): string =>
      ["", label(`Unpriced items (${items.length})`), "", "", "", "", "", "", ""].join(",");
    const itemLine = (item: { name: string; quantity: number }): string =>
      ["", label(`  ${item.name}`), "", "", "", "", "", item.quantity.toFixed(2), ""].join(",");
    return [
      line("", items.length),
      ...items.map(itemLine),
    ];
  }

  /**
   * Trial balance rendered as CSV for download/export, including the opening,
   * period and closing columns an accountant expects.
   */
  async trialBalanceCsv(opts: DateRangeOptions = {}): Promise<string> {
    const { rows, totalDebit, totalCredit, materials } = await this.trialBalance(opts);
    const escape = csvEscape;
    const lines = [
      "Account Code,Account Name,Type,Opening Debit,Opening Credit,Debit,Credit,Closing Debit,Closing Credit",
    ];
    const hasMovement = (row: TrialBalanceRow): boolean =>
      row.openingDebit !== 0 ||
      row.openingCredit !== 0 ||
      row.debit !== 0 ||
      row.credit !== 0 ||
      row.closingDebit !== 0 ||
      row.closingCredit !== 0;
    for (const row of rows) {
      if (opts.showZero !== true && !hasMovement(row)) continue;
      lines.push(
        [
          escape(row.accountCode),
          escape(row.accountName),
          row.accountType,
          row.openingDebit.toFixed(2),
          row.openingCredit.toFixed(2),
          row.debit.toFixed(2),
          row.credit.toFixed(2),
          row.closingDebit.toFixed(2),
          row.closingCredit.toFixed(2),
        ].join(","),
      );
      if (opts.showUnpriced === true) {
        lines.push(...this.inventoryMemoCsv(row, (text) => escape(`  ${text}`)));
        lines.push(...this.unpricedCsvRows(row, (text) => escape(`  ${text}`)));
      } else {
        lines.push(...this.inventoryMemoCsv(row, (text) => escape(`  ${text}`)));
      }
    }
    lines.push(...this.materialSummaryCsvLines(materials, escape));
    lines.push(
      ["", "", "TOTAL", "", "", "", "", totalDebit.toFixed(2), totalCredit.toFixed(2)].join(
        ",",
      ),
    );
    return lines.join("\n");
  }

  /**
   * "Export all reports" ported from report_view._generate_all_report_html:
   * the four tab reports for one period, concatenated into a single CSV (the
   * web equivalent of the Python "one workbook" export). Every section is
   * produced by the same services the individual tabs use, so the numbers
   * cannot drift.
   */
  async exportAllCsv(
    opts: DateRangeOptions = {},
    plFace?: readonly PlFaceLine[],
    bsFace?: BsFace,
  ): Promise<string> {
    const from = opts.from ?? null;
    const to = opts.to ?? null;
    const periodLabel = `${formatDayMonthYear(from) || "start"} to ${formatDayMonthYear(to) || "today"}`;
    const lines: string[] = [
      `BOP Nutraceuticals ERP — all reports,${csvEscape(periodLabel)}`,
      "",
    ];

    // --- Trial balance -------------------------------------------------
    // Laid out like the CoA page: type sections in CoA order, sub-accounts
    // indented under their parent, and a closing subtotal per section.
    const { rows, totalDebit, totalCredit, materials } = await this.trialBalance(opts);
    lines.push(`Trial Balance (${csvEscape(periodLabel)})`);
    lines.push(
      "Account Code,Account Name,Type,Opening Debit,Opening Credit,Debit,Credit,Closing Debit,Closing Credit",
    );
    for (const section of layoutTrialBalance(rows)) {
      lines.push(
        [`${section.label.toUpperCase()} (${section.rows.length})`, ...Array(8).fill("")].join(","),
      );
      for (const row of section.rows) {
        lines.push(
          [
            csvEscape(row.displayCode),
            csvEscape(`${"  ".repeat(row.depth)}${row.accountName}`),
            row.accountType,
            row.openingDebit.toFixed(2),
            row.openingCredit.toFixed(2),
            row.debit.toFixed(2),
            row.credit.toFixed(2),
            row.closingDebit.toFixed(2),
            row.closingCredit.toFixed(2),
          ].join(","),
        );
        lines.push(
          ...this.inventoryMemoCsv(row, (text) =>
            csvEscape(`${"  ".repeat(row.depth + 1)}${text}`),
          ),
        );
        if (opts.showUnpriced === true) {
          lines.push(
            ...this.unpricedCsvRows(row, (text) =>
              csvEscape(`${"  ".repeat(row.depth + 1)}${text}`),
            ),
          );
        }
      }
      lines.push(
        [
          "",
          csvEscape(`Total ${section.label}`),
          ...Array(5).fill(""),
          section.closingDebit.toFixed(2),
          section.closingCredit.toFixed(2),
        ].join(","),
      );
    }
    lines.push(...this.materialSummaryCsvLines(materials, csvEscape));
    lines.push(
      ["", "", "TOTAL", "", "", "", "", totalDebit.toFixed(2), totalCredit.toFixed(2)].join(","),
    );
    lines.push("");

    // --- Profit & loss (period movement) -------------------------------
    lines.push(`Profit & Loss (${csvEscape(periodLabel)})`);
    if (plFace) {
      // The printed face the website shows, line for line.
      lines.push("Description,Amount,Dr/Cr,Note");
      for (const face of plFace) {
        lines.push(
          [
            csvEscape(`${"  ".repeat(face.depth ?? 0)}${face.label}`),
            face.noAmount ? "" : face.value.toFixed(2),
            face.noAmount ? "" : face.side,
            csvEscape(face.note ?? ""),
          ].join(","),
        );
      }
    } else {
      const pl = await this.profitAndLoss(opts);
      lines.push("Revenue,Dr/Cr,Expenses,Dr/Cr,Net Profit,Dr/Cr");
      lines.push(
        [
          pl.revenue.toFixed(2),
          "Cr",
          pl.expenses.toFixed(2),
          "Dr",
          pl.netProfit.toFixed(2),
          pl.netProfit >= 0 ? "Cr" : "Dr",
        ].join(","),
      );
    }
    lines.push("");

    // --- Balance sheet (position as at the period end) ------------------
    const bs = await this.balanceSheet(to);
    lines.push(`Balance Sheet (as at ${csvEscape(formatDayMonthYear(to) || "today")})`);
    if (bsFace) {
      // The classified two-column face the website shows, line for line.
      lines.push("Description,Amount,Dr/Cr,Note");
      for (const face of bsFaceLines(bsFace)) {
        lines.push(
          [
            csvEscape(face.label),
            face.noAmount ? "" : face.value.toFixed(2),
            face.noAmount ? "" : face.side,
            csvEscape(face.note ?? ""),
          ].join(","),
        );
      }
    } else {
      lines.push(
        "Assets,Dr/Cr,Liabilities,Dr/Cr,Equity (incl. net profit),Dr/Cr,Net Profit,Dr/Cr,Balanced",
      );
      lines.push(
        [
          bs.assets.toFixed(2),
          "Dr",
          bs.liabilities.toFixed(2),
          "Cr",
          bs.equity.toFixed(2),
          "Cr",
          bs.netProfit.toFixed(2),
          bs.netProfit >= 0 ? "Cr" : "Dr",
          bs.balanced ? "YES" : "NO",
        ].join(","),
      );
    }
    lines.push("");

    // --- Cash book -----------------------------------------------------
    const cash = await this.cashBook(from ?? undefined, to ?? undefined);
    lines.push(`Cash Book (${csvEscape(periodLabel)})`);
    lines.push("Date,Voucher,Type,Description,Debit,Credit,Balance,Dr/Cr");
    for (const entry of cash) {
      lines.push(
        [
          formatDayMonthYear(entry.date),
          csvEscape(entry.voucherNumber),
          csvEscape(entry.voucherType),
          csvEscape(entry.description ?? ""),
          entry.debit.toFixed(2),
          entry.credit.toFixed(2),
          entry.balance.toFixed(2),
          sideOf(entry.balance),
        ].join(","),
      );
    }
    return lines.join("\n");
  }
}
