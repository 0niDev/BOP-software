/**
 * Excel (.xlsx) rendering of the financial reports.
 *
 * The numbers come from ReportService / AccountingService — the very calls the
 * on-screen tabs and the CSV export use — so a workbook can never disagree with
 * the report it was printed from. Each report is its own downloadable workbook;
 * `all` puts the four period reports into one workbook (one sheet each), which
 * is the Excel counterpart of reportService.exportAllCsv().
 *
 * Layout mirrors the printed report: title block, frozen header row, money as
 * real numbers (so Excel can total them), and a totals/check row. Each report
 * has exactly one sheet builder, shared by the single-report workbook and the
 * combined one.
 */
import writeXlsxFile, { type Cell, type CellObject, type SheetData } from "write-excel-file/node";
import { AccountingService, type DateRangeOptions } from "./accountingService.js";
import { NotFoundError, ValidationError } from "../domain/errors.js";
import { formatDayMonthYear } from "../domain/dateValidation.js";
import { sideOf } from "../domain/money.js";
import type { ItemType, PartyType } from "../domain/enums.js";
import type { SqlDatabase } from "../db/types.js";
import { PartyRepository } from "../repositories/partyRepository.js";
import type { ItemListRow } from "../repositories/itemRepository.js";
import { ItemService } from "./itemService.js";
import { ReportService, type LedgerEntry, type PartyBalanceSide } from "./reportService.js";
import { CustomReportService, type CustomReportKind, type CustomReportResult } from "./customReportService.js";
import { bsFaceLines, type BsFace } from "./bsFace.js";
import { ManufacturingService, type ManufacturingReportOrder } from "./manufacturingService.js";
import { layoutTrialBalance } from "./trialBalanceLayout.js";

/** Reports that can be printed as a workbook. */
export type ReportKind =
  | "trial-balance"
  | "profit-and-loss"
  | "balance-sheet"
  | "cash-book"
  | "party-ledger"
  | "account-ledger"
  | "all";

export interface XlsxRequest extends DateRangeOptions {
  kind: ReportKind;
  /** Balance sheet "as at" date (defaults to the period end, else everything posted). */
  asAt?: string | null;
  /** Required for `party-ledger`. */
  partyId?: number;
  /** Required for `account-ledger`. */
  accountId?: number;
}

export interface XlsxFile {
  fileName: string;
  buffer: Buffer;
}

/** Stock filter of the inventory workbook, mirroring the Items page. */
export type InventoryStockFilter = "all" | "in" | "zero";

export interface InventoryXlsxRequest {
  /** Defaults to true, like `GET /api/items`. */
  activeOnly?: boolean;
  search?: string;
  itemType?: ItemType;
  stock?: InventoryStockFilter;
}

/** The Excel mime type, for the HTTP Content-Type header. */
export const SHEET_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const COMPANY_NAME = "BOP Nutraceuticals ERP";
const MONEY_FORMAT = "#,##0.00";
/** Quantities (stock, min/max) — real numbers so Excel can total a column. */
const QUANTITY_FORMAT = "#,##0.###";

/** A style bag, passed straight through to a cell. */
type Style = Omit<CellObject, "value" | "type">;

const TITLE: Style = { fontWeight: "bold", fontSize: 15 };
const REPORT_TITLE: Style = { fontWeight: "bold", fontSize: 12 };
const SUBTITLE: Style = { textColor: "#6B7280" };
const HEADER: Style = { fontWeight: "bold", backgroundColor: "#EEF2F7", borderStyle: "thin" };
const TOTAL: Style = { fontWeight: "bold", borderStyle: "thin" };
/** A heading line the user chose not to bold: same rule, normal weight. */
const HEADING_PLAIN: Style = { borderStyle: "thin" };
/** Type band that opens each CoA section of the trial balance. */
const SECTION: Style = { fontWeight: "bold", backgroundColor: "#DDE3ED", columnSpan: 9 };
const MUTED: Style = { textColor: "#6B7280", fontStyle: "italic" };

type Columns = Array<{ width: number }>;

interface SheetSpec {
  data: SheetData;
  sheet: string;
  columns: Columns;
  stickyRowsCount: number;
  orientation?: "landscape";
}

function text(value: string, style: Style = {}): CellObject {
  return { value, type: String, ...style };
}

function money(value: number, style: Style = {}): CellObject {
  return { value, type: Number, format: MONEY_FORMAT, ...style };
}

/** A money figure as the screen prints it, for headings that mix text and an amount. */
function moneyText(value: number): string {
  return value.toLocaleString("en-PK", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** A plain number cell (ids, quantities) with thousands separators. */
function quantity(value: number, style: Style = {}): CellObject {
  return { value, type: Number, format: QUANTITY_FORMAT, ...style };
}

/** Mass units in grams. Anything else is not a mass and keeps its own unit. */
const MASS_TO_GRAMS: Record<string, number> = { G: 1, GRAM: 1, KG: 1000 };

/** "250 g" / "2.5 kg" for mass; "5 UNIT" for a counted or free-typed unit. */
function measure(quantity: number, unit: string): string {
  const factor = MASS_TO_GRAMS[unit];
  if (!factor) return `${quantity} ${unit}`;
  const grams = quantity * factor;
  const inKg = grams >= 1000;
  return `${Number((inKg ? grams / 1000 : grams).toFixed(3))} ${inKg ? "kg" : "g"}`;
}

/** Money cell that stays blank when the amount is zero, like the report table. */
function moneyOrBlank(value: number, style: Style = {}): CellObject | null {
  return value === 0 ? null : money(value, style);
}

/**
 * The side a balance sits on, in its own column so the amount beside it stays a
 * number Excel can total. Blank at zero, like the screen.
 */
function sideCell(value: number, style: Style = {}): CellObject | null {
  const side = sideOf(value);
  return side ? text(side, style) : null;
}

/** Human label for the reporting period, e.g. "2026-01-01 to 2026-03-31". */
function periodLabel(from?: string | null, to?: string | null): string {
  if (!from && !to) return "all posted entries";
  return `${formatDayMonthYear(from) || "start"} to ${formatDayMonthYear(to) || "today"}`;
}

/** File-name-safe period, e.g. "2026-01-01_to_2026-03-31". */
function periodSlug(from?: string | null, to?: string | null): string {
  if (!from && !to) return "all-posted";
  return `${from ?? "start"}_to_${to ?? "today"}`;
}

/** What the inventory sheet covers, printed under its title. */
function inventoryScope(request: InventoryXlsxRequest, count: number): string {
  const parts: string[] = [];
  parts.push(request.activeOnly === false ? "active and inactive items" : "active items");
  if (request.itemType) parts.push(request.itemType);
  if (request.search) parts.push(`matching "${request.search}"`);
  if (request.stock === "in") parts.push("in stock only");
  if (request.stock === "zero") parts.push("zero stock only");
  return `${parts.join(" · ")} — ${count} item(s)`;
}

function generatedAt(): string {
  const now = new Date().toISOString();
  return `Generated ${formatDayMonthYear(now)} ${now.slice(11, 16)} UTC`;
}

/** Title block shared by every sheet: company, report name, period, timestamp. */
function heading(reportTitle: string, period: string): SheetData {
  return [
    [text(COMPANY_NAME, TITLE)],
    [text(reportTitle, REPORT_TITLE)],
    [text(period, SUBTITLE)],
    [text(generatedAt(), MUTED)],
    [],
  ];
}

type ReportSide = "Dr" | "Cr" | "";

interface SidedAmount {
  value: number;
  side: ReportSide;
}

interface NotesBlock {
  note: string;
  title: string;
  total: number;
  totalSide: ReportSide;
  rows: Array<{ note: string; name: string; amount: number; side: ReportSide; depth: number }>;
}

/** Debit-positive figure of a line, so its side follows from its sign. */
function debitOf(line: { value: number; side?: ReportSide }): number {
  return line.side === "Cr" ? -line.value : line.value;
}

/** Side of a debit-positive total; "" at zero. */
function sideOfTotal(value: number): ReportSide {
  return value === 0 ? "" : value > 0 ? "Dr" : "Cr";
}

/** Subtree total of each header row, matching the Notes screen. */
function headerTotals(
  rows: CustomReportResult["headings"][number]["rows"],
): Map<number, SidedAmount> {
  const totals = new Map<number, SidedAmount>();
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row || !row.isHeader) continue;
    let sum = row.value;
    let debit = debitOf(row);
    for (let j = i + 1; j < rows.length; j += 1) {
      const child = rows[j];
      if (!child || child.depth <= row.depth) break;
      sum += child.value;
      debit += debitOf(child);
    }
    totals.set(row.accountId, { value: sum, side: sideOfTotal(debit) });
  }
  return totals;
}

