import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ValidationError } from "../src/domain/errors.js";
import { insertRow } from "../src/repositories/base.js";
import { AccountingService } from "../src/services/accountingService.js";
import { ManufacturingService } from "../src/services/manufacturingService.js";
import { freshDb, type TestContext } from "./helpers/db.js";

let ctx: TestContext;
let mfg: ManufacturingService;
let accounting: AccountingService;
let rawItemId: number;
let packingItemId: number;

const DATE = "2026-10-08";

beforeEach(async () => {
  ctx = await freshDb();
  mfg = new ManufacturingService(ctx.db);
  accounting = new AccountingService(ctx.db);
  rawItemId = await insertRow(ctx.db, "items", {
    company_id: 1,
    item_code: "RM-1",
    item_name: "Raw Material 1",
    unit: "KG",
    item_type: "RAW_MATERIAL",
    purchase_price: 20,
    selling_price: 0,
    minimum_stock: 0,
    maximum_stock: 0,
    is_active: 1,
  });
  await insertRow(ctx.db, "stock_batches", {
    item_id: rawItemId,
    warehouse_id: 1,
    batch_number: "RM-1-BATCH",
    purchase_price: 20,
    quantity_in_stock: 100,
    is_active: 1,
  });
  packingItemId = await insertRow(ctx.db, "items", {
    company_id: 1,
    item_code: "PM-1",
    item_name: "Bottle 1 Lit",
    unit: "UNIT",
    item_type: "PACKING_MATERIAL",
    purchase_price: 2,
    selling_price: 0,
    minimum_stock: 0,
    maximum_stock: 0,
    is_active: 1,
  });
  await insertRow(ctx.db, "stock_batches", {
    item_id: packingItemId,
    warehouse_id: 1,
    batch_number: "PM-1-BATCH",
    purchase_price: 2,
    quantity_in_stock: 100,
    is_active: 1,
  });
});
afterEach(async () => {
  await ctx.db.close();
});

async function batchQty(batchNumber: string): Promise<number> {
  const row = await ctx.db.get<{ qty: number }>(
    "SELECT quantity_in_stock AS qty FROM stock_batches WHERE batch_number = ?",
    [batchNumber],
  );
  return row?.qty ?? 0;
}

/** A formulation BOM producing 10 units of "(Unpacked) Syrup" from 5 KG raw. */
async function formulationBom() {
  return mfg.createBom({
    bomName: "Syrup",
    outputQuantity: 10,
    components: [{ componentItemId: rawItemId, quantityRequired: 5 }],
  });
}

async function producedBulk(): Promise<{
  bom: { id: number; finishedItemId: number };
  order: { id: number };
}> {
  const bom = await formulationBom();
  const order = await mfg.createProductionOrder({
    bomId: bom.id,
    plannedQuantity: 10,
    manufacturingDate: DATE,
  });
  await mfg.startProduction(order.id);
  await mfg.produceProduction(order.id, { actualQuantity: 10, outputBatchNumber: "BULK-1" });
  return { bom, order };
}

