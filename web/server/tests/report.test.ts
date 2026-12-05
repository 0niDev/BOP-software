import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { insertRow } from "../src/repositories/base.js";
import { AccountingService } from "../src/services/accountingService.js";
import { AccountService } from "../src/services/accountService.js";
import { ItemService } from "../src/services/itemService.js";
import { ExpenseService } from "../src/services/expenseService.js";
import { PartyService } from "../src/services/partyService.js";
import { PaymentService } from "../src/services/paymentService.js";
import { ReportService } from "../src/services/reportService.js";
import { SalesInvoiceService } from "../src/services/salesInvoiceService.js";
import { accountId, freshDb, type TestContext } from "./helpers/db.js";

let ctx: TestContext;
let reports: ReportService;
let sales: SalesInvoiceService;
let payments: PaymentService;

beforeEach(async () => {
  ctx = await freshDb();
  reports = new ReportService(ctx.db);
  sales = new SalesInvoiceService(ctx.db);
  payments = new PaymentService(ctx.db);
});
afterEach(async () => {
  await ctx.db.close();
});

/** A cash sale plus a credit sale, so several accounts are in play. */
async function seedActivity(): Promise<void> {
  await sales.createSalesInvoice({
    customerId: ctx.ids.customerId,
    invoiceDate: "2026-10-08",
    paymentType: "CASH",
    items: [{ itemId: ctx.ids.itemId, quantity: 5, unitPrice: 150 }],
  });
  await sales.createSalesInvoice({
    customerId: ctx.ids.customerId,
    invoiceDate: "2026-10-09",
    paymentType: "CREDIT",
    items: [{ itemId: ctx.ids.itemId, quantity: 2, unitPrice: 150 }],
  });
}

