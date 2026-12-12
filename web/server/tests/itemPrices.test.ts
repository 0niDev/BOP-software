import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NotFoundError } from "../src/domain/errors.js";
import { insertRow } from "../src/repositories/base.js";
import { ItemService } from "../src/services/itemService.js";
import { closeDb, freshDb, type TestContext } from "./helpers/db.js";

let ctx: TestContext;
let items: ItemService;

beforeEach(async () => {
  ctx = await freshDb();
  items = new ItemService(ctx.db);
});
afterEach(async () => {
  await closeDb(ctx.db);
});

describe("ItemService.setPrices", () => {
  it("sets purchase prices on many items in one call", async () => {
    const first = await items.create({ itemName: "Raw A", itemType: "RAW_MATERIAL" });
    const second = await items.create({ itemName: "Pack B", itemType: "PACKING_MATERIAL" });

    const result = await items.setPrices([
      { id: first.id, purchasePrice: 12.5 },
      { id: second.id, purchasePrice: 3 },
    ]);
    expect(result).toEqual({ updated: 2 });

    const listed = await items.list();
    expect(listed.find((row) => row.id === first.id)?.purchase_price).toBe(12.5);
    expect(listed.find((row) => row.id === second.id)?.purchase_price).toBe(3);
  });

  it("rejects an unknown item id and updates nothing", async () => {
    const item = await items.create({ itemName: "Raw A", itemType: "RAW_MATERIAL" });

    await expect(
      items.setPrices([
        { id: item.id, purchasePrice: 5 },
        { id: 999_999, purchasePrice: 1 },
      ]),
    ).rejects.toBeInstanceOf(NotFoundError);

    expect((await items.get(item.id)).purchase_price).toBe(0);
  });
});

describe("ItemService.list unpriced", () => {
  it("prices opening stock from the last confirmed purchase when no cost is given", async () => {
    const item = await items.create({ itemName: "Bought Before", itemType: "RAW_MATERIAL" });
    const invoiceId = await insertRow(ctx.db, "purchase_invoices", {
      company_id: 1,
      warehouse_id: 1,
      invoice_number: "PI-BOUGHT",
      supplier_id: ctx.ids.supplierId,
      invoice_date: "2026-09-01",
      payment_type: "CASH",
      status: "CONFIRMED",
    });
    await insertRow(ctx.db, "purchase_invoice_items", {
      invoice_id: invoiceId,
      item_id: item.id,
      quantity: 5,
      unit_cost: 42,
      line_total: 210,
    });

    const result = await items.addOpeningStock({ itemId: item.id, quantity: 10 });
    expect(result.unitCost).toBe(42);
    expect(result.totalValue).toBe(420);
  });
  it("lists only items holding unpriced stock that no invoice can price", async () => {
    const rawStocked = await items.create({ itemName: "Raw Stocked", itemType: "RAW_MATERIAL" });
    const rawNoStock = await items.create({ itemName: "Raw No Stock", itemType: "RAW_MATERIAL" });
    const fgStocked = await items.create({ itemName: "FG Stocked", itemType: "FINISHED_GOOD" });
    const rawPriced = await items.create({ itemName: "Raw Priced Stock", itemType: "RAW_MATERIAL" });
    const rawOnInvoice = await items.create({ itemName: "Raw On Invoice", itemType: "RAW_MATERIAL" });

    const batch = async (itemId: number, price: number) =>
      insertRow(ctx.db, "stock_batches", {
        item_id: itemId,
        warehouse_id: 1,
        batch_number: `B-${itemId}`,
        purchase_price: price,
        quantity_in_stock: 5,
        is_active: 1,
      });
    await batch(rawStocked.id, 0);
    await batch(fgStocked.id, 0);
    await batch(rawPriced.id, 25);
    // Unpriced stock whose price is known from a purchase invoice: the app can
    // fetch it, so it is not a "missing price".
    await batch(rawOnInvoice.id, 0);
    const invoiceId = await insertRow(ctx.db, "purchase_invoices", {
      company_id: 1,
      warehouse_id: 1,
      invoice_number: "PI-STOCKED",
      supplier_id: ctx.ids.supplierId,
      invoice_date: "2026-09-01",
      payment_type: "CASH",
      status: "CONFIRMED",
    });
    await insertRow(ctx.db, "purchase_invoice_items", {
      invoice_id: invoiceId,
      item_id: rawOnInvoice.id,
      quantity: 5,
      unit_cost: 42,
      line_total: 210,
    });

    const listed = await items.list({ unpricedOnly: true });
    const ids = listed.map((row) => row.id).sort((a, b) => a - b);
    expect(ids).toEqual([rawStocked.id, fgStocked.id].sort((a, b) => a - b));
    expect(ids).not.toContain(rawNoStock.id);
  });

  it("reports the latest production/packing date that consumed the item", async () => {
    const raw = await items.create({ itemName: "Raw Consumed", itemType: "RAW_MATERIAL" });
    // Opening stock makes it qualify for the unpriced list.
    await items.addOpeningStock({ itemId: raw.id, quantity: 10 });
    const batch = await ctx.db.get<{ id: number }>(
      "SELECT id FROM stock_batches WHERE item_id = ? LIMIT 1",
      [raw.id],
    );

    const fg = await items.create({ itemName: "FG Output", itemType: "FINISHED_GOOD" });
    const bomId = await insertRow(ctx.db, "bill_of_materials", {
      company_id: 1,
      finished_item_id: fg.id,
      bom_name: "Consumption BOM",
    });

    const productionOrderId = await insertRow(ctx.db, "production_orders", {
      company_id: 1,
      warehouse_id: 1,
      order_number: "PO-1",
      bom_id: bomId,
      planned_quantity: 1,
      manufacturing_date: "2026-05-01",
    });
    await insertRow(ctx.db, "production_consumption", {
      production_order_id: productionOrderId,
      component_item_id: raw.id,
      batch_id: batch!.id,
      quantity_consumed: 1,
    });

    const packingOrderId = await insertRow(ctx.db, "packing_orders", {
      company_id: 1,
      warehouse_id: 1,
      order_number: "PK-1",
      bom_id: bomId,
      planned_quantity: 1,
      manufacturing_date: "2026-06-02",
    });
    await insertRow(ctx.db, "packing_consumption", {
      packing_order_id: packingOrderId,
      component_item_id: raw.id,
      batch_id: batch!.id,
      quantity_consumed: 1,
    });

    const listed = await items.list({ unpricedOnly: true });
    expect(listed.find((row) => row.id === raw.id)?.last_consumed_at).toBe("2026-06-02");

    // An item that was never consumed reports null.
    const never = await items.create({ itemName: "Raw Never", itemType: "RAW_MATERIAL" });
    await items.addOpeningStock({ itemId: never.id, quantity: 1 });
    const after = await items.list({ unpricedOnly: true });
    expect(after.find((row) => row.id === never.id)?.last_consumed_at).toBeNull();
  });
});