/** Group the custom P&L headings into printed notes, matching the Notes screen. */
function noteBlocks(report: CustomReportResult): NotesBlock[] {
  const groups = new Map<string, CustomReportResult["headings"]>();
  for (const heading of report.headings) {
    const note = heading.note?.trim() ?? "";
    if (!note && heading.kind === "subtotal") continue;
    const key = note || `#${heading.id}`;
    const list = groups.get(key);
    if (list) list.push(heading);
    else groups.set(key, [heading]);
  }

  const blocks: NotesBlock[] = [];
  for (const group of groups.values()) {
    const note = group[0]?.note?.trim() ?? "";
    const subtotal = group.find((heading) => heading.kind === "subtotal");
    const accounts = group.filter((heading) => heading.kind === "accounts");
    const title = subtotal?.name ?? accounts[0]?.name ?? "";
    const total = subtotal
      ? subtotal.value
      : accounts.reduce((sum, heading) => sum + heading.value, 0);
    const totalSide: ReportSide = subtotal
      ? subtotal.side
      : sideOfTotal(accounts.reduce((sum, heading) => sum + debitOf(heading), 0));

    if (!note) {
      const rows = accounts.flatMap((heading) =>
        heading.rows.map((row) => ({
          note: "",
          name: row.name,
          amount: row.value,
          side: row.side,
          depth: row.depth,
        })),
      );
      blocks.push({ note, title, total, totalSide, rows });
      continue;
    }

    const sections = accounts.flatMap((heading) => {
      const totals = headerTotals(heading.rows);
      return heading.rows.flatMap((row, index) =>
        row.depth === 0 && row.isHeader
          ? [
              {
                row,
                index,
                total: totals.get(row.accountId) ?? { value: row.value, side: row.side },
                rows: heading.rows,
              },
            ]
          : [],
      );
    });
    const refs = new Map(
      sections.map((section, index) => [
        section.row,
        `${note}.${String(index + 1).padStart(2, "0")}`,
      ]),
    );
    const totals = new Map(sections.map((section) => [section.row, section.total]));

    const rows: NotesBlock["rows"] = [];
    for (const heading of accounts) {
      for (const row of heading.rows.filter((candidate) => candidate.depth === 0)) {
        const subtree = totals.get(row);
        rows.push({
          note: refs.get(row) ?? "",
          name: row.name,
          amount: subtree?.value ?? row.value,
          side: subtree?.side ?? row.side,
          depth: 0,
        });
      }
    }
    for (const section of sections) {
      rows.push({
        note: refs.get(section.row) ?? "",
        name: section.row.name,
        amount: section.total.value,
        side: section.total.side,
        depth: 0,
      });
      for (let i = section.index + 1; i < section.rows.length; i += 1) {
        const child = section.rows[i]!;
        if (child.depth <= section.row.depth) break;
        rows.push({
          note: "",
          name: child.name,
          amount: child.value,
          side: child.side,
          depth: child.depth - section.row.depth,
        });
      }
    }
    blocks.push({ note, title, total, totalSide, rows });
  }
  return blocks;
}

/** The classified balance sheet as five-column sheet rows (label, code, amount, side, note). */
function bsFaceCells(face: BsFace): SheetData {
  return bsFaceLines(face).map((line): Cell[] => {
    const style: Style = line.noAmount
      ? { fontWeight: "bold" }
      : line.bold
        ? TOTAL
        : HEADING_PLAIN;
    return [
      text(line.label, { indent: (line.depth ?? 0) * 2, ...style }),
      null,
      line.noAmount ? null : money(line.value, style),
      line.noAmount || !line.side ? null : text(line.side, style),
      text(line.note ?? "", style),
    ];
  });
}

/** The printed notes as sheet rows: Note | Particulars | Amount | Dr/Cr. */
function noteSheetRows(report: CustomReportResult): SheetData {  const rows: Cell[][] = [];
  for (const block of noteBlocks(report)) {
    rows.push([
      text(block.note ? `Note No : ${block.note}` : "", TOTAL),
      text(block.title, TOTAL),
      money(block.total, TOTAL),
      block.totalSide ? text(block.totalSide, TOTAL) : null,
    ]);
    for (const row of block.rows) {
      rows.push([
        text(row.note),
        text(row.name, { indent: (row.depth + 1) * 2 }),
        money(row.amount),
        row.side ? text(row.side) : null,
      ]);
    }
  }
  rows.push([text("*** End of Report ***", TOTAL), null, null, null]);
  return rows;
}

const LEDGER_HEADER = [
  "Date",
  "Voucher",
  "Type",
  "Description",
  "Notes",
  "Debit",
  "Credit",
  "Balance",
  "Dr/Cr",
];

const LEDGER_COLUMNS: Columns = [
  { width: 12 },
  { width: 12 },
  { width: 16 },
  { width: 40 },
  { width: 40 },
  { width: 14 },
  { width: 14 },
  { width: 16 },
  { width: 8 },
];

function ledgerHeaderRow(): Cell[] {
  return LEDGER_HEADER.map((label) => text(label, HEADER));
}

function ledgerRows(entries: readonly LedgerEntry[]): SheetData {
  return entries.map((entry) => [
    text(formatDayMonthYear(entry.date)),
    text(entry.voucherNumber),
    text(entry.voucherType),
    entry.description ?? null,
    entry.notes ?? null,
    moneyOrBlank(entry.debit),
    moneyOrBlank(entry.credit),
    money(entry.balance),
    sideCell(entry.balance),
  ]);
}

function ledgerFooter(entries: readonly LedgerEntry[]): SheetData {
  const debit = entries.reduce((acc, entry) => acc + entry.debit, 0);
  const credit = entries.reduce((acc, entry) => acc + entry.credit, 0);
  const closing = entries.length > 0 ? entries[entries.length - 1] : undefined;
  return [
    [],
    [
      text("Totals", TOTAL),
      null,
      null,
      null,
      null,
      money(debit, TOTAL),
      money(credit, TOTAL),
      money(closing ? closing.balance : 0, TOTAL),
      sideCell(closing ? closing.balance : 0, TOTAL),
    ],
  ];
}

const TRIAL_BALANCE_COLUMNS: Columns = [
  { width: 14 },
  { width: 40 },
  { width: 12 },
  { width: 15 },
  { width: 15 },
  { width: 14 },
  { width: 14 },
  { width: 15 },
  { width: 15 },
];

const THREE_COLUMN: Columns = [{ width: 32 }, { width: 18 }, { width: 8 }];

const INVENTORY_COLUMNS: Columns = [
  { width: 8 },
  { width: 16 },
  { width: 40 },
  { width: 18 },
  { width: 8 },
  { width: 15 },
  { width: 14 },
  { width: 10 },
  { width: 10 },
  { width: 12 },
  { width: 10 },
];

/** Production & packing report: each order, then the materials it consumed. */
const MANUFACTURING_COLUMNS: Columns = [
  { width: 12 }, // Type
  { width: 20 }, // Order
  { width: 12 }, // Date
  { width: 12 }, // Expiry
  { width: 30 }, // BOM
  { width: 32 }, // Output item
  { width: 8 }, // Unit
  { width: 13 }, // Status
  { width: 10 }, // Planned
  { width: 10 }, // Actual
  { width: 10 }, // Wastage
  { width: 20 }, // Output batch
  { width: 13 }, // Raw cost
  { width: 13 }, // Packing cost
  { width: 13 }, // Total cost
  { width: 30 }, // Notes
  { width: 32 }, // Material
  { width: 20 }, // Material batch
  { width: 12 }, // Quantity
  { width: 8 }, // Material unit
  { width: 13 }, // Unit cost
  { width: 14 }, // Amount
];

/** Every BOM with its components: one row per component, in g/kg where mass. */
const BOM_COLUMNS: Columns = [
  { width: 12 }, // Stage
  { width: 30 }, // BOM
  { width: 32 }, // Component
  { width: 14 }, // Quantity
  { width: 10 }, // Wastage %
  { width: 32 }, // Output item
  { width: 14 }, // Output qty
  { width: 10 }, // Active
];