describe("ReportService", () => {
  it("produces a trial balance that balances", async () => {
    await seedActivity();
    const result = await reports.trialBalance();
    expect(result.balanced).toBe(true);
    expect(result.totalDebit).toBe(result.totalCredit);
  });

  it("splits finished goods into sold and in stock on the trial balance", async () => {
    await seedActivity();
    const { rows } = await reports.trialBalance();
    const fg = rows.find((row) => row.accountCode === "1220");
    // 5 + 2 units on the invoices, billed at 150 each — one total, no item list.
    expect(fg?.soldValue).toBeCloseTo(1050, 2);

    // A sale that never relieved stock still counts as sold: the invoice says so.
    await ctx.db.run("UPDATE stock_batches SET quantity_in_stock = 0");
    const afterReset = await reports.trialBalance();
    expect(afterReset.rows.find((row) => row.accountCode === "1220")?.soldValue).toBeCloseTo(1050, 2);
    // Only finished goods get the sold memo line; material accounts get the
    // consumed one instead (nothing issued in this fixture, so it is zero).
    expect(rows.find((row) => row.accountCode === "1200")?.soldValue).toBeUndefined();
    expect(rows.find((row) => row.accountCode === "1200")?.usedValue).toBe(0);
    expect(rows.find((row) => row.accountCode === "1210")?.usedValue).toBe(0);
    expect(fg?.usedValue).toBeUndefined();

    // The memo line follows the report date.
    const early = await reports.trialBalance({ to: "2026-10-08" });
    expect(early.rows.find((row) => row.accountCode === "1220")?.soldValue).toBeCloseTo(750, 2);
  });

  it("sums manual journal vouchers per account head for a month", async () => {
    const accounting = new AccountingService(ctx.db);
    const cash = await accountId(ctx.db, "1000");
    const expense = await accountId(ctx.db, "6000");

    for (const amount of [100_000, 100_000, 100_000, 100_000, 200_000]) {
      await accounting.createManualJournal({
        entryDate: "2026-11-10",
        narration: "Head office expense",
        lines: [
          { accountId: expense, debit: amount },
          { accountId: cash, credit: amount },
        ],
      });
    }
    // A voucher in another month must stay out of November.
    await accounting.createManualJournal({
      entryDate: "2026-10-31",
      lines: [
        { accountId: expense, debit: 500 },
        { accountId: cash, credit: 500 },
      ],
    });

    const report = await reports.journalVoucherReport("2026-11-01", "2026-11-30");
    const expenseRow = report.rows.find((row) => row.accountId === expense);
    expect(expenseRow?.debit).toBeCloseTo(600_000, 2);
    expect(expenseRow?.credit).toBe(0);
    expect(expenseRow?.total).toBeCloseTo(600_000, 2);
    expect(expenseRow?.voucherCount).toBe(5);

    const cashRow = report.rows.find((row) => row.accountId === cash);
    expect(cashRow?.credit).toBeCloseTo(600_000, 2);

    expect(report.voucherCount).toBe(5);
    expect(report.totalDebit).toBeCloseTo(600_000, 2);
    expect(report.totalCredit).toBeCloseTo(600_000, 2);
    expect(report.total).toBeCloseTo(1_200_000, 2);
  });

  it("produces a balance sheet that balances after trading activity", async () => {
    await seedActivity();
    const sheet = await reports.balanceSheet();
    expect(sheet.balanced).toBe(true);
    // Assets = Liabilities + Equity (+ current-period profit).
    expect(sheet.assets).toBeCloseTo(sheet.liabilities + sheet.equity, 2);
  });

  it("shows a running balance in the party ledger and clears it on receipt", async () => {
    await sales.createSalesInvoice({
      customerId: ctx.ids.customerId,
      invoiceDate: "2026-10-08",
      paymentType: "CREDIT",
      notes: "Delivered to site A",
      items: [{ itemId: ctx.ids.itemId, quantity: 2, unitPrice: 150 }],
    });
    await payments.receivePayment({
      customerId: ctx.ids.customerId,
      amount: 300,
      paymentDate: "2026-10-10",
      paymentMethod: "CASH",
      notes: "Collected by hand",
    });

    const ledger = await reports.partyLedger(ctx.ids.customerId);
    expect(ledger).toHaveLength(2);
    expect(ledger[0]!.debit).toBe(300);
    expect(ledger[0]!.balance).toBe(300);
    expect(ledger[0]!.notes).toBe("Delivered to site A");
    expect(ledger[1]!.credit).toBe(300);
    expect(ledger[1]!.balance).toBe(0);
    expect(ledger[1]!.notes).toBe("Collected by hand");
  });

  it("prints the working behind a CoA group and its sub-accounts, date by date", async () => {
    const accounts = new AccountService(ctx.db);
    const accounting = new AccountingService(ctx.db);
    const root = await accounts.create({
      accountCode: "9100",
      accountName: "Factory",
      accountType: "EXPENSE",
    });
    const branch = await accounts.create({
      accountCode: "9101",
      accountName: "Factory Overheads",
      accountType: "EXPENSE",
      parentAccountId: root.id,
    });
    const group = await accounts.create({
      accountCode: "910101",
      accountName: "Wages",
      accountType: "EXPENSE",
      parentAccountId: branch.id,
    });
    const operators = await accounts.create({
      accountCode: "9101011",
      accountName: "Machine operators",
      accountType: "EXPENSE",
      parentAccountId: group.id,
      openingBalance: 500,
    });
    const helpers = await accounts.create({
      accountCode: "9101012",
      accountName: "Helpers",
      accountType: "EXPENSE",
      parentAccountId: group.id,
    });
    const cash = await accountId(ctx.db, "1000");

    await accounting.postJournalEntry({
      voucherType: "JOURNAL",
      entryDate: "2026-10-05",
      narration: "Wages before the period",
      lines: [
        { accountId: operators.id, debit: "200.00" },
        { accountId: cash, credit: "200.00" },
      ],
    });
    await accounting.postJournalEntry({
      voucherType: "JOURNAL",
      entryDate: "2026-10-12",
      narration: "Weekly wages",
      lines: [
        { accountId: helpers.id, debit: "300.00" },
        { accountId: cash, credit: "300.00" },
      ],
    });
    await accounting.postJournalEntry({
      voucherType: "JOURNAL",
      entryDate: "2026-10-20",
      narration: "Wages paid on the group itself",
      lines: [
        { accountId: group.id, debit: "50.00" },
        { accountId: cash, credit: "50.00" },
      ],
    });
    await accounting.postJournalEntry({
      voucherType: "JOURNAL",
      entryDate: "2026-10-25",
      narration: "Wage correction",
      lines: [
        { accountId: cash, debit: "100.00" },
        { accountId: operators.id, credit: "100.00" },
      ],
    });

    const report = await reports.accountLedger(group.id, "2026-10-10", "2026-10-31");
    expect(report.accountCode).toBe("910101");
    expect(report.level).toBe(3);
    expect(report.accountCount).toBe(3);
    // Stored opening 500 plus the 200 posted before the period.
    expect(report.openingBalance).toBe(700);
    expect(report.totalDebit).toBe(350);
    expect(report.totalCredit).toBe(100);
    expect(report.closingBalance).toBe(950);

    expect(report.entries[0]).toMatchObject({
      voucherType: "OPENING",
      date: "2026-10-10",
      debit: 700,
      credit: 0,
      balance: 700,
    });
    const line = report.entries.find((entry) => entry.description === "Weekly wages");
    expect(line?.accountCode).toBe("9101012");
    expect(line?.debit).toBe(300);
    expect(line?.balance).toBe(1000);
    expect(report.entries.at(-1)?.balance).toBe(950);

    // A report with no start date drops the opening into the first row at the
    // accounts' stored opening balances only.
    const full = await reports.accountLedger(group.id);
    expect(full.openingBalance).toBe(500);
    expect(full.totalDebit).toBe(550);
    expect(full.totalCredit).toBe(100);
    expect(full.closingBalance).toBe(950);
  });

  it("reports each party's closing balance for the Chart of Accounts", async () => {
    await seedActivity();
    const ledger = await reports.partyLedger(ctx.ids.customerId);
    const customer = (await reports.partyBalances()).find(
      (row) => row.partyId === ctx.ids.customerId,
    );

    expect(customer?.balance).toBe(ledger.at(-1)!.balance);
    // The demo customer has no linked account, so it falls back to A/R.
    expect(customer?.accountId).toBe(await accountId(ctx.db, "1100"));
  });

  it("records cash sales in the cash book", async () => {
    await sales.createSalesInvoice({
      customerId: ctx.ids.customerId,
      invoiceDate: "2026-10-08",
      paymentType: "CASH",
      items: [{ itemId: ctx.ids.itemId, quantity: 5, unitPrice: 150 }],
    });
    const book = await reports.cashBook();
    expect(book.length).toBeGreaterThan(0);
    const entry = book.find((e) => e.debit === 750)!;
    expect(entry).toBeDefined();
    expect(entry.balance).toBe(750);
  });

  it("reads cash held in sub-accounts of Cash in Hand, and only cash", async () => {
    const accounts = new AccountService(ctx.db);
    const accounting = new AccountingService(ctx.db);
    const cash = await accountId(ctx.db, "1000");
    const mill = await accounts.create({
      accountCode: "15810002",
      accountName: "Cash at Mills",
      accountType: "ASSET",
      parentAccountId: cash,
    });

    await accounting.postJournalEntry({
      voucherType: "JOURNAL",
      entryDate: "2026-10-10",
      narration: "Supplier paid from the mill cash",
      lines: [
        { accountId: await accountId(ctx.db, "2000"), debit: 400 },
        { accountId: mill.id, credit: 400 },
      ],
    });
    // A bank movement is not cash and must not join the cash book.
    await accounting.postJournalEntry({
      voucherType: "JOURNAL",
      entryDate: "2026-10-11",
      narration: "Supplier paid from the bank",
      lines: [
        { accountId: await accountId(ctx.db, "2000"), debit: 900 },
        { accountId: await accountId(ctx.db, "1010"), credit: 900 },
      ],
    });

    const book = await reports.cashBook();
    expect(book).toHaveLength(1);
    expect(book[0]!.credit).toBe(400);
    expect(book[0]!.balance).toBe(-400);
  });

  it("renders a trial balance CSV with opening/period/closing columns and totals", async () => {
    await seedActivity();
    const csv = await reports.trialBalanceCsv({ showZero: true });
    const lines = csv.split("\n");
    expect(lines[0]).toBe(
      "Account Code,Account Name,Type,Opening Debit,Opening Credit,Debit,Credit,Closing Debit,Closing Credit",
    );
    expect(lines[lines.length - 1]).toContain("TOTAL");
    // One header + one line per account + any inventory memo line + the
    // material summary block + the TOTAL line.
    const { rows } = await reports.trialBalance();
    const memoLines = rows.reduce((count, row) => {
      // Finished goods carry one total for what the invoices sold.
      if (row.soldValue != null) return count + 1;
      let linesForRow = count + (row.tagBreakdown?.length ? row.tagBreakdown.length + 1 : 0);
      if (row.purchasedValue != null) linesForRow += 1;
      // Raw and packing material also print what the orders consumed.
      if (row.usedValue != null) linesForRow += 1;
      return linesForRow;
    }, 0);
    expect(lines).toHaveLength(rows.length + memoLines + 6 + 2);
  });

  it("organizes the all-reports bundle's trial balance like the CoA", async () => {
    await seedActivity();
    const lines = (await reports.exportAllCsv()).split("\n");

    // One band per type, in CoA order, each closed by a subtotal row.
    const bands = lines
      .map((line) => /^([A-Z]+) \(\d+\)/.exec(line)?.[1])
      .filter((label): label is string => label !== undefined);
    expect(bands).toEqual(["ASSETS", "LIABILITIES", "EQUITY", "REVENUE", "EXPENSES"]);
    expect(lines.some((line) => line.startsWith(",Total Assets,"))).toBe(true);
    expect(lines.some((line) => line.startsWith(",Total Expenses,"))).toBe(true);
    // The grand total line is still the one the acceptance test reads.
    expect(lines.some((line) => line.startsWith(",,TOTAL,"))).toBe(true);
  });

  it("breaks inventory accounts down by tag, replaying membership as at the report end", async () => {
    const items = new ItemService(ctx.db);
    const raw = await items.create({
      itemName: "Raw Tagged",
      unit: "KG",
      itemType: "RAW_MATERIAL",
    });
    const opening = await items.addOpeningStock({ itemId: raw.id, quantity: 10, unitCost: 50 });
    // Backdate the receipt so a historical report sees the stock it carried then.
    await ctx.db.run("UPDATE stock_movements SET movement_date = '2024-01-01' WHERE batch_id = ?", [
      opening.batchId,
    ]);
    const tag = await items.createTag("bottle");
    await items.setTagItems(tag.id, { add: [raw.id] });

    const current = await reports.trialBalance();
    expect(current.rows.find((row) => row.accountCode === "1200")?.tagBreakdown).toEqual([
      { name: "bottle", value: 500 },
    ]);

    // Before the assignment the same stock is untagged.
    const before = await reports.trialBalance({ to: "2024-06-30" });
    expect(before.rows.find((row) => row.accountCode === "1200")?.tagBreakdown).toEqual([
      { name: "Untagged", value: 500 },
    ]);

    // Backdate the assignment: the report now sees the tag on that date.
    await ctx.db.run(
      "UPDATE item_tag_history SET changed_at = '2024-01-01 00:00:00' WHERE tag_id = ?",
      [tag.id],
    );
    const backdated = await reports.trialBalance({ to: "2024-06-30" });
    expect(backdated.rows.find((row) => row.accountCode === "1200")?.tagBreakdown).toEqual([
      { name: "bottle", value: 500 },
    ]);
  });

  it("shows a tag under every inventory account whose items carry it", async () => {
    const items = new ItemService(ctx.db);
    const raw = await items.create({
      itemName: "Raw X",
      unit: "KG",
      itemType: "RAW_MATERIAL",
    });
    await items.addOpeningStock({ itemId: raw.id, quantity: 10, unitCost: 50 });
    const tag = await items.createTag("bottle");
    await items.setTagItems(tag.id, { add: [raw.id, ctx.ids.itemId] });

    const tb = await reports.trialBalance();
    expect(tb.rows.find((row) => row.accountCode === "1200")?.tagBreakdown).toEqual([
      { name: "bottle", value: 500 },
    ]);
    // Finished goods carry no tag split any more: the report shows what sold.
    expect(tb.rows.find((row) => row.accountCode === "1220")?.tagBreakdown).toBeUndefined();
    const csv = await reports.trialBalanceCsv({ showZero: true });
    expect(csv).toContain("↳ bottle");
    // The memo block closes with the stock-vs-GL gap, using the account's own
    // (GL) closing balance rather than a second GL row.
    const rawRow = tb.rows.find((row) => row.accountCode === "1200")!;
    expect(csv).toContain("Difference (stock - GL)");
    expect(csv).toContain(`,${(500 - rawRow.closingDebit).toFixed(2)},`);
    expect(csv).not.toContain("GL balance");
  });

  it("scopes the trial balance to a period and carries earlier entries as opening", async () => {
    await seedActivity(); // cash sale 750 on 2026-10-08, credit sale 300 on 2026-10-09

    const scoped = await reports.trialBalance({ from: "2026-10-09", to: "2026-10-09" });
    expect(scoped.balanced).toBe(true);
    expect(scoped.totalDebit).toBe(scoped.totalCredit);

    const cash = scoped.rows.find((r) => r.accountCode === "1000")!;
    expect(cash.openingDebit).toBe(750);
    expect(cash.debit).toBe(0);
    expect(cash.credit).toBe(0);
    expect(cash.closingDebit).toBe(750);

    const receivable = scoped.rows.find((r) => r.accountCode === "1100")!;
    expect(receivable.openingDebit).toBe(0);
    expect(receivable.debit).toBe(300); // the credit sale lands in the period
    expect(receivable.closingDebit).toBe(300);

    // A range ending on the last posting date carries every entry, so its
    // closing columns must equal the unbounded report account by account.
    const all = await reports.trialBalance();
    const upToLast = await reports.trialBalance({ to: "2026-10-09" });
    expect(upToLast.totalDebit).toBe(all.totalDebit);
    expect(upToLast.totalCredit).toBe(all.totalCredit);
    expect(upToLast.rows.map((r) => r.closingDebit)).toEqual(
      all.rows.map((r) => r.closingDebit),
    );

    // A range stopping on day one excludes day two's entries.
    const firstDay = await reports.trialBalance({ to: "2026-10-08" });
    expect(firstDay.balanced).toBe(true);
    expect(firstDay.totalDebit).toBeLessThan(all.totalDebit);
    expect(firstDay.rows.find((r) => r.accountCode === "1100")!.closingDebit).toBe(0);
  });

  it("reports P&L for the requested period only", async () => {
    await seedActivity();

    const firstDay = await reports.profitAndLoss({ from: "2026-10-08", to: "2026-10-08" });
    expect(firstDay.revenue).toBe(750);
    expect(firstDay.expenses).toBe(500); // COGS of the 5-unit cash sale
    expect(firstDay.netProfit).toBe(250);

    const secondDay = await reports.profitAndLoss({ from: "2026-10-09", to: "2026-10-09" });
    expect(secondDay.revenue).toBe(300);
    expect(secondDay.expenses).toBe(200);
    expect(secondDay.netProfit).toBe(100);

    // Both days together equal the unbounded report.
    const all = await reports.profitAndLoss();
    expect(all.revenue).toBe(firstDay.revenue + secondDay.revenue);
    expect(all.expenses).toBe(firstDay.expenses + secondDay.expenses);
    expect(all.netProfit).toBe(firstDay.netProfit + secondDay.netProfit);
  });

  it("sums each party's spend per product across its invoices", async () => {
    const parties = new PartyService(ctx.db);
    const buyer = await parties.create({ name: "Product Buyer", partyType: "CUSTOMER" });
    await sales.createSalesInvoice({
      customerId: buyer.id,
      invoiceDate: "2030-01-01",
      paymentType: "CASH",
      items: [{ itemId: ctx.ids.itemId, quantity: 1, unitPrice: 100 }],
    });
    await sales.createSalesInvoice({
      customerId: buyer.id,
      invoiceDate: "2030-01-02",
      paymentType: "CASH",
      items: [{ itemId: ctx.ids.itemId, quantity: 2, unitPrice: 100 }],
    });

    const all = await reports.partyProductSales();
    const party = all.parties.find((p) => p.partyId === buyer.id);
    expect(party?.code).toBe(buyer.code);
    expect(party?.name).toBe("Product Buyer");
    // The same product bought twice is one row, summed.
    expect(party?.products).toHaveLength(1);
    expect(party?.products[0]?.value).toBe(300);
    expect(party?.total).toBe(300);
    expect(all.grandTotal).toBeCloseTo(
      all.parties.reduce((sum, p) => sum + p.total, 0),
      2,
    );

    // A second party makes sure the report does not collapse into one row.
    const other = await parties.create({ name: "Second Buyer", partyType: "CUSTOMER" });
    await sales.createSalesInvoice({
      customerId: other.id,
      invoiceDate: "2030-01-03",
      paymentType: "CASH",
      items: [{ itemId: ctx.ids.itemId, quantity: 5, unitPrice: 100 }],
    });
    const withBoth = await reports.partyProductSales();
    expect(withBoth.parties.map((p) => p.partyId).sort()).toEqual(
      [buyer.id, other.id].sort(),
    );
    expect(withBoth.grandTotal).toBe(800);

    // The date window keeps only the first invoice.
    const firstDay = await reports.partyProductSales("2030-01-01", "2030-01-01");
    expect(firstDay.parties.find((p) => p.partyId === buyer.id)?.total).toBe(100);
  });

  it("nets sales returns against the party's product sales", async () => {
    const parties = new PartyService(ctx.db);
    const buyer = await parties.create({ name: "Returning Buyer", partyType: "CUSTOMER" });
    await sales.createSalesInvoice({
      customerId: buyer.id,
      invoiceDate: "2030-01-01",
      paymentType: "CREDIT",
      items: [{ itemId: ctx.ids.itemId, quantity: 3, unitPrice: 100 }],
    });
    const recordReturn = async (number: string, date: string, quantity: number) => {
      const returnId = await insertRow(ctx.db, "sales_returns", {
        company_id: 1,
        return_number: number,
        party_id: buyer.id,
        return_date: date,
        total_amount: quantity * 100,
      });
      await insertRow(ctx.db, "sales_return_items", {
        return_id: returnId,
        item_id: ctx.ids.itemId,
        quantity,
        unit_cost: 100,
        destination: "INVENTORY",
        line_total: quantity * 100,
      });
    };
    await recordReturn("SR-TEST-1", "2030-01-02", 1);

    const all = await reports.partyProductSales();
    const party = all.parties.find((p) => p.partyId === buyer.id);
    expect(party?.products).toHaveLength(1);
    expect(party?.products[0]?.value).toBe(200); // 300 sold less 100 returned
    expect(party?.total).toBe(200);
    expect(all.grandTotal).toBe(200);

    // Returning more than was sold in the window leaves a negative value.
    await recordReturn("SR-TEST-2", "2030-01-03", 4);
    const afterMore = await reports.partyProductSales();
    expect(afterMore.parties.find((p) => p.partyId === buyer.id)?.total).toBe(-200);

    // Each side follows its own date: a window over the returns alone is negative.
    const returnsOnly = await reports.partyProductSales("2030-01-02", "2030-01-03");
    expect(returnsOnly.parties.find((p) => p.partyId === buyer.id)?.total).toBe(-500);
    expect(returnsOnly.grandTotal).toBe(-500);
  });

  it("values the balance sheet as at a date and stays balanced", async () => {
    await seedActivity();

    const asAtFirst = await reports.balanceSheet("2026-10-08");
    expect(asAtFirst.balanced).toBe(true);
    expect(asAtFirst.assets).toBeCloseTo(asAtFirst.liabilities + asAtFirst.equity, 2);
    expect(asAtFirst.netProfit).toBe(250); // only day one

    const asAtSecond = await reports.balanceSheet("2026-10-09");
    expect(asAtSecond.balanced).toBe(true);
    expect(asAtSecond.netProfit).toBe(350); // 250 + 100
    expect(asAtSecond.assets).toBeGreaterThan(asAtFirst.assets);
  });

  it("splits party balances into payables and receivables, flagging advances", async () => {
    // A receipt with no invoice leaves the customer in credit: they prepaid.
    await payments.receivePayment({
      customerId: ctx.ids.customerId,
      amount: 500,
      paymentDate: "2026-10-10",
      paymentMethod: "CASH",
    });
    // A supplier paid with no invoice is our advance to them.
    await payments.paySupplier({
      supplierId: ctx.ids.supplierId,
      amount: 400,
      paymentDate: "2026-10-11",
      paymentMethod: "CASH",
    });

    const rows = await reports.partyBalances();
    const customer = rows.find((row) => row.partyId === ctx.ids.customerId)!;
    expect(customer.balance).toBe(-500);
    expect(customer.side).toBe("PAYABLE");
    expect(customer.advance).toBe(true);
    expect(customer.credit).toBe(500);

    const supplier = rows.find((row) => row.partyId === ctx.ids.supplierId)!;
    expect(supplier.balance).toBe(400);
    expect(supplier.side).toBe("RECEIVABLE");
    expect(supplier.advance).toBe(true);
    expect(supplier.debit).toBe(400);
  });

  it("folds pre-period party lines into opening and keeps the closing", async () => {
    for (const date of ["2026-10-05", "2026-10-20"]) {
      await sales.createSalesInvoice({
        customerId: ctx.ids.customerId,
        invoiceDate: date,
        paymentType: "CREDIT",
        items: [{ itemId: ctx.ids.itemId, quantity: 2, unitPrice: 150 }],
      });
    }

    const period = (await reports.partyBalances("2026-10-10", "2026-10-31")).find(
      (row) => row.partyId === ctx.ids.customerId,
    )!;
    expect(period.opening).toBe(300);
    expect(period.debit).toBe(300);
    expect(period.credit).toBe(0);
    expect(period.balance).toBe(600);
    expect(period.side).toBe("RECEIVABLE");

    const firstHalf = (await reports.partyBalances("2026-10-01", "2026-10-10")).find(
      (row) => row.partyId === ctx.ids.customerId,
    )!;
    expect(firstHalf.opening).toBe(0);
    expect(firstHalf.debit).toBe(300);
    expect(firstHalf.balance).toBe(300);
  });

  it("reports the month's customer receipts by customer and method", async () => {
    await payments.receivePayment({
      customerId: ctx.ids.customerId,
      amount: 1000,
      paymentDate: "2026-10-05",
      paymentMethod: "CASH",
      notes: "Part payment",
    });
    await payments.receivePayment({
      customerId: ctx.ids.customerId,
      amount: 500,
      paymentDate: "2026-10-20",
      paymentMethod: "BANK",
    });
    // Outside the requested month: must not count.
    await payments.receivePayment({
      customerId: ctx.ids.customerId,
      amount: 700,
      paymentDate: "2026-09-30",
      paymentMethod: "CHEQUE",
    });

    const report = await reports.customerRecovery("2026-10-01", "2026-10-31");
    expect(report.receiptCount).toBe(2);
    expect(report.total).toBe(1500);
    expect(report.byMethod).toEqual({ CASH: 1000, BANK: 500, CHEQUE: 0 });
    expect(report.parties).toHaveLength(1);
    const customer = report.parties[0]!;
    expect(customer.partyId).toBe(ctx.ids.customerId);
    expect(customer.total).toBe(1500);
    expect(customer.receipts.map((receipt) => receipt.amount)).toEqual([1000, 500]);
    expect(customer.receipts[0]?.notes).toBe("Part payment");
  });

  it("reports the period's expenses per trial-balance account", async () => {
    const expenses = new ExpenseService(ctx.db);
    const admin = await accountId(ctx.db, "6000");
    const selling = await accountId(ctx.db, "6100");
    const unused = await accountId(ctx.db, "5000");

    await expenses.createExpense({
      accountId: admin,
      expenseDate: "2026-10-05",
      amount: 3000,
      paymentMethod: "CASH",
    });
    await expenses.createExpense({
      accountId: selling,
      expenseDate: "2026-10-06",
      amount: 500,
      paymentMethod: "BANK",
    });
    // Outside the period: must not appear.
    await expenses.createExpense({
      accountId: admin,
      expenseDate: "2026-09-30",
      amount: 200,
      paymentMethod: "CASH",
    });
    // A pay-later bill still debits the expense account, so the TB-based
    // report counts it like the Expenses section does.
    await expenses.createExpense({
      accountId: selling,
      expenseDate: "2026-10-10",
      amount: 700,
      paymentMethod: "CASH",
      payLater: true,
    });

    const report = await reports.expenseReport("2026-10-01", "2026-10-31");
    expect(report.count).toBe(2);
    expect(report.total).toBe(4200);

    const adminRow = report.rows.find((row) => row.accountId === admin)!;
    expect(adminRow.name).toBe("General & Administrative Expenses");
    expect(adminRow.amount).toBe(3000);
    expect(adminRow.level).toBe(1);
    expect(adminRow.code).not.toBe("");

    const sellingRow = report.rows.find((row) => row.accountId === selling)!;
    expect(sellingRow.amount).toBe(1200);

    // Zero-movement accounts are left out, like the printed Expenses section.
    expect(report.rows.some((row) => row.accountId === unused)).toBe(false);

    // No dates = every posted entry.
    const all = await reports.expenseReport();
    expect(all.count).toBe(2);
    expect(all.total).toBe(4400);
  });

  it("lists cost of goods sold by account and lists supplier payments", async () => {
    await seedActivity();
    await payments.paySupplier({
      supplierId: ctx.ids.supplierId,
      amount: 400,
      paymentDate: "2026-10-07",
      paymentMethod: "CASH",
    });

    const report = await reports.expenseReport("2026-10-01", "2026-10-31");

    // This chart has no note-21 account codes (511, 56, 58), so the trial
    // balance cannot group them and the expense report keeps COGS as one
    // account row instead of the consumed-by-order rows.
    const tb = await reports.trialBalance({ from: "2026-10-01", to: "2026-10-31" });
    const cogs = tb.rows.find((row) => row.accountCode === "5000")!;
    expect(report.rows.some((row) => row.kind === "COGS")).toBe(false);
    expect(
      report.rows.some((row) => row.kind === "ACCOUNT" && row.accountId === cogs.accountId),
    ).toBe(true);

    // The payment is its own party line, and is kept out of the expense total.
    const payment = report.partyPayments.find((row) => row.name === "Demo Supplier")!;
    expect(payment.amount).toBe(400);
    expect(report.partyPaymentsTotal).toBe(400);
    expect(report.total).toBeCloseTo(
      report.rows
        .filter((row) => row.kind !== "COGS" && !row.isHeading)
        .reduce((s, row) => s + row.amount, 0),
      2,
    );
    expect(report.monthTotals[9]).toBeCloseTo(report.total, 2);

    // The reconciliation's money out is the same cash movement the payment made.
    expect(report.reconciliation.outTotal).toBe(400);
  });

  it("nets a reversed manual voucher out of the parties paid", async () => {
    const accounting = new AccountingService(ctx.db);
    const cashId = await accountId(ctx.db, "1000");
    const expenseId = await accountId(ctx.db, "6000");
    const created = await accounting.createManualJournal({
      entryDate: "2026-10-20",
      narration: "Paid supplier",
      lines: [
        { accountId: expenseId, partyId: ctx.ids.supplierId, debit: 500 },
        { accountId: cashId, credit: 500 },
      ],
    });

    const before = await reports.expenseReport("2026-10-01", "2026-10-31");
    expect(before.partyPaymentsTotal).toBe(500);

    await accounting.reverseManualJournal(created.id, { reversalDate: "2026-10-25" });

    // The money went out and came straight back, so the party was not paid.
    const after = await reports.expenseReport("2026-10-01", "2026-10-31");
    expect(after.partyPayments).toEqual([]);
    expect(after.partyPaymentsTotal).toBe(0);
  });

  it("prints expense headings with a subtree subtotal", async () => {
    const parent = await accountId(ctx.db, "6000");
    const child = await insertRow(ctx.db, "accounts", {
      company_id: 1,
      account_code: "6001",
      account_name: "Office rent",
      parent_account_id: parent,
      account_type: "EXPENSE",
      opening_balance: 0,
      is_system_account: 0,
      is_active: 1,
    });
    const expenses = new ExpenseService(ctx.db);
    await expenses.createExpense({
      accountId: parent,
      expenseDate: "2026-10-03",
      amount: 100,
      paymentMethod: "CASH",
    });
    await expenses.createExpense({
      accountId: child,
      expenseDate: "2026-10-04",
      amount: 250,
      paymentMethod: "CASH",
    });

    const report = await reports.expenseReport("2026-10-01", "2026-10-31");
    const heading = report.rows.find((row) => row.accountId === parent)!;
    expect(heading.isHeading).toBe(true);
    expect(heading.amount).toBe(350);
    const childRow = report.rows.find((row) => row.accountId === child)!;
    expect(childRow.parentAccountId).toBe(parent);
    expect(childRow.isHeading).toBe(false);
    // Only the leaves add to the total.
    expect(report.total).toBe(350);
  });
});
