import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/http/app.js";
import { AccountService } from "../src/services/accountService.js";
import { AccountingService } from "../src/services/accountingService.js";
import {
  CustomReportService,
  NET_PROFIT_ACCOUNT_ID,
  OPENING_PROFIT_ACCOUNT_ID,
} from "../src/services/customReportService.js";
import { ReportService } from "../src/services/reportService.js";
import { ReportXlsx } from "../src/services/reportXlsx.js";
import { SalesInvoiceService } from "../src/services/salesInvoiceService.js";
import { insertRow } from "../src/repositories/base.js";
import { accountId, freshDb, type TestContext } from "./helpers/db.js";

let ctx: TestContext;
let custom: CustomReportService;
let reports: ReportService;
let accounting: AccountingService;
let accountService: AccountService;

beforeEach(async () => {
  ctx = await freshDb();
  custom = new CustomReportService(ctx.db);
  reports = new ReportService(ctx.db);
  accounting = new AccountingService(ctx.db);
  accountService = new AccountService(ctx.db);
});
afterEach(async () => {
  await ctx.db.close();
});

/** One cash sale, so revenue, COGS and stock all move. */
async function seedSale(): Promise<void> {
  const sales = new SalesInvoiceService(ctx.db);
  await sales.createSalesInvoice({
    customerId: ctx.ids.customerId,
    invoiceDate: "2026-10-08",
    paymentType: "CASH",
    items: [{ itemId: ctx.ids.itemId, quantity: 5, unitPrice: 150 }],
  });
}