export class ReportXlsx {
  private readonly reports: ReportService;
  private readonly customReports: CustomReportService;
  private readonly parties: PartyRepository;
  private readonly accounting: AccountingService;
  private readonly items: ItemService;
  private readonly manufacturing: ManufacturingService;

  constructor(db: SqlDatabase, companyId = 1) {
    this.reports = new ReportService(db, companyId);
    this.customReports = new CustomReportService(db, companyId);
    this.parties = new PartyRepository(db);
    this.accounting = new AccountingService(db, companyId);
    this.items = new ItemService(db, companyId);
    this.manufacturing = new ManufacturingService(db, companyId);
  }

  /** Render one report (or all of them) to an .xlsx buffer. */
  async build(request: XlsxRequest): Promise<XlsxFile> {
    switch (request.kind) {
      case "trial-balance":
        return this.trialBalance(request);
      case "profit-and-loss":
        return this.profitAndLoss(request);
      case "balance-sheet":
        return this.balanceSheet(request);
      case "cash-book":
        return this.cashBook(request);
      case "party-ledger":
        return this.partyLedger(request);
      case "account-ledger":
        return this.accountLedger(request);
      case "all":
        return this.all(request);
      default:
        throw new ValidationError(`Unknown report '${String(request.kind)}'.`);
    }
  }

  async trialBalance(options: DateRangeOptions & { showUnpriced?: boolean }): Promise<XlsxFile> {
    return {
      fileName: `trial-balance_${periodSlug(options.from, options.to)}.xlsx`,
      buffer: await this.write([await this.trialBalanceSheet(options)]),
    };
  }

  async profitAndLoss(options: DateRangeOptions): Promise<XlsxFile> {
    return {
      fileName: `profit-and-loss_${periodSlug(options.from, options.to)}.xlsx`,
      buffer: await this.write([await this.plSummarySheet(options)]),
    };
  }

  async balanceSheet(request: XlsxRequest): Promise<XlsxFile> {
    const asAt = request.asAt ?? request.to ?? null;
    return {
      fileName: `balance-sheet_${asAt ? `as-at_${asAt}` : "as-at-today"}.xlsx`,
      buffer: await this.write([await this.balanceSheetSheet(asAt)]),
    };
  }

  async cashBook(options: DateRangeOptions): Promise<XlsxFile> {
    return {
      fileName: `cash-book_${periodSlug(options.from, options.to)}.xlsx`,
      buffer: await this.write([await this.cashBookSheet(options)]),
    };
  }

  /** The editable-heading P&L / balance sheet, printed exactly as the screen lays it out. */
  async custom(
    kind: CustomReportKind,
    options: { from?: string; to?: string; asAt?: string | null } = {},
    includeDetail = true,
  ): Promise<XlsxFile> {
    const report = await this.customReports.build(kind, options);
    const title = kind === "PL" ? "Custom Profit & Loss" : "Custom Balance Sheet";
    const subtitle =
      kind === "PL"
        ? periodLabel(options.from, options.to)
        : options.asAt
          ? `as at ${formatDayMonthYear(options.asAt)}`
          : "as at today (all posted entries)";
    const data: SheetData = [
      ...heading(title, subtitle),
      [
        text("Heading / Account", HEADER),
        text("Code", HEADER),
        text("Amount", HEADER),
        text("Dr/Cr", HEADER),
        text("Note", HEADER),
      ],
      ...(!includeDetail && kind === "PL"
        ? (report.face ?? []).map(
            (line): Cell[] => [
              text(line.label, {
                indent: (line.depth ?? 0) * 2,
                ...(line.bold ? TOTAL : HEADING_PLAIN),
              }),
              null,
              line.noAmount ? null : money(line.value, line.bold ? TOTAL : HEADING_PLAIN),
              line.noAmount || !line.side
                ? null
                : text(line.side, line.bold ? TOTAL : HEADING_PLAIN),
              text(line.note ?? "", line.bold ? TOTAL : HEADING_PLAIN),
            ],
          )
        : !includeDetail && kind === "BS" && report.bsFace
          ? bsFaceCells(report.bsFace)
          : report.headings.flatMap((line): SheetData => {
              const style = (line.bold ?? line.kind === "subtotal") ? TOTAL : HEADING_PLAIN;
              return [
                [
                  text(line.name, style),
                  null,
                  money(line.value, style),
                  line.side ? text(line.side, style) : null,
                  text(line.note ?? "", style),
                ],
                ...(includeDetail
                  ? line.rows.map(
                      (row): Cell[] => [
                        text(row.name, {
                          indent: (row.depth + 1) * 2,
                          ...(row.selected || row.isHeader ? { fontWeight: "bold" } : {}),
                        }),
                        text(row.code),
                        moneyOrBlank(row.value),
                        row.side ? text(row.side) : null,
                        null,
                      ],
                    )
                  : []),
              ];
            })),
      ...(!includeDetail && (kind === "PL" || (kind === "BS" && report.bsFace))
        ? []
        : [
            ...(report.unassigned.rows.length > 0
              ? [
                  [
                    text("Unassigned (not in any heading)", TOTAL),
                    null,
                    money(report.unassigned.value, TOTAL),
                    report.unassigned.side ? text(report.unassigned.side, TOTAL) : null,
                    null,
                  ] as Cell[],
                  ...report.unassigned.rows.map(
                    (row): Cell[] => [
                      text(row.name, { indent: (row.depth + 1) * 2 }),
                      text(row.code),
                      moneyOrBlank(row.value),
                      row.side ? text(row.side) : null,
                      null,
                    ],
                  ),
                ]
              : ([] as Cell[][])),
            [],
            ...report.footer.map(
              (line): Cell[] => [
                text(line.label, TOTAL),
                null,
                money(line.value, TOTAL),
                line.side ? text(line.side, TOTAL) : null,
                null,
              ],
            ),
            ...(report.balanced === null
              ? ([] as Cell[][])
              : [
                  [
                    text("Balanced", TOTAL),
                    null,
                    text(report.balanced ? "YES" : "NO", TOTAL),
                    null,
                    null,
                  ] as Cell[],
                ]),
          ]),
    ];
    const scope =
      kind === "PL"
        ? periodSlug(options.from, options.to)
        : options.asAt
          ? `as-at_${options.asAt}`
          : "as-at-today";
    return {
      fileName: `${kind === "PL" ? "custom-profit-and-loss" : "custom-balance-sheet"}_${scope}.xlsx`,
      buffer: await this.write([
        {
          data,
          sheet: title,
          columns: [{ width: 46 }, { width: 12 }, { width: 16 }, { width: 8 }, { width: 8 }],
          stickyRowsCount: 6,
        },
      ]),
    };
  }

  /** The printed Notes to the Accounts for the P&L period or the balance-sheet date. */
  async notes(
    options: { from?: string; to?: string; asAt?: string | null; kind?: CustomReportKind } = {},
  ): Promise<XlsxFile> {
    const kind = options.kind ?? "PL";
    const report = await this.customReports.build(
      kind,
      kind === "BS" ? { asAt: options.asAt ?? null } : options,
    );
    const reportTitle = kind === "BS" ? "Notes to the Balance Sheet" : "Notes to the Accounts";
    const subtitle =
      kind === "BS"
        ? options.asAt
          ? `as at ${formatDayMonthYear(options.asAt)}`
          : "as at today (all posted entries)"
        : periodLabel(options.from, options.to);
    const data: SheetData = [
      ...heading(reportTitle, subtitle),
      [
        text("Note", HEADER),
        text("Particulars", HEADER),
        text("Amount", HEADER),
        text("Dr/Cr", HEADER),
      ],
      ...noteSheetRows(report),
    ];
    const scope =
      kind === "BS"
        ? options.asAt
          ? `as-at_${options.asAt}`
          : "as-at-today"
        : periodSlug(options.from, options.to);
    return {
      fileName: `${kind === "BS" ? "balance-sheet-notes" : "notes"}_${scope}.xlsx`,
      buffer: await this.write([
        {
          data,
          sheet: "Notes",
          columns: [{ width: 12 }, { width: 52 }, { width: 16 }, { width: 8 }],
          stickyRowsCount: 6,
        },
      ]),
    };
  }