describe("ManufacturingService — BOMs", () => {
  it("creates the (Unpacked) output item automatically for a formulation BOM", async () => {
    const bom = await formulationBom();
    const detail = await mfg.getBom(bom.id);
    expect(detail.bom.phase).toBe("FORMULATION");
    expect(bom.finishedItemId).not.toBe(ctx.ids.itemId);

    const item = await ctx.db.get<{ item_name: string; item_type: string; unit: string }>(
      "SELECT item_name, item_type, unit FROM items WHERE id = ?",
      [bom.finishedItemId],
    );
    expect(item?.item_name).toBe("(Unpacked) Syrup");
    expect(item?.item_type).toBe("FINISHED_GOOD");
    // Bulk is measured in the raw material's unit.
    expect(item?.unit).toBe("KG");
  });

  it("stores component quantities below a cent instead of rounding them to zero", async () => {
    const bom = await mfg.createBom({
      bomName: "Trace Mix",
      outputQuantity: 1_000_000,
      components: [{ componentItemId: rawItemId, quantityRequired: 0.0004 }],
      companyId: 1,
    });
    const detail = await mfg.getBom(bom.id);
    expect(detail.bom.output_quantity).toBe(1_000_000);
    expect(detail.components[0]?.quantity_required).toBe(0.0004);
  });

  it("reuses the (Unpacked) item when the same BOM name is created again", async () => {
    const first = await formulationBom();
    const second = await formulationBom().catch(() => null);
    expect(second).toBeNull(); // duplicate BOM name rejected
    const item = await ctx.db.get<{ id: number }>(
      "SELECT id FROM items WHERE item_name = '(Unpacked) Syrup'",
    );
    expect(item?.id).toBe(first.finishedItemId);
  });

  it("auto-generates a BOM name and names its output item after it", async () => {
    const bom = await mfg.createBom({
      outputQuantity: 10,
      components: [{ componentItemId: rawItemId, quantityRequired: 5 }],
    });
    expect(bom.bomName).toMatch(/^BOM-\d+$/);
    const item = await ctx.db.get<{ item_name: string }>(
      "SELECT item_name FROM items WHERE id = ?",
      [bom.finishedItemId],
    );
    expect(item?.item_name).toBe(`(Unpacked) ${bom.bomName}`);
    const { components } = await mfg.getBom(bom.id);
    expect(components).toHaveLength(1);
    expect(components[0]!.quantity_required).toBe(5);
  });

  it("marks a packing BOM from its finished-good component and requires the output item", async () => {
    const unpacked = await formulationBom();
    const packing = await mfg.createBom({
      bomName: "Syrup bottles",
      finishedItemId: ctx.ids.itemId,
      outputQuantity: 1,
      components: [
        { componentItemId: unpacked.finishedItemId, quantityRequired: 1 },
        { componentItemId: packingItemId, quantityRequired: 1 },
      ],
    });
    const detail = await mfg.getBom(packing.id);
    expect(detail.bom.phase).toBe("PACKING");
    expect(detail.bom.finished_item_id).toBe(ctx.ids.itemId);

    // A packing BOM without its output item is rejected.
    await expect(
      mfg.createBom({
        bomName: "No output",
        outputQuantity: 1,
        components: [{ componentItemId: packingItemId, quantityRequired: 1 }],
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    // More than one unpacked material is ambiguous.
    await expect(
      mfg.createBom({
        finishedItemId: ctx.ids.itemId,
        outputQuantity: 1,
        components: [
          { componentItemId: unpacked.finishedItemId, quantityRequired: 1 },
          { componentItemId: ctx.ids.itemId, quantityRequired: 1 },
        ],
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("rejects a BOM that mixes raw materials with packing or finished goods", async () => {
    await expect(
      mfg.createBom({
        outputQuantity: 10,
        components: [
          { componentItemId: rawItemId, quantityRequired: 5 },
          { componentItemId: packingItemId, quantityRequired: 1 },
        ],
      }),
    ).rejects.toThrow(/cannot mix raw materials/i);
  });

  it("renaming a formulation BOM leaves its (Unpacked) item untouched", async () => {
    const bom = await formulationBom();
    await mfg.updateBom(bom.id, {
      bomName: "Syrup v2",
      outputQuantity: 20,
      components: [{ componentItemId: rawItemId, quantityRequired: 3 }],
    });
    const updated = await mfg.getBom(bom.id);
    expect(updated.bom.bom_name).toBe("Syrup v2");
    expect(updated.bom.output_quantity).toBe(20);
    expect(updated.bom.finished_item_id).toBe(bom.finishedItemId);
    const item = await ctx.db.get<{ item_name: string }>(
      "SELECT item_name FROM items WHERE id = ?",
      [bom.finishedItemId],
    );
    expect(item?.item_name).toBe("(Unpacked) Syrup");
  });

  it("deletes an unused BOM and refuses one used by an order", async () => {
    const bom = await formulationBom();
    const order = await mfg.createProductionOrder({
      bomId: bom.id,
      plannedQuantity: 1,
      manufacturingDate: DATE,
    });
    await expect(mfg.deleteBom(bom.id)).rejects.toBeInstanceOf(ValidationError);
    await mfg.deleteProductionOrder(order.id);
    await mfg.deleteBom(bom.id);
    expect(await mfg.getBom(bom.id).catch(() => null)).toBeNull();
  });

  it("allows a deactivated BOM to be used for a production order", async () => {
    const bom = await formulationBom();
    await mfg.updateBom(bom.id, {
      outputQuantity: 10,
      components: [{ componentItemId: rawItemId, quantityRequired: 5 }],
      isActive: false,
    });
    expect((await mfg.listBoms(true)).some((row) => row.id === bom.id)).toBe(false);
    const order = await mfg.createProductionOrder({
      bomId: bom.id,
      plannedQuantity: 2,
      manufacturingDate: DATE,
    });
    expect(order.bomId).toBe(bom.id);
    await mfg.deleteProductionOrder(order.id);
  });
});

describe("ManufacturingService — production", () => {
  it("edits and deletes a draft production order", async () => {
    const bom = await formulationBom();
    const order = await mfg.createProductionOrder({
      bomId: bom.id,
      plannedQuantity: 1,
      manufacturingDate: DATE,
    });
    await mfg.updateProductionOrder(order.id, {
      bomId: bom.id,
      plannedQuantity: 7,
      manufacturingDate: "2026-10-09",
    });
    const { order: updated } = await mfg.getProductionOrder(order.id);
    expect(updated.planned_quantity).toBe(7);
    expect(updated.manufacturing_date).toBe("2026-10-09");

    await mfg.deleteProductionOrder(order.id);
    await expect(mfg.getProductionOrder(order.id)).rejects.toBeTruthy();
  });

  it("saves a manual run's per-item amounts as the per-unit BOM", async () => {
    const order = await mfg.createProductionOrder({
      bomName: "Ad hoc batch",
      plannedQuantity: 10,
      manufacturingDate: DATE,
      components: [{ componentItemId: rawItemId, quantityRequired: 2 }],
    });
    expect(order.orderNumber).toMatch(/^PO-\d+$/);

    const { bom, components } = await mfg.getBom(order.bomId);
    expect(bom.bom_name).toBe("Ad hoc batch");
    expect(bom.output_quantity).toBe(1);
    expect(bom.phase).toBe("FORMULATION");
    expect(components).toHaveLength(1);
    expect(components[0]!.quantity_required).toBe(2);
    const item = await ctx.db.get<{ item_name: string }>(
      "SELECT item_name FROM items WHERE id = ?",
      [order.finishedItemId],
    );
    expect(item?.item_name).toBe("(Unpacked) Ad hoc batch");

    await mfg.startProduction(order.id);
    // 2 KG per item over 10 items = 20 KG consumed @20.
    const result = await mfg.produceProduction(order.id, { actualQuantity: 10 });
    expect(result.productionCost).toBe(400);
    expect(await batchQty("RM-1-BATCH")).toBe(80);
  });

  it("rejects a manual run without totals or with a packing BOM", async () => {
    await expect(
      mfg.createProductionOrder({ plannedQuantity: 1, manufacturingDate: DATE }),
    ).rejects.toBeInstanceOf(ValidationError);

    const packing = await mfg.createBom({
      finishedItemId: ctx.ids.itemId,
      outputQuantity: 1,
      components: [{ componentItemId: packingItemId, quantityRequired: 1 }],
    });
    await expect(
      mfg.createProductionOrder({ bomId: packing.id, plannedQuantity: 1, manufacturingDate: DATE }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("produces unpacked stock, consumes raw materials and posts to inventory", async () => {
    const bom = await formulationBom();
    const order = await mfg.createProductionOrder({
      bomId: bom.id,
      plannedQuantity: 10,
      manufacturingDate: DATE,
    });
    await mfg.startProduction(order.id);
    const result = await mfg.produceProduction(order.id, {
      actualQuantity: 10,
      outputBatchNumber: "FG-PROD-1",
    });

    // 5 KG of raw at 20 => 100.
    expect(result.productionCost).toBe(100);
    expect(await batchQty("RM-1-BATCH")).toBe(95);

    const unpacked = await ctx.db.get<{ qty: number; purchase_price: number; item_id: number }>(
      "SELECT quantity_in_stock AS qty, purchase_price, item_id FROM stock_batches WHERE batch_number = 'FG-PROD-1'",
    );
    expect(unpacked?.qty).toBe(10);
    expect(unpacked?.purchase_price).toBe(10);
    expect(unpacked?.item_id).toBe(bom.finishedItemId);
    expect(await batchQty("DEMO-BATCH")).toBe(1000);

    const je = await accounting.getJournalEntry("production_orders", order.id);
    const lines = je!.lines as Array<{ account_code: string; debit: number; credit: number }>;
    expect(lines.find((l) => l.account_code === "1220")?.debit).toBe(100);
    expect(lines.find((l) => l.account_code === "1200")?.credit).toBe(100);
    expect(lines.reduce((a, l) => a + l.debit, 0)).toBe(
      lines.reduce((a, l) => a + l.credit, 0),
    );
  });

  it("refuses a run that needs more raw material than is on hand", async () => {
    const bom = await mfg.createBom({
      bomName: "Huge batch",
      outputQuantity: 1,
      components: [{ componentItemId: rawItemId, quantityRequired: 1000 }],
    });
    const order = await mfg.createProductionOrder({
      bomId: bom.id,
      plannedQuantity: 1,
      manufacturingDate: DATE,
    });
    await mfg.startProduction(order.id);
    await expect(mfg.produceProduction(order.id, { actualQuantity: 1 })).rejects.toThrow(
      /Not enough stock for this run — Raw Material 1: need 1000 KG, have 100 KG/,
    );
    // Nothing left the store and nothing was posted.
    expect(await batchQty("RM-1-BATCH")).toBe(100);
    expect((await mfg.getProductionOrder(order.id)).consumptions).toHaveLength(0);
    expect(await accounting.getJournalEntry("production_orders", order.id)).toBeNull();
  });

  it("consumes raw material oldest batch first, each layer at its own price", async () => {
    // A second receipt at a higher price: 100 KG at 20, then 20 KG at 30.
    await insertRow(ctx.db, "stock_batches", {
      item_id: rawItemId,
      warehouse_id: 1,
      batch_number: "RM-1-LATE",
      purchase_price: 30,
      quantity_in_stock: 20,
      is_active: 1,
    });
    const bom = await mfg.createBom({
      bomName: "Two price layers",
      outputQuantity: 1,
      components: [{ componentItemId: rawItemId, quantityRequired: 110 }],
    });
    const order = await mfg.createProductionOrder({
      bomId: bom.id,
      plannedQuantity: 1,
      manufacturingDate: DATE,
    });
    await mfg.startProduction(order.id);
    const produced = await mfg.produceProduction(order.id, { actualQuantity: 1 });

    // 100 KG from the 20-price batch, then the last 10 KG at 30.
    expect(produced.productionCost).toBe(2_300);
    expect(await batchQty("RM-1-BATCH")).toBe(0);
    expect(await batchQty("RM-1-LATE")).toBe(10);

    const { consumptions } = await mfg.getProductionOrder(order.id);
    expect(consumptions.map((row) => [row.quantity_consumed, row.unit_cost])).toEqual([
      [100, 20],
      [10, 30],
    ]);

    const je = await accounting.getJournalEntry("production_orders", order.id);
    const lines = je!.lines as Array<{ account_code: string; debit: number; credit: number }>;
    expect(lines.find((l) => l.account_code === "1200")?.credit).toBe(2_300);
  });

  it("costs an unpriced opening batch at what the item last cost on an invoice", async () => {
    // Opening stock with no price anywhere: only the purchase history knows.
    const itemId = await insertRow(ctx.db, "items", {
      company_id: 1,
      item_code: "RM-OPEN",
      item_name: "Opening Only",
      unit: "KG",
      item_type: "RAW_MATERIAL",
      purchase_price: 0,
      selling_price: 0,
      is_active: 1,
    });
    await insertRow(ctx.db, "stock_batches", {
      item_id: itemId,
      warehouse_id: 1,
      batch_number: "OPEN-RM-OPEN",
      purchase_price: 0,
      raw_unit_cost: 0,
      packing_unit_cost: 0,
      quantity_in_stock: 10,
      is_active: 1,
    });
    const invoiceId = await insertRow(ctx.db, "purchase_invoices", {
      company_id: 1,
      warehouse_id: 1,
      invoice_number: "PI-OPEN",
      supplier_id: ctx.ids.supplierId,
      invoice_date: "2026-09-01",
      payment_type: "CASH",
      status: "CONFIRMED",
    });
    await insertRow(ctx.db, "purchase_invoice_items", {
      invoice_id: invoiceId,
      item_id: itemId,
      quantity: 5,
      unit_cost: 42,
      line_total: 210,
    });

    const bom = await mfg.createBom({
      bomName: "Opening cost",
      outputQuantity: 1,
      components: [{ componentItemId: itemId, quantityRequired: 2 }],
    });
    const order = await mfg.createProductionOrder({
      bomId: bom.id,
      plannedQuantity: 1,
      manufacturingDate: DATE,
    });
    await mfg.startProduction(order.id);
    const produced = await mfg.produceProduction(order.id, { actualQuantity: 1 });

    expect(produced.productionCost).toBe(84);
    const { consumptions } = await mfg.getProductionOrder(order.id);
    expect(consumptions.map((row) => row.unit_cost)).toEqual([42]);
  });

  it("uses the last unit of stock and leaves the batch at zero", async () => {
    const bom = await mfg.createBom({
      bomName: "Use it all",
      outputQuantity: 1,
      components: [{ componentItemId: rawItemId, quantityRequired: 100 }],
    });
    const order = await mfg.createProductionOrder({
      bomId: bom.id,
      plannedQuantity: 1,
      manufacturingDate: DATE,
    });
    await mfg.startProduction(order.id);
    const produced = await mfg.produceProduction(order.id, { actualQuantity: 1 });
    expect(produced.productionCost).toBe(2_000);
    expect(await batchQty("RM-1-BATCH")).toBe(0);
    expect((await mfg.getProductionOrder(order.id)).consumptions).toHaveLength(1);
    expect(await accounting.getJournalEntry("production_orders", order.id)).not.toBeNull();
  });

  it("saves the run's own recipe on the order and skips a zero line", async () => {
    const otherRawId = await insertRow(ctx.db, "items", {
      company_id: 1,
      item_code: "RM-2",
      item_name: "Raw Material 2",
      unit: "KG",
      item_type: "RAW_MATERIAL",
      purchase_price: 10,
      selling_price: 0,
      minimum_stock: 0,
      maximum_stock: 0,
      is_active: 1,
    });
    const bom = await formulationBom();
    const order = await mfg.createProductionOrder({
      bomId: bom.id,
      plannedQuantity: 10,
      manufacturingDate: DATE,
      components: [
        { componentItemId: rawItemId, quantityRequired: 2 },
        { componentItemId: otherRawId, quantityRequired: 0 },
      ],
    });
    const detail = await mfg.getProductionOrder(order.id);
    expect(detail.order.bom_id).toBe(bom.id);
    expect(detail.components.map((c) => [c.componentItemId, c.quantityRequired])).toEqual([
      [rawItemId, 2],
      [otherRawId, 0],
    ]);

    await mfg.startProduction(order.id);
    await mfg.produceProduction(order.id, { actualQuantity: 10 });
    expect(await batchQty("RM-1-BATCH")).toBe(98); // 2 KG used, the 0 line is skipped

    // A non-raw line is not a production material, even at 0.
    await expect(
      mfg.createProductionOrder({
        bomId: bom.id,
        plannedQuantity: 1,
        manufacturingDate: DATE,
        components: [{ componentItemId: packingItemId, quantityRequired: 0 }],
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("reopens a completed production order: materials return, output batch is undone, draft again", async () => {
    const bom = await formulationBom();
    const order = await mfg.createProductionOrder({
      bomId: bom.id,
      plannedQuantity: 10,
      manufacturingDate: DATE,
    });
    await mfg.startProduction(order.id);
    await mfg.produceProduction(order.id, { actualQuantity: 10, outputBatchNumber: "FG-REOPEN-1" });
    expect(await batchQty("RM-1-BATCH")).toBe(95);

    await mfg.reopenProductionOrder(order.id);

    const { order: reopened } = await mfg.getProductionOrder(order.id);
    expect(reopened.status).toBe("DRAFT");
    expect(reopened.actual_quantity).toBe(0);
    expect(reopened.output_batch_number).toBeNull();
    expect(reopened.production_cost).toBe(0);
    expect(await batchQty("RM-1-BATCH")).toBe(100);

    const batch = await ctx.db.get<{ qty: number; active: number; movements: number }>(
      `SELECT b.quantity_in_stock AS qty, b.is_active AS active,
              (SELECT COUNT(*) FROM stock_movements WHERE batch_id = b.id) AS movements
         FROM stock_batches b WHERE b.batch_number = 'FG-REOPEN-1'`,
    );
    expect(batch?.qty).toBe(0);
    expect(batch?.active).toBe(0);
    expect(Number(batch?.movements)).toBe(0);
    const rows = await ctx.db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM production_consumption WHERE production_order_id = ?",
      [order.id],
    );
    expect(Number(rows?.n)).toBe(0);
    const entries = await ctx.db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM journal_entries WHERE source_table = 'production_orders' AND source_id = ?",
      [order.id],
    );
    // Original entry + the posted reversal.
    expect(Number(entries?.n)).toBe(2);

    // The unwound order can be edited and produced again.
    await mfg.updateProductionOrder(order.id, { bomId: bom.id, plannedQuantity: 5, manufacturingDate: DATE });
    await mfg.startProduction(order.id);
    const again = await mfg.produceProduction(order.id, { actualQuantity: 5, outputBatchNumber: "FG-REOPEN-2" });
    // 5 units * 0.5 KG * 20 = 50; 100 - 2.5 KG = 97.5.
    expect(again.productionCost).toBe(50);
    expect(await batchQty("RM-1-BATCH")).toBe(97.5);
  });

  it("re-aims a reopened order at a brand-new manual-run BOM", async () => {
    const bom = await formulationBom();
    const order = await mfg.createProductionOrder({
      bomId: bom.id,
      plannedQuantity: 10,
      manufacturingDate: DATE,
    });
    await mfg.startProduction(order.id);
    await mfg.produceProduction(order.id, { actualQuantity: 10 });
    await mfg.reopenProductionOrder(order.id);

    // Edit with no bomId at all: the quickie totals become a new per-unit BOM.
    await mfg.updateProductionOrder(order.id, {
      plannedQuantity: 4,
      manufacturingDate: DATE,
      bomName: "New recipe batch",
      components: [{ componentItemId: rawItemId, quantityRequired: 1 }],
    });
    const { order: edited } = await mfg.getProductionOrder(order.id);
    const detail = await mfg.getBom(edited.bom_id);
    expect(detail.bom.bom_name).toBe("New recipe batch");
    expect(detail.bom.finished_item_id).not.toBe(bom.finishedItemId);
    expect(detail.components.map((c) => c.quantity_required)).toEqual([1]);

    await mfg.startProduction(order.id);
    const produced = await mfg.produceProduction(order.id, { actualQuantity: 4 });
    // 4 items × 1 KG raw @20 → 80; raw stock 100 - 4 = 96.
    expect(produced.productionCost).toBe(80);
    expect(await batchQty("RM-1-BATCH")).toBe(96);
  });

  it("force-reopens an order whose bulk was already packed, leaving the output negative", async () => {
    const { bom, order } = await producedBulk();
    const packing = await mfg.createPackingOrder({
      packingBomName: "Uses the whole bulk",
      plannedQuantity: 10,
      manufacturingDate: DATE,
      outputItemId: ctx.ids.itemId,
      unpackedItemId: bom.finishedItemId,
      unpackedQuantity: 10,
      materials: [{ componentItemId: packingItemId, quantityRequired: 10 }],
    });
    await mfg.startPacking(packing.id);
    await mfg.packPackingOrder(packing.id, { outputBatchNumber: "FG-FORCED" });
    expect(await batchQty("BULK-1")).toBe(0);

    // The guard still refuses the ordinary reopen…
    await expect(mfg.reopenProductionOrder(order.id)).rejects.toBeInstanceOf(ValidationError);

    // …and force skips it instead of dead-ending the edit.
    await mfg.reopenProductionOrder(order.id, { force: true });
    const { order: reopened } = await mfg.getProductionOrder(order.id);
    expect(reopened.status).toBe("DRAFT");
    expect(await batchQty("RM-1-BATCH")).toBe(100);
    // The pack still refers to the bulk batch, so it goes negative rather than
    // disappearing. Re-producing replaces the undone output.
    expect(await batchQty("BULK-1")).toBe(-10);
    const bulk = await ctx.db.get<{ active: number; movements: number }>(
      `SELECT b.is_active AS active,
              (SELECT COUNT(*) FROM stock_movements WHERE batch_id = b.id) AS movements
         FROM stock_batches b WHERE b.batch_number = 'BULK-1'`,
    );
    expect(bulk?.active).toBe(1);
    expect(Number(bulk?.movements)).toBe(1); // the completed pack's consume line
    expect((await mfg.getPackingOrder(packing.id)).order.status).toBe("COMPLETED");
    expect(await batchQty("FG-FORCED")).toBe(10);
  });

  it("keeps a DRAFT order's components on the order, not in a new BOM", async () => {
    const bom = await formulationBom();
    const order = await mfg.createProductionOrder({
      bomId: bom.id,
      plannedQuantity: 10,
      manufacturingDate: DATE,
    });
    await mfg.startProduction(order.id);
    await mfg.produceProduction(order.id, { actualQuantity: 10 });
    await mfg.reopenProductionOrder(order.id);

    await mfg.updateProductionOrder(order.id, {
      bomId: bom.id,
      plannedQuantity: 10,
      manufacturingDate: DATE,
      components: [{ componentItemId: rawItemId, quantityRequired: 2 }],
    });

    const { order: edited, components } = await mfg.getProductionOrder(order.id);
    expect(edited.bom_id).toBe(bom.id);
    expect(components.map((c) => c.quantityRequired)).toEqual([2]);
    // No [ORDER-NUM] copy, and the shared recipe is untouched.
    expect(await mfg.listBoms(false)).toHaveLength(1);
    expect((await mfg.getBom(bom.id)).components.map((c) => c.quantity_required)).toEqual([5]);

    await mfg.startProduction(order.id);
    const produced = await mfg.produceProduction(order.id, { actualQuantity: 10 });
    // 10 output × 2 KG / 10 output-units × 20 = 40; raw stock 100 - 2 = 98.
    expect(produced.productionCost).toBe(40);
    expect(await batchQty("RM-1-BATCH")).toBe(98);
  });

  it("corrects a completed production order's header without touching stock or the journal", async () => {
    const { order } = await producedBulk();
    await mfg.createProductionOrder({
      bomId: (await mfg.getProductionOrder(order.id)).order.bom_id,
      plannedQuantity: 1,
      manufacturingDate: DATE,
      orderNumber: "PROD-TAKEN",
    });
    const before = await accounting.getJournalEntry("production_orders", order.id);

    await mfg.updateProductionOrderHeader(order.id, {
      orderNumber: "PROD-CORRECT",
      manufacturingDate: "2026-10-03",
      expiryDate: "2027-10-03",
      notes: "date corrected",
    });
    const { order: edited } = await mfg.getProductionOrder(order.id);
    expect(edited.order_number).toBe("PROD-CORRECT");
    expect(edited.manufacturing_date).toBe("2026-10-03");
    expect(edited.expiry_date).toBe("2027-10-03");
    expect(edited.notes).toBe("date corrected");
    expect(edited.status).toBe("COMPLETED");
    expect(await batchQty("RM-1-BATCH")).toBe(95);
    expect(await batchQty("BULK-1")).toBe(10);
    expect((await accounting.getJournalEntry("production_orders", order.id))?.lines).toEqual(
      before?.lines,
    );

    await expect(
      mfg.updateProductionOrderHeader(order.id, {
        orderNumber: "PROD-TAKEN",
        manufacturingDate: "2026-10-03",
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    await mfg.updateProductionOrderHeader(order.id, {
      orderNumber: "  ",
      manufacturingDate: "2026-11-03",
    });
    const { order: blank } = await mfg.getProductionOrder(order.id);
    expect(blank.order_number).toBe("PROD-CORRECT");
    expect(blank.manufacturing_date).toBe("2026-11-03");
  });
});

describe("ManufacturingService — packing", () => {
  it("corrects a completed order's number and dates without touching stock or the journal", async () => {
    const { bom } = await producedBulk();
    const packing = await mfg.createPackingOrder({
      packingBomName: "Header fix",
      plannedQuantity: 10,
      manufacturingDate: DATE,
      outputItemId: ctx.ids.itemId,
      unpackedItemId: bom.finishedItemId,
      unpackedQuantity: 10,
      materials: [{ componentItemId: packingItemId, quantityRequired: 10 }],
    });
    await mfg.createPackingOrder({
      bomId: packing.bomId,
      plannedQuantity: 1,
      manufacturingDate: DATE,
      orderNumber: "PCO-TAKEN",
    });
    await mfg.startPacking(packing.id);
    await mfg.packPackingOrder(packing.id, { outputBatchNumber: "FG-HEADER" });
    const before = await accounting.getJournalEntry("packing_orders", packing.id);

    await mfg.updatePackingOrderHeader(packing.id, {
      orderNumber: "PCO-CORRECT",
      manufacturingDate: "2026-10-03",
      expiryDate: "2027-10-03",
      notes: "date corrected",
    });

    const { order } = await mfg.getPackingOrder(packing.id);
    expect(order.order_number).toBe("PCO-CORRECT");
    expect(order.manufacturing_date).toBe("2026-10-03");
    expect(order.expiry_date).toBe("2027-10-03");
    expect(order.notes).toBe("date corrected");
    expect(order.status).toBe("COMPLETED");
    expect(order.production_cost).toBe(120);
    expect(await batchQty("BULK-1")).toBe(0);
    expect(await batchQty("PM-1-BATCH")).toBe(90);
    expect(await batchQty("FG-HEADER")).toBe(10);
    expect((await accounting.getJournalEntry("packing_orders", packing.id))?.lines).toEqual(
      before?.lines,
    );

    // A rename still has to be unique.
    await expect(
      mfg.updatePackingOrderHeader(packing.id, {
        orderNumber: "PCO-TAKEN",
        manufacturingDate: "2026-10-03",
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    // Blank keeps the current number.
    await mfg.updatePackingOrderHeader(packing.id, {
      orderNumber: "  ",
      manufacturingDate: "2026-11-03",
    });
    const { order: blank } = await mfg.getPackingOrder(packing.id);
    expect(blank.order_number).toBe("PCO-CORRECT");
    expect(blank.manufacturing_date).toBe("2026-11-03");
  });

  it("packs unpacked bulk with packing materials into finished goods", async () => {
    const { bom } = await producedBulk();
    const packing = await mfg.createPackingOrder({
      packingBomName: "Syrup bottles",
      plannedQuantity: 10,
      manufacturingDate: DATE,
      outputItemId: ctx.ids.itemId,
      unpackedItemId: bom.finishedItemId,
      unpackedQuantity: 10,
      materials: [{ componentItemId: packingItemId, quantityRequired: 10 }],
    });
    expect(packing.orderNumber).toMatch(/^PCO-\d+$/);

    const saved = await mfg.getBom(packing.bomId);
    expect(saved.bom.phase).toBe("PACKING");
    expect(saved.bom.finished_item_id).toBe(ctx.ids.itemId);
    expect(saved.bom.output_quantity).toBe(1);
    expect(saved.components).toHaveLength(2);
    // Per unit: 1 unit of unpacked bulk + 1 bottle.
    expect(saved.components.map((c) => c.quantity_required).sort()).toEqual([1, 1]);

    await mfg.startPacking(packing.id);
    const result = await mfg.packPackingOrder(packing.id, { outputBatchNumber: "FG-PACKED" });

    // Unpacked 10 @10 = 100, bottles 10 @2 = 20.
    expect(result.productionCost).toBe(120);
    expect(await batchQty("BULK-1")).toBe(0);
    expect(await batchQty("PM-1-BATCH")).toBe(90);

    const fg = await ctx.db.get<{ qty: number; purchase_price: number; item_id: number }>(
      "SELECT quantity_in_stock AS qty, purchase_price, item_id FROM stock_batches WHERE batch_number = 'FG-PACKED'",
    );
    expect(fg?.qty).toBe(10);
    expect(fg?.purchase_price).toBe(12);
    expect(fg?.item_id).toBe(ctx.ids.itemId);

    const { order } = await mfg.getPackingOrder(packing.id);
    expect(order.status).toBe("COMPLETED");
    expect(order.production_cost).toBe(120);

    const je = await accounting.getJournalEntry("packing_orders", packing.id);
    const lines = je!.lines as Array<{ account_code: string; debit: number; credit: number }>;
    expect(lines.find((l) => l.account_code === "1220")?.debit).toBe(120);
    expect(lines.find((l) => l.account_code === "1210")?.credit).toBe(20);
    expect(lines.reduce((a, l) => a + l.debit, 0)).toBe(
      lines.reduce((a, l) => a + l.credit, 0),
    );
  });

  it("splits packing material consumption across batches by price layer", async () => {
    const { bom } = await producedBulk();
    // 100 bottles at 2, then a later receipt at 3.
    await insertRow(ctx.db, "stock_batches", {
      item_id: packingItemId,
      warehouse_id: 1,
      batch_number: "PM-1-LATE",
      purchase_price: 3,
      quantity_in_stock: 1_000,
      is_active: 1,
    });
    const packing = await mfg.createPackingOrder({
      packingBomName: "Syrup bottles two prices",
      plannedQuantity: 10,
      manufacturingDate: DATE,
      outputItemId: ctx.ids.itemId,
      unpackedItemId: bom.finishedItemId,
      unpackedQuantity: 10,
      // 12 bottles per unit, 120 for the run.
      materials: [{ componentItemId: packingItemId, quantityRequired: 120 }],
    });
    await mfg.startPacking(packing.id);
    const result = await mfg.packPackingOrder(packing.id, { outputBatchNumber: "FG-TWO-PRICES" });

    // Bulk 10 @10 = 100; 100 bottles @2 = 200, then 20 bottles @3 = 60.
    expect(result.productionCost).toBe(360);
    expect(await batchQty("PM-1-BATCH")).toBe(0);
    expect(await batchQty("PM-1-LATE")).toBe(980);

    const { consumptions } = await mfg.getPackingOrder(packing.id);
    const bottles = consumptions.filter((row) => row.component_item_id === packingItemId);
    expect(bottles.map((row) => [row.quantity_consumed, row.unit_cost])).toEqual([
      [100, 2],
      [20, 3],
    ]);

    const fg = await ctx.db.get<{ purchase_price: number; packing_unit_cost: number }>(
      "SELECT purchase_price, packing_unit_cost FROM stock_batches WHERE batch_number = 'FG-TWO-PRICES'",
    );
    expect(fg?.purchase_price).toBe(36);
    expect(fg?.packing_unit_cost).toBe(26);
  });

  it("reopens a completed packing order and undoes its output batch", async () => {
    const { bom, order } = await producedBulk();
    const packing = await mfg.createPackingOrder({
      packingBomName: "Reopen pack",
      plannedQuantity: 10,
      manufacturingDate: DATE,
      outputItemId: ctx.ids.itemId,
      unpackedItemId: bom.finishedItemId,
      unpackedQuantity: 10,
      materials: [{ componentItemId: packingItemId, quantityRequired: 10 }],
    });
    await mfg.startPacking(packing.id);
    await mfg.packPackingOrder(packing.id, { outputBatchNumber: "FG-REOPEN-PCO" });
    const { order: completed } = await mfg.getPackingOrder(packing.id);
    expect(completed.status).toBe("COMPLETED");
    expect(await batchQty("PM-1-BATCH")).toBe(90);

    await mfg.reopenPackingOrder(packing.id);

    const { order: reopened } = await mfg.getPackingOrder(packing.id);
    expect(reopened.status).toBe("DRAFT");
    expect(reopened.actual_quantity).toBe(0);
    expect(reopened.output_batch_number).toBeNull();
    expect(await batchQty("PM-1-BATCH")).toBe(100);
    expect(await batchQty("BULK-1")).toBe(10);
    const batch = await ctx.db.get<{ active: number; movements: number }>(
      `SELECT b.is_active AS active,
              (SELECT COUNT(*) FROM stock_movements WHERE batch_id = b.id) AS movements
         FROM stock_batches b WHERE b.batch_number = 'FG-REOPEN-PCO'`,
    );
    expect(batch?.active).toBe(0);
    expect(Number(batch?.movements)).toBe(0);
    // The unpacked batch is free again, so the production run behind it edits too.
    const bulk = await ctx.db.get<{ movements: number }>(
      `SELECT COUNT(*) AS movements FROM stock_movements WHERE batch_id =
         (SELECT id FROM stock_batches WHERE batch_number = 'BULK-1')`,
    );
    expect(Number(bulk?.movements)).toBe(1); // only its own PRODUCTION_IN
    await mfg.reopenProductionOrder(order.id);
    await mfg.updateProductionOrder(order.id, {
      bomId: bom.id,
      plannedQuantity: 5,
      manufacturingDate: DATE,
    });
    await mfg.startProduction(order.id);
    await mfg.produceProduction(order.id, { actualQuantity: 10, outputBatchNumber: "BULK-2" });

    // Can be packed again after reopening.
    await mfg.startPacking(packing.id);
    const again = await mfg.packPackingOrder(packing.id, { outputBatchNumber: "FG-REOPEN-PCO-B" });
    expect(again.productionCost).toBe(120);
    expect((await mfg.getPackingOrder(packing.id)).order.production_cost).toBe(120);
  });

  it("reopens a production order whose pack was already undone", async () => {
    const { bom, order } = await producedBulk();
    const packing = await mfg.createPackingOrder({
      packingBomName: "Undone pack",
      plannedQuantity: 10,
      manufacturingDate: DATE,
      outputItemId: ctx.ids.itemId,
      unpackedItemId: bom.finishedItemId,
      unpackedQuantity: 10,
      materials: [{ componentItemId: packingItemId, quantityRequired: 10 }],
    });
    await mfg.startPacking(packing.id);
    await mfg.packPackingOrder(packing.id);
    const bulkBatchId = (
      await ctx.db.get<{ id: number }>(
        "SELECT id FROM stock_batches WHERE batch_number = 'BULK-1'",
      )
    )!.id;
    // Older builds left the pack's consume movement on the batch after undoing it.
    await mfg.reopenPackingOrder(packing.id);
    await ctx.db.run(
      "INSERT INTO stock_movements (item_id, batch_id, warehouse_id, movement_type, quantity, unit_cost, reference_table, reference_id, movement_date, notes) VALUES (?, ?, 1, 'PRODUCTION_CONSUME', -10, 10, 'packing_orders', ?, ?, 'leftover')",
      [bom.finishedItemId, bulkBatchId, packing.id, DATE],
    );

    await mfg.reopenProductionOrder(order.id);
    expect((await mfg.getProductionOrder(order.id)).order.status).toBe("DRAFT");
    expect(await batchQty("RM-1-BATCH")).toBe(100);
  });

  it("re-aims a reopened packing order at a brand-new manual-run BOM", async () => {
    const { bom } = await producedBulk();
    const packing = await mfg.createPackingOrder({
      packingBomName: "First pack",
      plannedQuantity: 10,
      manufacturingDate: DATE,
      outputItemId: ctx.ids.itemId,
      unpackedItemId: bom.finishedItemId,
      unpackedQuantity: 10,
      materials: [{ componentItemId: packingItemId, quantityRequired: 10 }],
    });
    await mfg.startPacking(packing.id);
    await mfg.packPackingOrder(packing.id);
    await mfg.reopenPackingOrder(packing.id);

    // Edit with no bomId: whole new recipe — 0.5% of bulk per unit + nothing else.
    await mfg.updatePackingOrder(packing.id, {
      plannedQuantity: 10,
      manufacturingDate: DATE,
      packingBomName: "Half-size pack",
      outputItemId: ctx.ids.itemId,
      unpackedItemId: bom.finishedItemId,
      unpackedQuantity: 5,
      materials: [{ componentItemId: packingItemId, quantityRequired: 10 }],
    });
    const { order: edited } = await mfg.getPackingOrder(packing.id);
    const detail = await mfg.getBom(edited.bom_id);
    expect(detail.bom.bom_name).toBe("Half-size pack");
    // Per unit: 0.5 unpacked + 1 bottle.
    expect(detail.components.map((c) => c.quantity_required).sort()).toEqual([0.5, 1]);

    // Pack again with the new recipe: 5×10 unpacked @10 = 50, bottles 10 @2 = 20 → 70.
    await mfg.startPacking(packing.id);
    const produced = await mfg.packPackingOrder(packing.id, { unpackedQuantity: 5, units: 10 });
    expect(produced.productionCost).toBe(70);
    expect(await batchQty("PM-1-BATCH")).toBe(90);
  });

  it("packs part of a packing order and completes it with the rest", async () => {
    const { bom } = await producedBulk();
    const packing = await mfg.createPackingOrder({
      packingBomName: "Partial pack",
      plannedQuantity: 10,
      manufacturingDate: DATE,
      outputItemId: ctx.ids.itemId,
      unpackedItemId: bom.finishedItemId,
      unpackedQuantity: 10,
      materials: [{ componentItemId: packingItemId, quantityRequired: 10 }],
    });
    await mfg.startPacking(packing.id);

    const partial = await mfg.packPackingOrder(packing.id, {
      units: 4,
      unpackedQuantity: 4,
      materials: [{ itemId: packingItemId, quantity: 4 }],
    });
    expect(partial.productionCost).toBe(48);
    expect(await batchQty("BULK-1")).toBe(6);
    expect((await mfg.getPackingOrder(packing.id)).order.status).toBe("IN_PROGRESS");

    await mfg.packPackingOrder(packing.id, {
      units: 6,
      unpackedQuantity: 6,
      materials: [{ itemId: packingItemId, quantity: 6 }],
    });
    expect((await mfg.getPackingOrder(packing.id)).order.status).toBe("COMPLETED");
    expect(await batchQty("BULK-1")).toBe(0);
  });

  it("packs from a saved packing BOM, using its per-unit recipe", async () => {
    const { bom } = await producedBulk();
    const packingBom = await mfg.createBom({
      bomName: "Saved packing",
      finishedItemId: ctx.ids.itemId,
      outputQuantity: 1,
      components: [
        { componentItemId: bom.finishedItemId, quantityRequired: 1 },
        { componentItemId: packingItemId, quantityRequired: 2 },
      ],
    });
    const order = await mfg.createPackingOrder({
      bomId: packingBom.id,
      plannedQuantity: 5,
      manufacturingDate: DATE,
    });
    await mfg.startPacking(order.id);
    const result = await mfg.packPackingOrder(order.id);
    // 5 unpacked @10 + 10 bottles @2 = 70.
    expect(result.productionCost).toBe(70);
    expect(await batchQty("PM-1-BATCH")).toBe(90);
  });

  it("refuses a formulation BOM for packing and vice versa", async () => {
    const bom = await formulationBom();
    await expect(
      mfg.createPackingOrder({ bomId: bom.id, plannedQuantity: 1, manufacturingDate: DATE }),
    ).rejects.toBeInstanceOf(ValidationError);

    const packing = await mfg.createBom({
      finishedItemId: ctx.ids.itemId,
      outputQuantity: 1,
      components: [{ componentItemId: packingItemId, quantityRequired: 1 }],
    });
    await expect(
      mfg.createProductionOrder({ bomId: packing.id, plannedQuantity: 1, manufacturingDate: DATE }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("refuses to pack more material than is on hand", async () => {
    const { bom } = await producedBulk();
    const order = await mfg.createPackingOrder({
      packingBomName: "Too many bottles",
      plannedQuantity: 10,
      manufacturingDate: DATE,
      outputItemId: ctx.ids.itemId,
      unpackedItemId: bom.finishedItemId,
      unpackedQuantity: 10,
      materials: [{ componentItemId: packingItemId, quantityRequired: 500 }],
    });
    await mfg.startPacking(order.id);
    await expect(mfg.packPackingOrder(order.id)).rejects.toThrow(
      /Not enough stock for this run — Bottle 1 Lit: need 500 UNIT, have 100 UNIT/,
    );
    expect(await batchQty("PM-1-BATCH")).toBe(100);
    expect(await batchQty("BULK-1")).toBe(10);
    expect((await mfg.getPackingOrder(order.id)).consumptions).toHaveLength(0);
    expect(await accounting.getJournalEntry("packing_orders", order.id)).toBeNull();
  });

  it("deletes a draft packing order and refuses to delete its BOM while it exists", async () => {
    const { bom } = await producedBulk();
    const order = await mfg.createPackingOrder({
      packingBomName: "Draft pack",
      plannedQuantity: 1,
      manufacturingDate: DATE,
      outputItemId: ctx.ids.itemId,
      unpackedItemId: bom.finishedItemId,
      unpackedQuantity: 1,
    });
    await expect(mfg.deleteBom(order.bomId)).rejects.toBeInstanceOf(ValidationError);
    await mfg.deletePackingOrder(order.id);
    await mfg.deleteBom(order.bomId);
  });

  it("force-reopens a packing order whose output was already used", async () => {
    const { bom } = await producedBulk();
    const packing = await mfg.createPackingOrder({
      packingBomName: "Sold from this batch",
      plannedQuantity: 10,
      manufacturingDate: DATE,
      outputItemId: ctx.ids.itemId,
      unpackedItemId: bom.finishedItemId,
      unpackedQuantity: 10,
      materials: [{ componentItemId: packingItemId, quantityRequired: 10 }],
    });
    await mfg.startPacking(packing.id);
    await mfg.packPackingOrder(packing.id, { outputBatchNumber: "FG-PACK-FORCED" });
    const batch = await ctx.db.get<{ id: number }>(
      "SELECT id FROM stock_batches WHERE batch_number = 'FG-PACK-FORCED'",
    );
    // Simulate 4 packed units already sold from this batch.
    await insertRow(ctx.db, "stock_movements", {
      item_id: ctx.ids.itemId,
      batch_id: batch!.id,
      warehouse_id: 1,
      movement_type: "SALE",
      quantity: -4,
      unit_cost: 12,
      reference_table: "sales_invoices",
      reference_id: 999,
      movement_date: DATE,
      notes: "sold",
    });
    await ctx.db.run("UPDATE stock_batches SET quantity_in_stock = 6 WHERE id = ?", [batch!.id]);

    await expect(mfg.reopenPackingOrder(packing.id)).rejects.toBeInstanceOf(ValidationError);
    await mfg.reopenPackingOrder(packing.id, { force: true });
    expect((await mfg.getPackingOrder(packing.id)).order.status).toBe("DRAFT");
    // 6 on hand minus the 10 the reopened pack put in: the sold units stay sold.
    expect(await batchQty("FG-PACK-FORCED")).toBe(-4);
    expect(await batchQty("BULK-1")).toBe(10);
    expect(await batchQty("PM-1-BATCH")).toBe(100);
  });

  it("keeps a DRAFT packing order's components on the order, not in a new BOM", async () => {
    const { bom } = await producedBulk();
    const packing = await mfg.createPackingOrder({
      packingBomName: "Editable pack",
      plannedQuantity: 10,
      manufacturingDate: DATE,
      outputItemId: ctx.ids.itemId,
      unpackedItemId: bom.finishedItemId,
      unpackedQuantity: 10,
      materials: [{ componentItemId: packingItemId, quantityRequired: 10 }],
    });
    await mfg.startPacking(packing.id);
    await mfg.packPackingOrder(packing.id);
    await mfg.reopenPackingOrder(packing.id);
    const bomsBefore = (await mfg.listBoms(false)).length;

    await mfg.updatePackingOrder(packing.id, {
      bomId: packing.bomId,
      plannedQuantity: 10,
      manufacturingDate: DATE,
      components: [
        { componentItemId: bom.finishedItemId, quantityRequired: 1 },
        { componentItemId: packingItemId, quantityRequired: 0.5 },
      ],
    });

    const { order, components } = await mfg.getPackingOrder(packing.id);
    expect(order.bom_id).toBe(packing.bomId);
    expect(components.map((c) => [c.componentItemId, c.quantityRequired]).sort()).toEqual([
      [packingItemId, 0.5],
      [bom.finishedItemId, 1],
    ]);
    // No [ORDER-NUM] copy, and the shared recipe is untouched.
    expect(await mfg.listBoms(false)).toHaveLength(bomsBefore);
    expect(
      (await mfg.getBom(packing.bomId)).components.map((c) => c.quantity_required).sort(),
    ).toEqual([1, 1]);

    await mfg.startPacking(packing.id);
    const result = await mfg.packPackingOrder(packing.id, { units: 10 });
    // 10 unpacked @10 + 5 bottles @2 = 110; bottles 100 - 5 = 95.
    expect(result.productionCost).toBe(110);
    expect(await batchQty("PM-1-BATCH")).toBe(95);
  });
});