describe("CustomReportService", () => {
  it("defaults to the chart-of-accounts P&L layout with its note numbers", async () => {
    const result = await custom.build("PL");

    // Buckets that renamed a group of accounts are gone: the chart's own
    // accounts print under their chart names.
    const names = result.headings.map((heading) => heading.name);
    expect(names).not.toContain("Sales - Net");
    expect(names).toContain("Sales Revenue");
    expect(names).toContain("Sales Returns & Allowances");
    const chartNames = new Set(
      (
        await ctx.db.all<{ account_name: string }>(
          "SELECT account_name FROM accounts WHERE company_id = 1 AND account_type IN ('REVENUE','EXPENSE')",
        )
      ).map((account) => account.account_name),
    );
    for (const heading of result.headings) {
      if (heading.kind !== "accounts" || heading.accountIds.length === 0) continue;
      // The virtual opening-profit line is not a chart account.
      if (heading.accountIds.some((id) => id <= 0)) continue;
      expect(chartNames.has(heading.name)).toBe(true);
    }
    expect([
      ...new Set(result.headings.flatMap((heading) => heading.note ?? [])),
    ]).toEqual(["20", "21", "22", "23", "24", "25", "26", "27", "28", "29"]);
    expect(result.face?.map((line) => line.label)).toEqual([
      "Cost of Sales",
      "Gross Profit/(Loss)",
      "Operating Expenses",
      "Administrative Expenses",
      "Selling & Distribution",
      "Operating Profit/(Loss)",
      "Other Income",
      "Financial Charges",
      "Others",
      "Profit/(Loss) Before Taxation",
      "Taxation (Current)",
      "Profit/(Loss) After Taxation",
      "Prior Year Adjustment",
      "Acc. Profit/(Loss) B/F (y/opening)",
      "Profit/(Loss) C/F to B/Sheet",
    ]);
    expect(result.balanced).toBeNull();
  });

  it("maps the default P&L categories and their excluded branches", async () => {
    const accountIdsByCode = new Map<string, number>();
    const codes = [
      "4000", "4100",
      "512", "511", "514", "6100", "5206", "520901", "520902", "520903", "520904",
      "540", "520905", "54", "56", "58", "33006", "59", "55", "34550003", "34550004",
      "5203", "34100", "34350", "52063", "52", "5202", "5205", "5207", "5208",
      "5209", "5210", "ACCOUNT-00017", "52022", "ACCOUNT-00014", "520906",
      "64008", "520910", "52102", "52101", "ACCOUNT-00013", "53",
    ];
    for (const code of codes) {
      const existing = await ctx.db.get<{ id: number }>(
        "SELECT id FROM accounts WHERE company_id = 1 AND account_code = ?",
        [code],
      );
      accountIdsByCode.set(
        code,
        existing?.id ??
          (
            await accountService.create({
              accountCode: code,
              accountName: `Test ${code}`,
              accountType: "EXPENSE",
            })
          ).id,
      );
    }
    const template = await custom.getTemplate("PL");
    const headingForAccount = (code: string) => {
      const accountIdValue = accountIdsByCode.get(code)!;
      return template.find(
        (heading) =>
          heading.kind === "accounts" && heading.accountIds.includes(accountIdValue),
      );
    };
    const noteOf = (code: string): string | undefined => headingForAccount(code)?.note;

    // Every account prints on its own chart line, under the note the printed
    // statement assigns that section.
    expect(noteOf("4000")).toBe("20");
    expect(noteOf("4100")).toBe("20");
    expect(noteOf("512")).toBe("21");
    expect(noteOf("511")).toBe("21");
    expect(noteOf("514")).toBe("21");
    expect(noteOf("520901")).toBe("21");
    expect(noteOf("520905")).toBe("21");
    expect(noteOf("54")).toBe("21");
    expect(noteOf("56")).toBe("21");
    expect(noteOf("58")).toBe("21");
    expect(noteOf("33006")).toBe("21");
    expect(noteOf("59")).toBe("21");
    expect(noteOf("5203")).toBe("21");
    expect(noteOf("34100")).toBe("21");
    expect(noteOf("34350")).toBe("21");
    expect(noteOf("52063")).toBe("21");
    expect(noteOf("52")).toBe("22");
    expect(noteOf("5205")).toBe("22");
    expect(noteOf("5207")).toBe("22");
    expect(noteOf("5208")).toBe("22");
    expect(noteOf("5209")).toBe("22");
    expect(noteOf("ACCOUNT-00017")).toBe("22");
    expect(noteOf("6100")).toBe("23");
    expect(noteOf("5206")).toBe("23");
    expect(noteOf("520910")).toBe("23");
    expect(noteOf("5210")).toBe("25");
    expect(noteOf("52102")).toBe("25");
    expect(noteOf("52101")).toBe("25");
    expect(noteOf("ACCOUNT-00013")).toBe("25");
    expect(noteOf("53")).toBe("27");

    // No chart account is counted on two lines...
    const seen = new Map<number, number>();
    for (const heading of template) {
      if (heading.kind !== "accounts") continue;
      for (const accountIdValue of heading.accountIds) {
        seen.set(accountIdValue, (seen.get(accountIdValue) ?? 0) + 1);
      }
    }
    expect([...seen.values()].every((count) => count === 1)).toBe(true);

    // ... and a parent heading owns only its own balance: its direct children
    // are excluded because they print as their own chart lines. The material
    // headings are the exception — they keep their aggregate consumption line.
    for (const heading of template) {
      // Only the lines the expansion generated (`a<id>`) are own-balance keys.
      if (heading.kind !== "accounts" || !/^a\d+$/.test(heading.id)) continue;
      const children = await ctx.db.all<{ id: number }>(
        "SELECT id FROM accounts WHERE company_id = 1 AND parent_account_id = ?",
        [heading.accountIds[0]!],
      );
      expect(new Set(heading.excludedAccountIds ?? [])).toEqual(
        new Set(children.map((child) => child.id)),
      );
    }
  });

  it("keeps parent and child amounts in one heading only", async () => {
    const create = (accountCode: string, parentAccountId?: number) =>
      accountService.create({
        accountCode,
        accountName: `Test ${accountCode}`,
        accountType: "EXPENSE",
        parentAccountId,
      });
    const admin = await create("52");
    const salary = await create("5211", admin.id);
    const maintenance = await create("5202", admin.id);
    const auto = await create("52021", maintenance.id);
    const furniture = await create("52022", maintenance.id);
    const fees = await create("ACCOUNT-00017", admin.id);
    const finance = await create("5210", admin.id);
    const interest = await create("52101", finance.id);
    const bank = await create("52102", finance.id);
    const otherInterest = await create("ACCOUNT-00013", finance.id);
    const packing = await create("58");
    const bags = await create("33003", packing.id);
    const misc = await create("33006", packing.id);
    const cash = await accountId(ctx.db, "1000");
    const post = (accountIdValue: number, amount: number) =>
      accounting.createManualJournal({
        entryDate: "2026-10-10",
        narration: "default P&L mapping test",
        lines: [
          { accountId: accountIdValue, debit: amount, credit: 0 },
          { accountId: cash, debit: 0, credit: amount },
        ],
      });
    await post(salary.id, 100);
    await post(auto.id, 200);
    await post(furniture.id, 50);
    await post(fees.id, 60);
    await post(interest.id, 70);
    await post(bank.id, 30);
    await post(otherInterest.id, 20);
    await post(packing.id, 100);
    await post(bags.id, 200);
    await post(misc.id, 50);

    const result = await custom.build("PL", { from: "2026-10-01", to: "2026-10-31" });
    const values = Object.fromEntries(
      result.headings.map((heading) => [heading.id, heading.value]),
    );
    const valueOfAccount = (accountIdValue: number): number | undefined =>
      result.headings.find(
        (heading) =>
          heading.kind === "accounts" && heading.accountIds.includes(accountIdValue),
      )?.value;
    // Each chart account prints once, with its own balance.
    expect(valueOfAccount(salary.id)).toBe(100);
    expect(valueOfAccount(maintenance.id)).toBe(0);
    expect(valueOfAccount(auto.id)).toBe(200);
    expect(valueOfAccount(furniture.id)).toBe(50);
    expect(valueOfAccount(fees.id)).toBe(60);
    expect(valueOfAccount(interest.id)).toBe(70);
    expect(valueOfAccount(bank.id)).toBe(30);
    expect(valueOfAccount(otherInterest.id)).toBe(20);
    expect(values["administrative-expenses"]).toBe(410);
    expect(values["financial-charges"]).toBe(120);
    // The material headings carry the manufacturing orders' consumption value;
    // this test has no orders, so the book posting is not used there.
    expect(values["packing-material"]).toBe(0);
    expect(values["misc-cost"]).toBe(50);
    expect(result.unassigned.value).toBe(0);
  });

  it("upgrades an untouched legacy default template", async () => {
    const legacyIds = [
      "sales-net", "cost-of-sales", "gross-profit", "operating-expenses",
      "administrative-expenses", "selling-distribution", "operating-profit",
      "other-income", "financial-charges", "others", "profit-before-tax",
      "taxation-current", "profit-after-tax", "prior-year-adjustment",
      "accumulated-profit-bf", "profit-cf",
    ];
    await custom.saveTemplate("PL", {
      headings: legacyIds.map((id) => ({
        id,
        name: id === "cost-of-sales" ? "Cost Total" : id,
        kind: id === "accumulated-profit-bf" ? "accounts" : "subtotal",
        ...(id === "accumulated-profit-bf"
          ? { basis: "opening", accountIds: [OPENING_PROFIT_ACCOUNT_ID] }
          : { accountIds: [] }),
        parts: [],
      })),
    });

    const upgraded = await custom.getTemplate("PL");
    // The mapped default is expanded to the chart accounts, plus the totals.
    expect(upgraded.length).toBeGreaterThan(16);
    expect(upgraded.find((heading) => heading.id === "cost-of-sales")).toMatchObject({
      name: "Cost Total",
      note: "21",
      kind: "subtotal",
    });
    expect(upgraded.some((heading) => heading.id === "discount")).toBe(true);
  });

  it("calculates the P&L subtotals from selected accounts and opening B/F", async () => {
    const revenue = await accountId(ctx.db, "4000");
    const costOfSales = await accountId(ctx.db, "5000");
    const admin = await accountId(ctx.db, "6000");
    const selling = await accountService.create({
      accountName: "Promotion Test",
      accountType: "EXPENSE",
    });
    const retained = await accountId(ctx.db, "3100");
    const cash = await accountId(ctx.db, "1000");
    const otherIncome = await accountService.create({
      accountName: "Other Income Test",
      accountType: "REVENUE",
    });
    const finance = await accountService.create({
      accountName: "Finance Cost Test",
      accountType: "EXPENSE",
    });
    const others = await accountService.create({
      accountName: "Other Expense Test",
      accountType: "EXPENSE",
    });
    const tax = await accountService.create({
      accountName: "Current Tax Test",
      accountType: "EXPENSE",
    });

    const post = (entryDate: string, accountIdValue: number, amount: number) =>
      accounting.createManualJournal({
        entryDate,
        narration: "custom P&L test",
        lines: [
          { accountId: accountIdValue, debit: amount, credit: 0 },
          { accountId: cash, debit: 0, credit: amount },
        ],
      });
    const postCredit = (entryDate: string, accountIdValue: number, amount: number) =>
      accounting.createManualJournal({
        entryDate,
        narration: "custom P&L test",
        lines: [
          { accountId: cash, debit: amount, credit: 0 },
          { accountId: accountIdValue, debit: 0, credit: amount },
        ],
      });

    // Opening balances at 30 September: retained earnings 200, plus net profit 60.
    await postCredit("2026-09-30", retained, 200);
    await postCredit("2026-09-30", revenue, 100);
    await post("2026-09-30", costOfSales, 40);

    // October movement.
    await postCredit("2026-10-10", revenue, 1000);
    await post("2026-10-10", costOfSales, 300);
    await post("2026-10-10", admin, 100);
    await post("2026-10-10", selling.id, 50);
    await postCredit("2026-10-10", otherIncome.id, 40);
    await post("2026-10-10", finance.id, 20);
    await post("2026-10-10", others.id, 10);
    await post("2026-10-10", tax.id, 30);

    await custom.saveTemplate("PL", {
      headings: [
        { id: "sales-net", name: "Sales", kind: "accounts", accountIds: [revenue], parts: [] },
        {
          id: "cost-of-goods-sold",
          name: "Cost of goods sold",
          kind: "accounts",
          accountIds: [costOfSales],
          parts: [],
        },
        {
          id: "cost-of-sales",
          name: "Cost of sales",
          kind: "subtotal",
          accountIds: [],
          parts: [{ headingId: "cost-of-goods-sold", sign: 1 }],
        },
        {
          id: "gross-profit",
          name: "Gross profit",
          kind: "subtotal",
          accountIds: [],
          parts: [
            { headingId: "sales-net", sign: 1 },
            { headingId: "cost-of-sales", sign: -1 },
          ],
        },
        {
          id: "administrative-expenses",
          name: "Administrative expenses",
          kind: "accounts",
          accountIds: [admin],
          parts: [],
        },
        {
          id: "selling-distribution",
          name: "Selling & distribution",
          kind: "accounts",
          accountIds: [selling.id],
          parts: [],
        },
        {
          id: "operating-expenses",
          name: "Operating expenses",
          kind: "subtotal",
          accountIds: [],
          parts: [
            { headingId: "administrative-expenses", sign: 1 },
            { headingId: "selling-distribution", sign: 1 },
          ],
        },
        {
          id: "operating-profit",
          name: "Operating profit",
          kind: "subtotal",
          accountIds: [],
          parts: [
            { headingId: "sales-net", sign: 1 },
            { headingId: "cost-of-sales", sign: -1 },
            { headingId: "operating-expenses", sign: -1 },
          ],
        },
        {
          id: "other-income",
          name: "Other income",
          kind: "accounts",
          accountIds: [otherIncome.id],
          parts: [],
        },
        {
          id: "financial-charges",
          name: "Financial charges",
          kind: "accounts",
          accountIds: [finance.id],
          parts: [],
        },
        { id: "others", name: "Others", kind: "accounts", accountIds: [others.id], parts: [] },
        {
          id: "profit-before-tax",
          name: "Profit before tax",
          kind: "subtotal",
          accountIds: [],
          parts: [
            { headingId: "sales-net", sign: 1 },
            { headingId: "cost-of-sales", sign: -1 },
            { headingId: "operating-expenses", sign: -1 },
            { headingId: "other-income", sign: 1 },
            { headingId: "financial-charges", sign: -1 },
            { headingId: "others", sign: -1 },
          ],
        },
        {
          id: "taxation-current",
          name: "Taxation",
          kind: "accounts",
          accountIds: [tax.id],
          parts: [],
        },
        {
          id: "profit-after-tax",
          name: "Profit after tax",
          kind: "subtotal",
          accountIds: [],
          parts: [
            { headingId: "sales-net", sign: 1 },
            { headingId: "cost-of-sales", sign: -1 },
            { headingId: "operating-expenses", sign: -1 },
            { headingId: "other-income", sign: 1 },
            { headingId: "financial-charges", sign: -1 },
            { headingId: "others", sign: -1 },
            { headingId: "taxation-current", sign: -1 },
          ],
        },
        {
          id: "prior-year-adjustment",
          name: "Prior year adjustment",
          kind: "accounts",
          accountIds: [],
          parts: [],
        },
        {
          id: "accumulated-profit-bf",
          name: "Acc. profit B/F",
          kind: "accounts",
          basis: "opening",
          accountIds: [OPENING_PROFIT_ACCOUNT_ID, retained],
          parts: [],
        },
        {
          id: "profit-cf",
          name: "Profit C/F",
          kind: "subtotal",
          accountIds: [],
          parts: [
            { headingId: "sales-net", sign: 1 },
            { headingId: "cost-of-sales", sign: -1 },
            { headingId: "operating-expenses", sign: -1 },
            { headingId: "other-income", sign: 1 },
            { headingId: "financial-charges", sign: -1 },
            { headingId: "others", sign: -1 },
            { headingId: "taxation-current", sign: -1 },
            { headingId: "prior-year-adjustment", sign: 1 },
            { headingId: "accumulated-profit-bf", sign: 1 },
          ],
        },
      ],
    });

    const result = await custom.build("PL", {
      from: "2026-10-01",
      to: "2026-10-31",
    });
    const values = Object.fromEntries(
      result.headings.map((heading) => [heading.id, heading.value]),
    );
    expect(values).toMatchObject({
      "sales-net": 1000,
      // The book COGS account is replaced by order consumption (no orders here).
      "cost-of-sales": 0,
      "gross-profit": 1000,
      "administrative-expenses": 100,
      "selling-distribution": 50,
      "operating-expenses": 150,
      "operating-profit": 850,
      "other-income": 40,
      "financial-charges": 20,
      others: 10,
      "profit-before-tax": 860,
      "taxation-current": 30,
      "profit-after-tax": 830,
      "prior-year-adjustment": 0,
      "accumulated-profit-bf": 260,
      "profit-cf": 1090,
    });
    const bf = result.headings.find((heading) => heading.id === "accumulated-profit-bf");
    expect(bf?.rows.map((row) => [row.name, row.value])).toEqual([
      ["Opening profit/(loss) before period", 60],
      ["Retained Earnings", 200],
    ]);
    expect(result.unassigned.value).toBe(0);
  });

  it("values the P&L material cost of sales from manufacturing order consumption", async () => {
    const cash = await accountId(ctx.db, "1000");
    const revenue = await accountId(ctx.db, "4000");
    const waste = (
      await accountService.create({
        accountCode: "514",
        accountName: "Waste",
        accountType: "EXPENSE",
      })
    ).id;
    const post = (accountIdValue: number, debit: number, credit: number) =>
      accounting.createManualJournal({
        entryDate: "2026-11-10",
        narration: "order consumption P&L test",
        lines: [
          { accountId: accountIdValue, debit, credit },
          { accountId: cash, debit: credit, credit: debit },
        ],
      });
    await post(revenue, 0, 750);
    // A non-material cost of sales line stays on its ledger value.
    await post(waste, 50, 0);

    const rawItemId = await insertRow(ctx.db, "items", {
      company_id: 1,
      item_code: "RAW-ORD-1",
      item_name: "Order raw material",
      unit: "KG",
      item_type: "RAW_MATERIAL",
      purchase_price: 0,
      selling_price: 0,
      is_active: 1,
    });
    const packingItemId = await insertRow(ctx.db, "items", {
      company_id: 1,
      item_code: "PACK-ORD-1",
      item_name: "Order packing material",
      unit: "PCS",
      item_type: "PACKING_MATERIAL",
      purchase_price: 0,
      selling_price: 0,
      is_active: 1,
    });
    const bomId = await insertRow(ctx.db, "bill_of_materials", {
      company_id: 1,
      finished_item_id: rawItemId,
      bom_name: "Order consumption BOM",
      output_quantity: 1,
      phase: "FORMULATION",
      is_active: 1,
    });
    const consume = async (
      kind: "production" | "packing",
      itemId: number,
      quantity: number,
      unitCost: number,
      orderNumber: string,
    ): Promise<void> => {
      const batchId = await insertRow(ctx.db, "stock_batches", {
        item_id: itemId,
        warehouse_id: 1,
        batch_number: `OB-${orderNumber}`,
        purchase_price: unitCost,
        quantity_in_stock: 0,
        is_active: 1,
      });
      const orderId = await insertRow(
        ctx.db,
        kind === "production" ? "production_orders" : "packing_orders",
        {
          company_id: 1,
          warehouse_id: 1,
          order_number: orderNumber,
          bom_id: bomId,
          planned_quantity: 1,
          manufacturing_date: "2026-11-08",
          status: "COMPLETED",
        },
      );
      await insertRow(
        ctx.db,
        kind === "production" ? "production_consumption" : "packing_consumption",
        {
          [kind === "production" ? "production_order_id" : "packing_order_id"]: orderId,
          component_item_id: itemId,
          batch_id: batchId,
          quantity_consumed: quantity,
          unit_cost: unitCost,
        },
      );
    };
    await consume("production", rawItemId, 400, 1, "PO-ORD-1");
    await consume("packing", packingItemId, 100, 1, "PCO-ORD-1");

    const result = await custom.build("PL", { from: "2026-11-01", to: "2026-11-30" });
    const values = Object.fromEntries(
      result.headings.map((heading) => [heading.id, heading.value]),
    );
    const revenueHeading = result.headings.find(
      (heading) =>
        heading.kind === "accounts" && heading.accountIds.includes(revenue),
    );
    expect(revenueHeading?.value).toBe(750);
    expect(values).toMatchObject({
      "cost-of-goods-sold": 0,
      "raw-materials": 400,
      "packing-material": 100,
      "waste": 50,
      "cost-of-sales": 550,
      "gross-profit": 200,
    });
    // The printed face reports the same material value as the notes.
    expect(result.face?.find((line) => line.headingId === "cost-of-sales")?.value).toBe(550);

    // The trial balance prints note 21 as one grouped line with that same value,
    // and carries the difference against the books inside the sheet's totals.
    // Finished goods absorbs it but is not printed as its own line.
    const tb = await reports.trialBalance({ from: "2026-11-01", to: "2026-11-30" });
    const grouped = tb.rows.find((row) => row.accountName === "Cost of Revenue (note 21)")!;
    expect(grouped.debit - grouped.credit).toBe(550);
    expect(tb.rows.some((row) => row.accountCode === "514")).toBe(false);
    expect(tb.rows.some((row) => row.accountCode === "1220")).toBe(false);
    expect(tb.balanced).toBe(true);
  });

  it("counts a picked parent and its sub-accounts once", async () => {
    const parent = await accountService.create({ accountName: "Direct Costs", accountType: "EXPENSE" });
    const child = await accountService.create({
      accountName: "Packaging",
      accountType: "EXPENSE",
      parentAccountId: parent.id,
    });
    const cashId = await accountId(ctx.db, "1000");
    await accounting.createManualJournal({
      entryDate: "2026-10-10",
      narration: "packaging used",
      lines: [
        { accountId: child.id, debit: 100 },
        { accountId: cashId, credit: 100 },
      ],
    });

    await custom.saveTemplate("PL", {
      headings: [
        {
          id: "costs",
          name: "Costs",
          kind: "accounts",
          accountIds: [parent.id, child.id],
          parts: [],
        },
      ],
    });
    const both = await custom.build("PL");
    expect(both.headings[0]?.value).toBe(100);
    expect(
      both.headings[0]?.rows.map((row) => [row.name, row.depth, row.value, row.selected]),
    ).toEqual([
      ["Direct Costs", 0, 0, true],
      ["Packaging", 1, 100, true],
    ]);

    // Picking only the parent still covers the child's value and lines.
    await custom.saveTemplate("PL", {
      headings: [
        { id: "costs", name: "Costs", kind: "accounts", accountIds: [parent.id], parts: [] },
      ],
    });
    const parentOnly = await custom.build("PL");
    expect(parentOnly.headings[0]?.value).toBe(100);
    expect(parentOnly.headings[0]?.rows.map((row) => row.name)).toEqual([
      "Direct Costs",
      "Packaging",
    ]);
  });

  it("keeps unassigned accounts visible so the headings tie out", async () => {
    await seedSale();
    const revenueId = await accountId(ctx.db, "4000");
    await custom.saveTemplate("PL", {
      headings: [
        { id: "sales", name: "Sales", kind: "accounts", accountIds: [revenueId], parts: [] },
      ],
    });
    const standard = await reports.profitAndLoss();
    const result = await custom.build("PL");
    const headingTotal = result.headings.reduce((total, heading) => total + heading.value, 0);
    // Values keep their natural sign (revenue and expenses are both positive),
    // so nothing is lost: the whole report sums to revenue + expenses, and the
    // sign flip gives back the standard net profit.
    expect(headingTotal + result.unassigned.value).toBe(standard.revenue + standard.expenses);
    expect(headingTotal - result.unassigned.value).toBe(standard.netProfit);
    // Every expense account is unassigned, and the section says so.
    expect(result.unassigned.rows.length).toBeGreaterThan(0);
    expect(result.unassigned.rows.every((row) => row.value !== 0)).toBe(true);
  });

  it("allows an earlier subtotal but rejects a missing or forward one", async () => {
    await expect(
      custom.saveTemplate("PL", {
        headings: [
          {
            id: "total",
            name: "Total",
            kind: "subtotal",
            accountIds: [],
            parts: [{ headingId: "nope", sign: 1 }],
          },
        ],
      }),
    ).rejects.toThrow(/not an account heading or an earlier subtotal/);

    const saved = await custom.saveTemplate("PL", {
      headings: [
        { id: "first", name: "First", kind: "subtotal", accountIds: [], parts: [] },
        {
          id: "second",
          name: "Second",
          kind: "subtotal",
          accountIds: [],
          parts: [{ headingId: "first", sign: -1 }],
        },
      ],
    });
    expect(saved[1]?.parts).toEqual([{ headingId: "first", sign: -1 }]);

    await expect(
      custom.saveTemplate("PL", {
        headings: [
          {
            id: "second",
            name: "Second",
            kind: "subtotal",
            accountIds: [],
            parts: [{ headingId: "first", sign: 1 }],
          },
          { id: "first", name: "First", kind: "subtotal", accountIds: [], parts: [] },
        ],
      }),
    ).rejects.toThrow(/not an account heading or an earlier subtotal/);
  });

  it("rejects an account from another statement and round-trips a saved template", async () => {
    const cashId = await accountId(ctx.db, "1000");
    await expect(
      custom.saveTemplate("PL", {
        headings: [
          { id: "x", name: "X", kind: "accounts", accountIds: [cashId], parts: [] },
        ],
      }),
    ).rejects.toThrow(/cannot be used/);

    const revenueId = await accountId(ctx.db, "4000");
    await custom.saveTemplate("PL", {
      headings: [
        {
          id: "sales",
          name: " Sales ",
          kind: "accounts",
          accountIds: [revenueId, 999_999],
          parts: [],
        },
      ],
    });
    expect(await custom.getTemplate("PL")).toEqual([
      { id: "sales", name: "Sales", kind: "accounts", accountIds: [revenueId], parts: [] },
    ]);
  });

  it("balances the default balance sheet and matches the standard statement", async () => {
    await seedSale();
    const standard = await reports.balanceSheet();
    const result = await custom.build("BS");

    expect(result.balanced).toBe(true);
    const footer = new Map(result.footer.map((line) => [line.label, line.value]));
    expect(footer.get("Assets")).toBe(standard.assets);
    expect(footer.get("Liabilities")).toBe(standard.liabilities);
    expect(footer.get("Equity (incl. net profit)")).toBe(standard.equity);
    expect(footer.get("Net profit")).toBe(standard.netProfit);
    expect(result.unassigned.rows).toEqual([]);

    const equity = result.headings.find((heading) => heading.name === "Capital & earnings");
    expect(equity).toBeDefined();
    const netProfit = result.headings.find((heading) => heading.name === "Net profit (P&L)");
    expect(
      netProfit?.rows.some(
        (row) =>
          row.accountId === NET_PROFIT_ACCOUNT_ID && row.value === standard.netProfit,
      ),
    ).toBe(true);
  });

  it("writes the custom report as CSV and Excel", async () => {
    await seedSale();
    const csv = await custom.customCsv("PL");
    expect(csv).toContain("Custom Profit & Loss");
    expect(csv).toContain("Sales Revenue");
    expect(csv).toContain("Sales Returns & Allowances");
    expect(csv).toContain("Profit/(Loss) C/F to B/Sheet");
    expect(csv).toContain("Heading,Account Code,Account,Amount,Dr/Cr,Note");
    expect(csv).toContain("Sales Revenue,,,750.00,Cr,20");
    // The amount stays numeric; the side rides in its own column.
    expect(csv).toContain("Revenue,,,750.00,Cr,");
    expect(csv).toContain("Expenses,,,500.00,Dr,");

    const file = await new ReportXlsx(ctx.db).custom("PL");
    expect(file.fileName).toMatch(/^custom-profit-and-loss_/);
    expect(file.buffer.subarray(0, 2).toString()).toBe("PK");
  });

  it("omits the account detail from a summary-only export", async () => {
    await seedSale();
    const revenueId = await accountId(ctx.db, "4000");
    await custom.saveTemplate("PL", {
      headings: [
        { id: "sales", name: "Sales", kind: "accounts", accountIds: [revenueId], parts: [] },
      ],
    });

    const full = await custom.customCsv("PL");
    const summary = await custom.customCsv("PL", {}, false);
    // The summary is the fixed face the website shows; the full export keeps
    // the editable heading tree and prints its account rows underneath.
    expect(summary).toContain("Sales Revenue,,,750.00,Cr,20");
    expect(full).toContain("Sales,,,750.00");
    expect(full).toMatch(/,4000,/);
    expect(summary).not.toMatch(/,4000,/);
    // The face has no footer or unassigned block, so it cannot disagree with
    // the printed statement.
    expect(summary).not.toContain("Unassigned");
    expect(summary).not.toContain("\nRevenue,,,");
  });

  it("uses the same printed face in the all-reports CSV", async () => {
    await seedSale();
    const face = (await custom.build("PL")).face;
    const csv = await reports.exportAllCsv({}, face);

    expect(csv).toContain("Description,Amount,Dr/Cr,Note");
    expect(csv).toContain("Sales Revenue,750.00,Cr,20");
    expect(csv).toContain("Profit/(Loss) C/F to B/Sheet");
    expect(csv).not.toContain("Revenue (net of returns)");
  });

  it("bolds the proper section headings in the default template", async () => {
    const template = await custom.getTemplate("PL");
    const boldOf = (id: string) => template.find((heading) => heading.id === id)?.bold;
    expect(boldOf("cost-of-sales")).toBe(true);
    expect(boldOf("gross-profit")).toBe(true);
    expect(boldOf("profit-cf")).toBe(true);
    // Detail/category headings stay normal until the user ticks them.
    expect(boldOf("discount")).toBeFalsy();
    expect(boldOf("other-income")).toBeFalsy();
  });

  it("round-trips the per-heading bold flag", async () => {
    const saved = await custom.saveTemplate("PL", {
      headings: [
        { id: "sales", name: "Sales", kind: "accounts", accountIds: [], parts: [], bold: true },
        {
          id: "total",
          name: "Total",
          kind: "subtotal",
          accountIds: [],
          parts: [{ headingId: "sales", sign: 1 }],
          bold: false,
        },
      ],
    });
    expect(saved.find((heading) => heading.id === "sales")?.bold).toBe(true);
    expect(saved.find((heading) => heading.id === "total")?.bold).toBe(false);

    const reloaded = await custom.getTemplate("PL");
    expect(reloaded.find((heading) => heading.id === "sales")?.bold).toBe(true);
    expect(reloaded.find((heading) => heading.id === "total")?.bold).toBe(false);
  });

  it("carries the bold flag into the built report", async () => {
    const result = await custom.build("PL");
    expect(result.headings.find((heading) => heading.id === "cost-of-sales")?.bold).toBe(true);
    expect(result.headings.find((heading) => heading.id === "discount")?.bold).toBeFalsy();
  });
});