  async partyLedger(request: XlsxRequest): Promise<XlsxFile> {
    if (request.partyId === undefined) {
      throw new ValidationError("partyId is required for the party ledger.");
    }
    const party = await this.parties.requireById(request.partyId);
    return {
      fileName: `party-ledger_${party.code ?? request.partyId}_${periodSlug(request.from, request.to)}.xlsx`,
      buffer: await this.write([
        await this.partyLedgerSheet(request.partyId, party.name, party.code, request),
      ]),
    };
  }

  /**
   * One chart account's working: its own posted lines and every sub-account's,
   * with the opening row and closing balance — the printed form of the
   * on-screen Account Ledger.
   */
  async accountLedger(request: XlsxRequest): Promise<XlsxFile> {
    if (request.accountId === undefined) {
      throw new ValidationError("accountId is required for the account ledger.");
    }
    const report = await this.reports.accountLedger(
      request.accountId,
      request.from ?? null,
      request.to ?? null,
    );
    const scope = `level ${report.level} · ${report.accountCount} account${report.accountCount === 1 ? "" : "s"}`;
    return {
      fileName: `account-ledger_${report.accountCode}_${periodSlug(request.from, request.to)}.xlsx`,
      buffer: await this.write([
        {
          data: [
            ...heading(
              `Account Ledger — ${report.accountName} (${report.accountCode})`,
              `${periodLabel(request.from, request.to)} · ${scope}`,
            ),
            ledgerHeaderRow(),
            ...ledgerRows(report.entries),
            [],
            [
              text("Period totals", TOTAL),
              null,
              null,
              null,
              null,
              money(report.totalDebit, TOTAL),
              money(report.totalCredit, TOTAL),
              money(report.closingBalance, TOTAL),
              sideCell(report.closingBalance, TOTAL),
            ],
          ],
          sheet: "Account Ledger",
          columns: LEDGER_COLUMNS,
          stickyRowsCount: 6,
          orientation: "landscape",
        },
      ]),
    };
  }

  /**
   * Every active party's ledger in one sheet: a party header row with its
   * closing balance, its entries below, then the grand total of all parties.
   * Same entries the on-screen all-parties report shows.
   */
  async allPartyLedgers(
    options: DateRangeOptions & { showOpening?: boolean; partyType?: PartyType },
  ): Promise<XlsxFile> {
    const report = await this.reports.allPartyLedgers(
      options.from ?? undefined,
      options.to ?? undefined,
      { showOpening: options.showOpening, partyType: options.partyType },
    );
    const PARTY: Style = { fontWeight: "bold", backgroundColor: "#DDE3ED" };
    const data: SheetData = [
      ...heading("All Party Ledgers", periodLabel(options.from, options.to)),
      ledgerHeaderRow(),
    ];
    for (const party of report.parties) {
      data.push([
        text(`${party.name}${party.code ? ` (${party.code})` : ""}`, PARTY),
        null,
        null,
        null,
        null,
        null,
        null,
        money(party.closingBalance, PARTY),
        sideCell(party.closingBalance, PARTY),
      ]);
      data.push(...ledgerRows(party.entries));
      data.push([]);
    }
    data.push([
      text("Grand total (all parties)", TOTAL),
      null,
      null,
      null,
      null,
      null,
      null,
      money(report.grandTotal, TOTAL),
      sideCell(report.grandTotal, TOTAL),
    ]);
    return {
      fileName: `all-party-ledgers_${periodSlug(options.from, options.to)}.xlsx`,
      buffer: await this.write([
        {
          data,
          sheet: "All Party Ledgers",
          columns: LEDGER_COLUMNS,
          stickyRowsCount: 6,
          orientation: "landscape",
        },
      ]),
    };
  }

  /**
   * One side of every party's balance: the payables report (credit balances)
   * or the receivables report (debit balances), with opening and period
   * movement. A customer in credit and a supplier in debit are marked as
   * advances, the same flag the screen splits them on.
   */
  async partyBalances(
    options: DateRangeOptions & { kind: "payables" | "receivables" },
  ): Promise<XlsxFile> {
    const side: PartyBalanceSide = options.kind === "payables" ? "PAYABLE" : "RECEIVABLE";
    const rank = (partyType: string): number =>
      options.kind === "payables"
        ? partyType === "SUPPLIER"
          ? 0
          : partyType === "CUSTOMER"
            ? 1
            : 2
        : partyType === "CUSTOMER"
          ? 0
          : partyType === "SUPPLIER"
            ? 1
            : 2;
    const rows = (
      await this.reports.partyBalances(options.from ?? undefined, options.to ?? undefined)
    )
      .filter((row) => row.side === side)
      .sort(
        (a, b) =>
          rank(a.partyType) - rank(b.partyType) ||
          Number(b.advance) - Number(a.advance) ||
          Math.abs(b.balance) - Math.abs(a.balance) ||
          a.name.localeCompare(b.name),
      );

    const title = options.kind === "payables" ? "Payables" : "Receivables";
    const closingLabel = options.kind === "payables" ? "Closing Cr" : "Closing Dr";
    const data: SheetData = [
      ...heading(title, periodLabel(options.from, options.to)),
      [
        text("Code", HEADER),
        text("Party", HEADER),
        text("Type", HEADER),
        text("Paid in advance", HEADER),
        text("Opening Dr", HEADER),
        text("Opening Cr", HEADER),
        text("Period Dr", HEADER),
        text("Period Cr", HEADER),
        text(closingLabel, HEADER),
      ],
    ];

    let openingDr = 0;
    let openingCr = 0;
    let debit = 0;
    let credit = 0;
    let closing = 0;
    for (const row of rows) {
      openingDr += row.opening > 0 ? row.opening : 0;
      openingCr += row.opening < 0 ? -row.opening : 0;
      debit += row.debit;
      credit += row.credit;
      closing += Math.abs(row.balance);
      data.push([
        text(row.code),
        text(row.name + (row.isActive ? "" : " (inactive)")),
        text(row.partyType),
        text(row.advance ? "Yes" : ""),
        moneyOrBlank(row.opening > 0 ? row.opening : 0),
        moneyOrBlank(row.opening < 0 ? -row.opening : 0),
        moneyOrBlank(row.debit),
        moneyOrBlank(row.credit),
        money(Math.abs(row.balance)),
      ]);
    }
    data.push([
      text(`Total ${title.toLowerCase()} (${rows.length} parties)`, TOTAL),
      null,
      null,
      null,
      money(openingDr, TOTAL),
      money(openingCr, TOTAL),
      money(debit, TOTAL),
      money(credit, TOTAL),
      money(closing, TOTAL),
    ]);

    return {
      fileName: `${options.kind}_${periodSlug(options.from, options.to)}.xlsx`,
      buffer: await this.write([
        {
          data,
          sheet: title,
          columns: [
            { width: 14 },
            { width: 40 },
            { width: 12 },
            { width: 14 },
            { width: 15 },
            { width: 15 },
            { width: 14 },
            { width: 14 },
            { width: 16 },
          ],
          stickyRowsCount: 6,
          orientation: "landscape",
        },
      ]),
    };
  }

  /**
   * Every party's product purchases in one sheet: a party band with that
   * party's total, its products below, then the grand total. Same figures the
   * on-screen party product sales report shows.
   */
  async partyProductSales(options: DateRangeOptions): Promise<XlsxFile> {
    const report = await this.reports.partyProductSales(
      options.from ?? undefined,
      options.to ?? undefined,
    );
    const PARTY: Style = { fontWeight: "bold", backgroundColor: "#DDE3ED" };
    const data: SheetData = [
      ...heading("Party Product Sales", periodLabel(options.from, options.to)),
      [
        text("Party", HEADER),
        text("Code", HEADER),
        text("Product", HEADER),
        text("Value", HEADER),
      ],
    ];
    for (const party of report.parties) {
      data.push([
        text(party.name, PARTY),
        text(party.code, PARTY),
        text("Party total", PARTY),
        money(party.total, PARTY),
      ]);
      for (const product of party.products) {
        data.push([null, null, text(product.itemName), money(product.value)]);
      }
      data.push([]);
    }
    data.push([
      text("Grand total (all parties)", TOTAL),
      null,
      null,
      money(report.grandTotal, TOTAL),
    ]);
    return {
      fileName: `party-product-sales_${periodSlug(options.from, options.to)}.xlsx`,
      buffer: await this.write([
        {
          data,
          sheet: "Party Product Sales",
          columns: [{ width: 32 }, { width: 14 }, { width: 40 }, { width: 16 }],
          stickyRowsCount: 6,
        },
      ]),
    };
  }

  /**
   * Every supplier's product purchases in one sheet: a party band with that
   * party's total, its products below, then the grand total. The mirror of
   * partyProductSales() for the buying side.
   */
  async partyProductPurchases(options: DateRangeOptions): Promise<XlsxFile> {
    const report = await this.reports.partyProductPurchases(
      options.from ?? undefined,
      options.to ?? undefined,
    );
    const PARTY: Style = { fontWeight: "bold", backgroundColor: "#DDE3ED" };
    const data: SheetData = [
      ...heading("Party Product Purchases", periodLabel(options.from, options.to)),
      [
        text("Party", HEADER),
        text("Code", HEADER),
        text("Product", HEADER),
        text("Value", HEADER),
      ],
    ];
    for (const party of report.parties) {
      data.push([
        text(party.name, PARTY),
        text(party.code, PARTY),
        text("Party total", PARTY),
        money(party.total, PARTY),
      ]);
      for (const product of party.products) {
        data.push([null, null, text(product.itemName), money(product.value)]);
      }
      data.push([]);
    }
    data.push([
      text("Grand total (all parties)", TOTAL),
      null,
      null,
      money(report.grandTotal, TOTAL),
    ]);
    return {
      fileName: `party-product-purchases_${periodSlug(options.from, options.to)}.xlsx`,
      buffer: await this.write([
        {
          data,
          sheet: "Party Product Purchases",
          columns: [{ width: 32 }, { width: 14 }, { width: 40 }, { width: 16 }],
          stickyRowsCount: 6,
        },
      ]),
    };
  }

  /**
   * Cash recovered from customers: one customer band with its receipts and
   * subtotal, then the grand total and its CASH/BANK/CHEQUE split. The same
   * figures the on-screen customer recovery report shows.
   */
  async customerRecovery(options: DateRangeOptions): Promise<XlsxFile> {
    const report = await this.reports.customerRecovery(
      options.from ?? undefined,
      options.to ?? undefined,
    );
    const PARTY: Style = { fontWeight: "bold", backgroundColor: "#DDE3ED" };
    const data: SheetData = [
      ...heading("Customer Recovery — Cash Received", periodLabel(options.from, options.to)),
      [
        text("Customer", HEADER),
        text("Code", HEADER),
        text("Date", HEADER),
        text("Voucher", HEADER),
        text("Method", HEADER),
        text("Reference", HEADER),
        text("Amount", HEADER),
      ],
    ];
    for (const party of report.parties) {
      data.push([
        text(party.name, PARTY),
        text(party.code, PARTY),
        text(`${party.receipts.length} receipt(s)`, PARTY),
        null,
        null,
        text("Customer total", PARTY),
        money(party.total, PARTY),
      ]);
      for (const receipt of party.receipts) {
        data.push([
          null,
          null,
          text(formatDayMonthYear(receipt.receiptDate) || receipt.receiptDate),
          text(receipt.voucherNumber),
          text(receipt.paymentMethod),
          text(receipt.notes ?? ""),
          money(receipt.amount),
        ]);
      }
      data.push([]);
    }
    data.push([
      text(`Grand total (${report.receiptCount} receipts)`, TOTAL),
      null,
      null,
      null,
      null,
      null,
      money(report.total, TOTAL),
    ]);
    data.push([], [
      text("CASH", TOTAL),
      null,
      null,
      null,
      null,
      null,
      money(report.byMethod.CASH, TOTAL),
    ], [
      text("BANK", TOTAL),
      null,
      null,
      null,
      null,
      null,
      money(report.byMethod.BANK, TOTAL),
    ], [
      text("CHEQUE", TOTAL),
      null,
      null,
      null,
      null,
      null,
      money(report.byMethod.CHEQUE, TOTAL),
    ]);
    return {
      fileName: `customer-recovery_${periodSlug(options.from, options.to)}.xlsx`,
      buffer: await this.write([
        {
          data,
          sheet: "Customer Recovery",
          columns: [
            { width: 32 },
            { width: 12 },
            { width: 14 },
            { width: 14 },
            { width: 12 },
            { width: 32 },
            { width: 16 },
          ],
          stickyRowsCount: 6,
          orientation: "landscape",
        },
      ]),
    };
  }

  /**
   * Cash Flow for a period: one line per expense account, at the same figures
   * and display codes the trial balance's Expenses section prints, spread over
   * the twelve months of the report year (the printed monthly expense chart),
   * then the totals, then money out split into JVs, EVs and invoice payments.
   * The on-screen Cash Flow report renders the same call.
   */
  async expenseReport(options: DateRangeOptions): Promise<XlsxFile> {
    const report = await this.reports.expenseReport(
      options.from ?? undefined,
      options.to ?? undefined,
    );
    const data: SheetData = [
      ...heading(`Cash Flow (${report.count})`, periodLabel(options.from, options.to)),
      [
        text("(ID) Account Name", HEADER),
        ...report.months.map((month) => text(month, HEADER)),
        text("Total", HEADER),
      ],
    ];
    for (const row of report.rows) {
      data.push([
        text(`${"  ".repeat(Math.max(row.level - 1, 0))}(${row.code}) ${row.name}`),
        ...row.monthly.map((value) => (value === 0 ? null : money(value))),
        money(row.amount),
      ]);
    }
    data.push(
      [],
      [
        text("Total Expenses", TOTAL),
        ...report.monthTotals.map((value) => (value === 0 ? null : money(value, TOTAL))),
        money(report.total, TOTAL),
      ],
    );
    for (const section of report.cashFlow.sections) {
      data.push(
        [],
        [text(`${section.label} — ${moneyText(section.total)}`, HEADER), "", "", "", ""],
        [
          text("Voucher", HEADER),
          text("Date", HEADER),
          text("Description", HEADER),
          text("Party", HEADER),
          text("Amount", HEADER),
        ],
      );
      for (const voucher of section.vouchers) {
        data.push([
          text(voucher.voucherNumber),
          text(voucher.date),
          text(voucher.description),
          text(voucher.party ?? ""),
          money(voucher.amount),
        ]);
      }
      data.push([
        text(`Total ${section.label}`, TOTAL),
        "",
        "",
        "",
        money(section.total, TOTAL),
      ]);
    }
    data.push(
      [],
      [
        text("Total money out of cash and bank", TOTAL),
        "",
        "",
        "",
        money(report.cashFlow.outTotal, TOTAL),
      ],
      [text("Money in over the same accounts"), "", "", "", money(report.cashFlow.inTotal)],
    );
    return {
      fileName: `cash-flow_${periodSlug(options.from, options.to)}.xlsx`,
      buffer: await this.write([
        {
          data,
          sheet: "Cash Flow",
          columns: [
            { width: 44 },
            ...report.months.map(() => ({ width: 14 })),
            { width: 18 },
          ],
          stickyRowsCount: 6,
          orientation: "landscape",
        },
      ]),
    };
  }