/**
 * The plain `/custom/:kind` route would swallow `pl.csv`, so the order of the
 * three GETs and the HTTP template round trip are worth one check.
 */
describe("custom report routes", () => {
  let server: Server;
  let baseUrl: string;
  let token: string;

  beforeEach(async () => {
    server = createApp(ctx.db).listen(0);
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    baseUrl = `http://127.0.0.1:${address.port}`;
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin123" }),
    });
    token = ((await res.json()) as { token: string }).token;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const get = (path: string): Promise<Response> =>
    fetch(`${baseUrl}${path}`, { headers: { authorization: `Bearer ${token}` } });

  it("serves the report, saves a template, and downloads CSV and Excel", async () => {
    await seedSale();
    const revenueId = await accountId(ctx.db, "4000");
    await accountService.create({
      accountCode: "33006",
      accountName: "Packing miscellaneous",
      accountType: "EXPENSE",
    });

    const initial = await get("/api/reports/custom/pl");
    expect(initial.status).toBe(200);
    const initialBody = (await initial.json()) as {
      headings: Array<{ id: string; excludedAccountIds?: number[] }>;
    };
    expect(initialBody.headings).toHaveLength(46);

    const roundTrip = await fetch(`${baseUrl}/api/reports/custom/pl`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ headings: initialBody.headings }),
    });
    expect(roundTrip.status).toBe(200);
    const roundTripBody = (await roundTrip.json()) as {
      headings: Array<{ id: string; note?: string; excludedAccountIds?: number[] }>;
    };
    expect(roundTripBody.headings).toHaveLength(initialBody.headings.length);
    expect(
      roundTripBody.headings.find((heading) => heading.id === "packing-material")
        ?.excludedAccountIds?.length,
    ).toBeGreaterThan(0);
    expect(
      roundTripBody.headings.find((heading) => heading.id === "packing-material")?.note,
    ).toBe("21");

    const saved = await fetch(`${baseUrl}/api/reports/custom/pl`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        headings: [
          { id: "sales", name: "Sales", kind: "accounts", accountIds: [revenueId], parts: [] },
        ],
      }),
    });
    expect(saved.status).toBe(200);
    expect(await (await get("/api/reports/custom/pl")).json()).toMatchObject({
      headings: [{ name: "Sales", value: 750 }],
    });

    const csv = await get("/api/reports/custom/pl.csv");
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-type")).toContain("text/csv");
    expect(await csv.text()).toContain("Sales");

    const xlsx = await get("/api/reports/custom/pl.xlsx");
    expect(xlsx.status).toBe(200);
    expect(Buffer.from(await xlsx.arrayBuffer()).subarray(0, 2).toString()).toBe("PK");

    expect((await get("/api/reports/custom/zz")).status).toBe(400);
  });

  it("serves all five reports from one request, matching the individual endpoints", async () => {
    await seedSale();
    const json = (path: string) => get(path).then((res) => res.json());
    const [trialBalance, profitAndLoss, balanceSheet, customPl, customBs] = await Promise.all([
      json("/api/reports/trial-balance"),
      json("/api/reports/profit-and-loss"),
      json("/api/reports/balance-sheet"),
      json("/api/reports/custom/pl"),
      json("/api/reports/custom/bs"),
    ]);
    const bundle = await json("/api/reports/all");
    expect(bundle).toEqual({ trialBalance, profitAndLoss, balanceSheet, customPl, customBs });
  });
});