  /**
   * Consumption by item tag, in the three tables the report's By tag tab
   * prints: the tag summary, every raw material item by item, and the packing
   * materials carrying no tag. The rows come from the same ReportService call
   * the screen uses, so a workbook cannot disagree with it.
   */
  async tagConsumption(options: DateRangeOptions): Promise<XlsxFile> {
    const report = await this.reports.tagConsumption(
      options.from ?? undefined,
      options.to ?? undefined,
    );
    const period = periodLabel(options.from, options.to);
    const untagged = report.untaggedPackingMaterials.reduce(
      (sum, item) => ({ quantity: sum.quantity + item.quantity, value: sum.value + item.value }),
      { quantity: 0, value: 0 },
    );

    /** One item table: the items, then their total. An empty period prints a note. */
    const itemSheet = (
      sheet: string,
      title: string,
      items: typeof report.rawMaterials,
      totalLabel: string,
      totalQuantity: number,
      totalValue: number,
      empty: string,
    ): SheetSpec => ({
      data: [
        ...heading(title, period),
        [text("Item", HEADER), text("Quantity consumed", HEADER), text("Value consumed", HEADER)],
        ...(items.length === 0
          ? [[text(empty, MUTED)] as Cell[]]
          : items.map(
              (item): Cell[] => [
                text(item.itemName),
                quantity(item.quantity),
                money(item.value),
              ],
            )),
        ...(items.length === 0
          ? []
          : [
              [
                text(totalLabel, TOTAL),
                quantity(totalQuantity, TOTAL),
                money(totalValue, TOTAL),
              ] as Cell[],
            ]),
      ],
      sheet,
      columns: [{ width: 40 }, { width: 18 }, { width: 18 }],
      stickyRowsCount: 6,
    });

    return {
      fileName: `consumption-by-tag_${periodSlug(options.from, options.to)}.xlsx`,
      buffer: await this.write([
        {
          data: [
            ...heading("Materials Consumption — by tag", period),
            [
              text("Tag", HEADER),
              text("Items", HEADER),
              text("Raw materials (RM)", HEADER),
              text("Packing materials (PM)", HEADER),
              text("Total", HEADER),
              text("RM qty", HEADER),
              text("PM qty", HEADER),
            ],
            ...report.rows.map(
              (row): Cell[] => [
                text(row.tag ?? "Untagged"),
                quantity(row.items),
                money(row.rawMaterials),
                money(row.packingMaterials),
                money(row.total),
                quantity(row.rawQuantity),
                quantity(row.packingQuantity),
              ],
            ),
            [
              text("Total", TOTAL),
              quantity(report.total.items, TOTAL),
              money(report.total.rawMaterials, TOTAL),
              money(report.total.packingMaterials, TOTAL),
              money(report.total.total, TOTAL),
              quantity(report.total.rawQuantity, TOTAL),
              quantity(report.total.packingQuantity, TOTAL),
            ],
            [],
            [
              text(
                "An item carrying several tags is counted under each of them, so the tag rows can add up to more than the Total.",
                MUTED,
              ),
            ],
          ],
          sheet: "By tag",
          columns: [
            { width: 30 },
            { width: 8 },
            { width: 18 },
            { width: 18 },
            { width: 16 },
            { width: 12 },
            { width: 12 },
          ],
          stickyRowsCount: 6,
          orientation: "landscape",
        },
        itemSheet(
          "Raw materials",
          "Raw materials consumed — by item",
          report.rawMaterials,
          "Total raw materials",
          report.total.rawQuantity,
          report.total.rawMaterials,
          "No raw material was consumed in this period.",
        ),
        itemSheet(
          "Untagged packing",
          "Untagged packing materials — by item",
          report.untaggedPackingMaterials,
          "Total untagged packing materials",
          untagged.quantity,
          untagged.value,
          "Every packing material consumed in this period carries a tag.",
        ),
      ]),
    };
  }

  /**
   * One workbook holding the four period reports, one sheet each — the Excel
   * counterpart of reportService.exportAllCsv(). The balance sheet is printed
   * as at the period end, exactly like that CSV.
   */
  async all(options: DateRangeOptions): Promise<XlsxFile> {
    const sheets = await Promise.all([
      this.trialBalanceSheet(options),
      this.profitAndLossSheet(options),
      this.balanceSheetSheet(options.to ?? null),
      this.cashBookSheet(options),
    ]);
    return {
      fileName: `all-reports_${periodSlug(options.from, options.to)}.xlsx`,
      buffer: await this.write(sheets),
    };
  }

  /**
   * The inventory report: one row per item with its identity, pricing, min/max
   * and on-hand stock — the same rows and the same `current_stock` figure the
   * Items page renders, so the workbook always matches the screen.
   */
  async inventory(request: InventoryXlsxRequest = {}): Promise<XlsxFile> {
    const rows = await this.inventoryRows(request);
    const data: SheetData = [
      ...heading("Inventory Stock Report", inventoryScope(request, rows.length)),
      [
        text("ID", HEADER),
        text("Code", HEADER),
        text("Name", HEADER),
        text("Type", HEADER),
        text("Unit", HEADER),
        text("Purchase Price", HEADER),
        text("Selling Price", HEADER),
        text("Min Stock", HEADER),
        text("Max Stock", HEADER),
        text("Stock", HEADER),
        text("Status", HEADER),
      ],
      ...(rows.length === 0
        ? [[text("No items match the current filters.", MUTED)] as Cell[]]
        : rows.map(
            (row): Cell[] => [
              quantity(row.id),
              text(row.item_code),
              text(row.item_name),
              text(row.item_type),
              text(row.unit),
              money(row.purchase_price),
              money(row.selling_price),
              quantity(row.minimum_stock),
              quantity(row.maximum_stock),
              quantity(row.current_stock),
              text(row.is_active === 1 ? "Active" : "Inactive"),
            ],
          )),
      [],
      [text("Total items", TOTAL), quantity(rows.length, TOTAL)],
    ];

    return {
      fileName: `inventory_${new Date().toISOString().slice(0, 10)}.xlsx`,
      buffer: await this.write([
        {
          data,
          sheet: "Inventory",
          columns: INVENTORY_COLUMNS,
          stickyRowsCount: 6,
          orientation: "landscape",
        },
      ]),
    };
  }

  /**
   * Production & packing report: every order dated in the period (or all), with
   * the materials that order actually consumed underneath it. One row per
   * consumed line; an order with no consumption keeps its summary row alone.
   */
  async productionPacking(request: { from?: string | null; to?: string | null }): Promise<XlsxFile> {
    const { from, to } = request;
    const orders = await this.manufacturing.manufacturingReport(from ?? null, to ?? null);
    const scope =
      from || to
        ? `${formatDayMonthYear(from) || "start"} to ${formatDayMonthYear(to) || "today"}`
        : "all orders";

    const data: SheetData = [
      ...heading("Production & Packing Report", `${scope} — ${orders.length} order(s)`),
      [
        text("Type", HEADER),
        text("Order", HEADER),
        text("Date", HEADER),
        text("Expiry", HEADER),
        text("BOM", HEADER),
        text("Output Item", HEADER),
        text("Unit", HEADER),
        text("Status", HEADER),
        text("Planned", HEADER),
        text("Actual", HEADER),
        text("Wastage", HEADER),
        text("Output Batch", HEADER),
        text("Raw Cost", HEADER),
        text("Packing Cost", HEADER),
        text("Total Cost", HEADER),
        text("Notes", HEADER),
        text("Material", HEADER),
        text("Material Batch", HEADER),
        text("Quantity", HEADER),
        text("Unit", HEADER),
        text("Unit Cost", HEADER),
        text("Amount", HEADER),
      ],
    ];

    const orderCells = (order: ManufacturingReportOrder): Cell[] => [
      text(order.type),
      text(order.orderNumber),
      text(order.date),
      order.expiryDate ? text(order.expiryDate) : null,
      text(order.bomName),
      text(order.outputItemName),
      text(order.outputUnit),
      text(order.status),
      quantity(order.plannedQuantity),
      quantity(order.actualQuantity),
      quantity(order.wastageQuantity),
      order.outputBatchNumber ? text(order.outputBatchNumber) : null,
      moneyOrBlank(order.rawMaterialCost),
      moneyOrBlank(order.packingMaterialCost),
      money(order.totalCost),
      order.notes ? text(order.notes) : null,
    ];

    let totalCost = 0;
    let totalAmount = 0;
    const blankOrder: Cell[] = new Array(16).fill(null);

    for (const order of orders) {
      totalCost += order.totalCost;
      if (order.consumptions.length === 0) {
        data.push([...orderCells(order), null, null, null, null, null, null]);
        continue;
      }
      order.consumptions.forEach((line, index) => {
        if (line.costed) totalAmount += line.amount;
        data.push([
          ...(index === 0 ? orderCells(order) : blankOrder),
          text(line.itemName),
          line.batchNumber ? text(line.batchNumber) : null,
          quantity(line.quantity),
          text(line.unit),
          line.costed ? money(line.unitCost) : null,
          line.costed ? money(line.amount) : null,
        ]);
      });
    }

    if (orders.length === 0) {
      data.push([text("No production or packing orders in this period.", MUTED)]);
    }

    const totalRow: Cell[] = new Array(22).fill(null);
    totalRow[0] = text("Total", TOTAL);
    totalRow[14] = money(totalCost, TOTAL);
    totalRow[21] = money(totalAmount, TOTAL);
    data.push([], totalRow);

    const slug = from || to ? periodSlug(from, to) : "all-dates";
    return {
      fileName: `production-packing_${slug}.xlsx`,
      buffer: await this.write([
        {
          data,
          sheet: "Production & Packing",
          columns: MANUFACTURING_COLUMNS,
          stickyRowsCount: 6,
          orientation: "landscape",
        },
      ]),
    };
  }

  /**
   * Every BOM and its components, one row per component so the sheet sorts by
   * BOM, component or stage. Mass quantities read as g/kg; other units keep
   * their stock unit. Inactive BOMs are included (with an Active column).
   */
  async boms(): Promise<XlsxFile> {
    const [boms, items] = await Promise.all([
      this.manufacturing.listBoms(false),
      this.items.list({ activeOnly: false }),
    ]);
    const itemById = new Map(items.map((item) => [item.id, item]));
    const itemName = (id: number) => itemById.get(id)?.item_name ?? `#${id}`;
    const itemUnit = (id: number) => itemById.get(id)?.unit ?? "";
    const stage = (phase: string | null) => (phase === "PACKING" ? "Packing" : "Formulation");

    const ordered = [...boms].sort(
      (a, b) =>
        stage(a.phase).localeCompare(stage(b.phase)) || a.bom_name.localeCompare(b.bom_name),
    );

    const rows: Cell[][] = [];
    let componentCount = 0;
    for (const bom of ordered) {
      const { components } = await this.manufacturing.getBom(bom.id);
      const header: Cell[] = [
        text(stage(bom.phase)),
        text(bom.bom_name),
        null,
        null,
        null,
        text(itemName(bom.finished_item_id)),
        text(measure(bom.output_quantity, itemUnit(bom.finished_item_id))),
        text(bom.is_active === 1 ? "Active" : "Inactive"),
      ];
      const sorted = [...components].sort((a, b) =>
        itemName(a.component_item_id).localeCompare(itemName(b.component_item_id)),
      );
      if (sorted.length === 0) {
        rows.push(header);
        continue;
      }
      for (const component of sorted) {
        componentCount += 1;
        rows.push([
          ...header.slice(0, 2),
          text(itemName(component.component_item_id)),
          text(measure(component.quantity_required, itemUnit(component.component_item_id))),
          quantity(component.wastage_percent),
          ...header.slice(5),
        ]);
      }
    }

    const data: SheetData = [
      ...heading(
        "Bills of Materials",
        `${boms.length} BOM(s) — ${componentCount} component line(s)`,
      ),
      [
        text("Stage", HEADER),
        text("BOM", HEADER),
        text("Component", HEADER),
        text("Quantity", HEADER),
        text("Wastage %", HEADER),
        text("Output Item", HEADER),
        text("Output Qty", HEADER),
        text("Active", HEADER),
      ],
      ...(rows.length === 0 ? [[text("No bills of materials.", MUTED)] as Cell[]] : rows),
    ];

    return {
      fileName: `boms_${new Date().toISOString().slice(0, 10)}.xlsx`,
      buffer: await this.write([
        {
          data,
          sheet: "Bills of Materials",
          columns: BOM_COLUMNS,
          stickyRowsCount: 6,
          orientation: "landscape",
        },
      ]),
    };
  }

  /** Item rows for the workbook, with the page's stock filter applied. */
  private async inventoryRows(request: InventoryXlsxRequest): Promise<ItemListRow[]> {
    const rows = await this.items.list({
      activeOnly: request.activeOnly !== false,
      search: request.search,
      itemType: request.itemType,
    });
    const stock = request.stock ?? "all";
    if (stock === "all") return rows;
    return stock === "zero"
      ? rows.filter((row) => Number(row.current_stock) === 0)
      : rows.filter((row) => Number(row.current_stock) !== 0);
  }

  /**
   * One manual journal voucher as a standalone workbook: title block, header
   * facts, every line, and the debit/credit totals. Same money formatting as
   * the reports, so the workbook is the printable form of that voucher.
   */
  async journalVoucher(id: number): Promise<XlsxFile> {
    const entry = await this.accounting.getJournalEntry("journal_entries", id);
    if (!entry) throw new NotFoundError(`Journal voucher ${id} not found.`);
    const lines = entry.lines as Array<{
      account_code: string;
      account_name: string;
      description: string | null;
      debit: number;
      credit: number;
    }>;
    const voucherNumber = String(entry.voucher_number);
    const totalDebit = lines.reduce((sum, line) => sum + Number(line.debit), 0);
    const totalCredit = lines.reduce((sum, line) => sum + Number(line.credit), 0);

    const data: SheetData = [
      ...heading(`Journal Voucher — ${voucherNumber}`, `Dated ${formatDayMonthYear(String(entry.entry_date))}`),
      [text("Narration", HEADER), text(String(entry.narration ?? "—"))],
      [text("Reference", HEADER), text(String(entry.reference_no ?? "—"))],
      [],
      [
        text("Account Code", HEADER),
        text("Account Name", HEADER),
        text("Description", HEADER),
        text("Debit", HEADER),
        text("Credit", HEADER),
      ],
      ...lines.map(
        (line): Cell[] => [
          text(String(line.account_code)),
          text(String(line.account_name)),
          line.description ?? null,
          moneyOrBlank(Number(line.debit)),
          moneyOrBlank(Number(line.credit)),
        ],
      ),
      [null, null, text("Totals", TOTAL), money(totalDebit, TOTAL), money(totalCredit, TOTAL)],
    ];

    return {
      fileName: `journal-voucher_${voucherNumber}.xlsx`,
      buffer: await this.write([
        {
          data,
          sheet: "Journal Voucher",
          columns: [
            { width: 14 },
            { width: 34 },
            { width: 40 },
            { width: 14 },
            { width: 14 },
          ],
          stickyRowsCount: 8,
        },
      ]),
    };
  }

  // --- one builder per report, shared by the single and combined workbooks ---

  private async trialBalanceSheet(options: DateRangeOptions & { showUnpriced?: boolean }): Promise<SheetSpec> {
    const report = await this.reports.trialBalance(options);
    // A dated report has no shelf to value: the stock memo lines would be
    // rebuilt from the movement history, which does not record it.
    const showStock = !options.to;
    // Same organization as the CoA page: type sections in CoA order, accounts
    // nested under their parent, and a closing subtotal per section.
    const sections = layoutTrialBalance(report.rows);
    // Party sub-ledgers behind Receivable / Payable, printed as their own bands.
    const balances = await this.reports.partyBalances(
      options.from ?? undefined,
      options.to ?? undefined,
    );
    const partyBands: SheetData = [
      { label: "Customers", partyType: "CUSTOMER" },
      { label: "Suppliers", partyType: "SUPPLIER" },
    ].flatMap(({ label, partyType }): SheetData => {
      const rows = balances
        .filter((row) => row.partyType === partyType)
        .filter((row) =>
          [row.opening, row.debit, row.credit, row.balance].some((value) => value !== 0),
        )
        .sort((a, b) => a.name.localeCompare(b.name));
      if (rows.length === 0) return [];
      const total = (pick: (row: (typeof rows)[number]) => number): number =>
        rows.reduce((sum, row) => sum + pick(row), 0);
      return [
        [text(`${label.toUpperCase()} (${rows.length})`, SECTION)],
        ...rows.map((row): Cell[] => [
          text(row.code),
          text(row.name),
          text(partyType, MUTED),
          money(Math.max(row.opening, 0)),
          money(Math.max(-row.opening, 0)),
          money(row.debit),
          money(row.credit),
          money(Math.max(row.balance, 0)),
          money(Math.max(-row.balance, 0)),
        ]),
        [
          null,
          text(`Total ${label}`, TOTAL),
          null,
          null,
          null,
          null,
          null,
          money(total((row) => Math.max(row.balance, 0)), TOTAL),
          money(total((row) => Math.max(-row.balance, 0)), TOTAL),
        ],
        [],
      ];
    });
    const data: SheetData = [
      ...heading("Trial Balance", periodLabel(options.from, options.to)),
      [
        text("Account Code", HEADER),
        text("Account Name", HEADER),
        text("Type", HEADER),
        text("Opening Debit", HEADER),
        text("Opening Credit", HEADER),
        text("Period Debit", HEADER),
        text("Period Credit", HEADER),
        text("Closing Debit", HEADER),
        text("Closing Credit", HEADER),
      ],
      ...sections.flatMap((section): SheetData => [
        [text(`${section.label.toUpperCase()} (${section.rows.length})`, SECTION)],
        ...section.rows.flatMap((row): SheetData => {
          const tags = row.tagBreakdown ?? [];
          // level 1 tucks a line under the memo line above it, e.g. a tag
          // breaking down the "In stock" total.
          const memo = (label: string, value: number, level = 0): Cell[] => [
            null,
            text(label, { ...MUTED, indent: row.depth * 2 + 2 + level * 2 }),
            null,
            null,
            null,
            null,
            null,
            money(value, MUTED),
            null,
          ];
          const stock = tags.reduce((total, tag) => total + tag.value, 0);
          const sold = row.soldValue;
          const used = row.usedValue;
          // Finished goods: the account should equal sold + still-on-shelf.
          const expectedInStock = sold == null ? row.closingDebit : row.closingDebit - sold;
          return [
            [
              text(row.displayCode),
              text(row.accountName, {
                indent: row.depth * 2,
                ...(row.hasChildren ? { fontWeight: "bold" } : {}),
              }),
              text(row.accountType),
              money(row.openingDebit),
              money(row.openingCredit),
              money(row.debit),
              money(row.credit),
              money(row.closingDebit),
              money(row.closingCredit),
            ],
            // Finished goods split into already-sold cost and what is on hand;
            // the other inventory accounts keep their per-tag lines. A dated
            // report has no tag breakdown, so the stock lines drop out.
            ...(sold != null
              ? [memo("↳ Sold FG (per invoices)", sold)]
              : used != null
                ? [
                    ...(row.purchasedValue != null
                      ? [memo("↳ Purchases (invoices)", row.purchasedValue)]
                      : []),
                    memo("↳ Consumed by orders", used),
                    ...(showStock && tags.length > 0 ? [memo("↳ In stock", stock)] : []),
                    ...tags.map((tag): Cell[] => memo(`· ${tag.name}`, tag.value, 1)),
                  ]
                : tags.map((tag): Cell[] => memo(`↳ ${tag.name}`, tag.value))),
            // The memo block ends with the stock-vs-GL gap, once per account.
            ...(showStock && tags.length > 0
              ? [memo("Difference (stock - GL)", stock - expectedInStock)]
              : []),
            // Opt-in: items behind the figure whose unit costs nothing.
            ...(options.showUnpriced === true && row.unpricedItems?.length
              ? [
                  memo(`Unpriced items (${row.unpricedItems!.length})`, 0),
                  ...row.unpricedItems!.map(
                    (item) =>
                      memo(`  ${item.name}`, item.quantity, 1),
                  ),
                ]
              : []),
          ];
        }),
        [
          null,
          text(`Total ${section.label}`, TOTAL),
          null,
          null,
          null,
          null,
          null,
          money(section.closingDebit, TOTAL),
          money(section.closingCredit, TOTAL),
        ],
        [],
      ]),
      ...partyBands,
      [
        null,
        null,
        text("Closing totals", TOTAL),
        null,
        null,
        null,
        null,
        money(report.totalDebit, TOTAL),
        money(report.totalCredit, TOTAL),
      ],
      [],
      [
        text("Balanced", TOTAL),
        text(report.balanced ? "YES" : "NO", TOTAL),
        ...(report.balanced ? [] : [text("Debits and credits differ — investigate", MUTED)]),
      ],
      [],
      [text("MATERIAL SUMMARY (INFORMATIONAL)", SECTION)],
      ...(
        [
          ["Raw Material Purchase (invoices)", report.materials.rawPurchase, false],
          ["Packing Material Purchase (invoices)", report.materials.packingPurchase, false],
          ["Raw Material Consumed", report.materials.rawConsumed, true],
          ["Packing Material Consumed", report.materials.packingConsumed, true],
        ] as Array<[string, number, boolean]>
      ).map(([label, value, bold]): Cell[] => [
        null,
        text(label, bold ? { fontWeight: "bold" } : MUTED),
        null,
        null,
        null,
        null,
        null,
        money(value, MUTED),
        null,
      ]),
      [
        null,
        text(
          "Purchases from invoice lines plus journal vouchers; consumption from production/packing entries. Not included in the totals above.",
          MUTED,
        ),
      ],
    ];

    return {
      data,
      sheet: "Trial Balance",
      columns: TRIAL_BALANCE_COLUMNS,
      stickyRowsCount: 6,
      orientation: "landscape",
    };
  }

  /** The printed P&L face: the same lines, wording and notes the screen shows. */
  private async plSummarySheet(options: DateRangeOptions): Promise<SheetSpec> {
    const report = await this.customReports.build("PL", options);
    const data: SheetData = [
      ...heading("Profit & Loss", periodLabel(options.from, options.to)),
      [
        text("Description", HEADER),
        text("Amount", HEADER),
        text("Dr/Cr", HEADER),
        text("Note", HEADER),
      ],
      ...(report.face ?? []).map((line): Cell[] => {
        const style: Style = line.bold ? TOTAL : {};
        return [
          text(line.label, { indent: (line.depth ?? 0) * 2, ...style }),
          line.noAmount ? null : money(line.value, style),
          line.noAmount || !line.side ? null : text(line.side, style),
          text(line.note ?? "", style),
        ];
      }),
    ];
    return {
      data,
      sheet: "Profit & Loss",
      columns: [{ width: 46 }, { width: 16 }, { width: 8 }, { width: 10 }],
      stickyRowsCount: 6,
    };
  }

  private profitAndLossSheet(options: DateRangeOptions): Promise<SheetSpec> {
    return this.plSummarySheet(options);
  }

  private async balanceSheetSheet(asAt: string | null): Promise<SheetSpec> {
    const report = await this.customReports.build("BS", { asAt });
    const data: SheetData = [
      ...heading("Balance Sheet", asAt ? `as at ${formatDayMonthYear(asAt)}` : "as at today (all posted entries)"),
      [text("Metric", HEADER), text("Amount", HEADER), text("Dr/Cr", HEADER)],
    ];
    const face = report.bsFace;
    if (face) {
      for (const line of bsFaceLines(face)) {
        const style: Style = line.noAmount
          ? { fontWeight: "bold" }
          : line.bold
            ? TOTAL
            : HEADING_PLAIN;
        data.push([
          text(line.label, { indent: (line.depth ?? 0) * 2, ...style }),
          line.noAmount ? null : money(line.value, style),
          line.noAmount || !line.side ? null : text(line.side, style),
        ]);
      }
      data.push([]);
      data.push([text("Balanced", TOTAL), text(face.balanced ? "YES" : "NO", TOTAL), null]);
    }
    return { data, sheet: "Balance Sheet", columns: THREE_COLUMN, stickyRowsCount: 6 };
  }

  private async cashBookSheet(options: DateRangeOptions): Promise<SheetSpec> {
    const entries = await this.reports.cashBook(options.from ?? undefined, options.to ?? undefined);
    return {
      data: [
        ...heading("Cash Book — all cash accounts", periodLabel(options.from, options.to)),
        ledgerHeaderRow(),
        ...ledgerRows(entries),
        ...ledgerFooter(entries),
      ],
      sheet: "Cash Book",
      columns: LEDGER_COLUMNS,
      stickyRowsCount: 6,
      orientation: "landscape",
    };
  }

  private async partyLedgerSheet(
    partyId: number,
    partyName: string,
    partyCode: string | null,
    options: DateRangeOptions,
  ): Promise<SheetSpec> {
    const entries = await this.reports.partyLedger(
      partyId,
      options.from ?? undefined,
      options.to ?? undefined,
    );
    return {
      data: [
        ...heading(
          `Party Ledger — ${partyName} (${partyCode ?? "no code"})`,
          periodLabel(options.from, options.to),
        ),
        ledgerHeaderRow(),
        ...ledgerRows(entries),
        ...ledgerFooter(entries),
      ],
      sheet: "Party Ledger",
      columns: LEDGER_COLUMNS,
      stickyRowsCount: 6,
      orientation: "landscape",
    };
  }

  /** Write one workbook from the given sheets. */
  private async write(sheets: SheetSpec[]): Promise<Buffer> {
    return writeXlsxFile(sheets).toBuffer();
  }
}
