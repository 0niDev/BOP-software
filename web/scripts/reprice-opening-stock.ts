// Price stock that was received without a cost, and re-cost the orders that
// were completed while those materials were worth 0.
//
//   npx tsx scripts/reprice-opening-stock.ts                        # dry run
//   npx tsx scripts/reprice-opening-stock.ts --db fixed             # dry run on `fixed`
//   npx tsx scripts/reprice-opening-stock.ts --db fixed --apply     # write batches + re-cost orders
//   npx tsx scripts/reprice-opening-stock.ts --db fixed --apply --journal
//                                                                   # also post the opening-value entry
//
// The database defaults to SQLITE_CLOUD_URL from web/.env; --db swaps its name.
//
// Price source per item, same order the app uses to cost a consumption:
// batch raw+packing -> batch purchase -> item master -> last CONFIRMED purchase
// invoice -> the run that produced the batch -> average of the item's runs.
//
// Re-costing touches only lines still recorded at 0 on COMPLETED orders whose
// total is 0, so nothing already journaled is rewritten. Re-running is safe: a
// zero line that got a price is no longer zero, and the opening journal carries
// a fixed reference number that is skipped when it already exists.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const REFERENCE = "OPENING-STOCK-VALUE";
const COMPANY = 1;

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const journal = args.includes("--journal");
const dbArg = args.indexOf("--db");

/** Point the server's config at another database on the same SQLite Cloud instance. */
function retargetDatabase(name: string): void {
  const envFile = path.resolve(import.meta.dirname, "..", ".env");
  if (!existsSync(envFile)) throw new Error("web/.env not found.");
  const line = readFileSync(envFile, "utf8")
    .split(/\r?\n/)
    .find((raw) => raw.trim().startsWith("SQLITE_CLOUD_URL="));
  if (!line) throw new Error("SQLITE_CLOUD_URL is not set in web/.env.");
  const url = line.slice(line.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "");
  process.env.ERP_DB_ENGINE = "sqlitecloud";
  process.env.SQLITE_CLOUD_URL = url.replace(/(:\d+\/)[^?]*/, `$1${name}`);
}

if (dbArg >= 0) retargetDatabase(args[dbArg + 1]);

const money = (value: number): string => value.toFixed(2);

interface BatchRow {
  id: number;
  batch_number: string;
  item_id: number;
  item_name: string;
  item_type: string;
  qty: number;
  item_price: number;
}

interface OrderRow {
  id: number;
  order_number: string;
  manufacturing_date: string;
  actual_quantity: number;
  finished_item_id: number;
  output_batch_number: string | null;
}

interface LineRow {
  id: number;
  quantity_consumed: number;
  unit_cost: number;
  item_id: number;
  item_name: string;
  item_type: string;
}

async function main(): Promise<void> {
  // Imported late so a --db override lands before env.ts reads process.env.
  const { getDb } = await import("../server/src/db/index.js");
  const { AccountingService } = await import("../server/src/services/accountingService.js");
  const { SystemAccountCodes } = await import("../server/src/domain/enums.js");
  const db = getDb();
  const { env } = await import("../server/src/env.js");
  console.log(
    `Database: ${
      env.dbEngine === "sqlitecloud"
        ? (process.env.SQLITE_CLOUD_URL ?? "").replace(/apikey=[^&]+/, "apikey=***")
        : `local ${env.localDbPath}`
    }`,
  );

  const accounting = new AccountingService(db, COMPANY);
  const accountId = async (code: string): Promise<number> => {
    const row = await db.get<{ id: number }>(
      "SELECT id FROM accounts WHERE company_id = ? AND account_code = ?",
      [COMPANY, code],
    );
    if (!row) throw new Error(`Account ${code} not found.`);
    return row.id;
  };

  // Bulk lookups instead of per-row subqueries: the cloud round trip per
  // statement is the slow part, not the SQL.
  const lastInvoice = new Map<number, number>();
  for (const row of await db.all<{ item_id: number; unit_cost: number }>(
    `SELECT pii.item_id, pii.unit_cost
       FROM purchase_invoice_items pii
       JOIN purchase_invoices pi ON pi.id = pii.invoice_id
      WHERE pi.company_id = ? AND pi.status = 'CONFIRMED'
        AND pii.id = (SELECT MAX(x.id) FROM purchase_invoice_items x
                        JOIN purchase_invoices y ON y.id = x.invoice_id
                       WHERE x.item_id = pii.item_id AND y.company_id = ?
                         AND y.status = 'CONFIRMED')`,
    [COMPANY, COMPANY],
  )) {
    lastInvoice.set(row.item_id, Number(row.unit_cost));
  }

  const runCost = new Map<string, number>();
  for (const row of await db.all<{ item_id: number; order_number: string; cost: number }>(
    `SELECT bm.finished_item_id item_id, po.order_number,
            ROUND(po.production_cost / po.actual_quantity, 4) cost
       FROM production_orders po
       JOIN bill_of_materials bm ON bm.id = po.bom_id
      WHERE po.company_id = ? AND po.status = 'COMPLETED'
        AND po.actual_quantity > 0 AND po.production_cost > 0
     UNION ALL
     SELECT bm.finished_item_id, pk.order_number,
            ROUND(pk.production_cost / pk.actual_quantity, 4)
       FROM packing_orders pk
       JOIN bill_of_materials bm ON bm.id = pk.bom_id
      WHERE pk.company_id = ? AND pk.status = 'COMPLETED'
        AND pk.actual_quantity > 0 AND pk.production_cost > 0`,
    [COMPANY, COMPANY],
  )) {
    runCost.set(`${row.item_id}:${row.order_number}`, Number(row.cost));
  }

  const averageRun = new Map<number, number>();
  for (const row of await db.all<{ item_id: number; cost: number }>(
    `SELECT bm.finished_item_id item_id,
            ROUND(SUM(po.production_cost) / NULLIF(SUM(po.actual_quantity), 0), 4) cost
       FROM production_orders po
       JOIN bill_of_materials bm ON bm.id = po.bom_id
      WHERE po.company_id = ? AND po.status = 'COMPLETED'
        AND po.actual_quantity > 0 AND po.production_cost > 0
      GROUP BY bm.finished_item_id`,
    [COMPANY],
  )) {
    averageRun.set(row.item_id, Number(row.cost));
  }

  /** Unit cost for an item: master price, else last invoice, else a run. */
  const itemCost = (itemId: number, itemPrice: number, batchNumber?: string): number | null => {
    if (itemPrice > 0) return itemPrice;
    if (lastInvoice.has(itemId)) return lastInvoice.get(itemId)!;
    if (batchNumber) {
      const own = runCost.get(`${itemId}:${batchNumber}`);
      if (own && own > 0) return own;
    }
    const average = averageRun.get(itemId);
    return average && average > 0 ? average : null;
  };

  // ---- 1. completed orders whose materials were never priced ---------------
  const orders = await db.all<OrderRow>(
    `SELECT po.id, po.order_number, po.manufacturing_date, po.actual_quantity,
            po.output_batch_number, bm.finished_item_id
       FROM production_orders po
       JOIN bill_of_materials bm ON bm.id = po.bom_id
      WHERE po.company_id = ? AND po.status = 'COMPLETED'
        AND po.production_cost = 0 AND po.actual_quantity > 0
      ORDER BY po.id`,
    [COMPANY],
  );

  let recosted = 0;
  for (const order of orders) {
    const lines = await db.all<LineRow>(
      `SELECT c.id, c.quantity_consumed, c.unit_cost, i.id item_id,
              i.item_name, i.item_type
         FROM production_consumption c
         JOIN items i ON i.id = c.component_item_id
        WHERE c.production_order_id = ?
        ORDER BY c.id`,
      [order.id],
    );
    const itemPrices = new Map(
      (
        await db.all<{ id: number; purchase_price: number }>(
          `SELECT id, purchase_price FROM items WHERE id IN (${lines.map(() => "?").join(",") || "0"})`,
          lines.map((line) => line.item_id),
        )
      ).map((row) => [row.id, Number(row.purchase_price)]),
    );

    const upgrade: Array<LineRow & { resolved_cost: number }> = [];
    let total = 0;
    for (const line of lines) {
      const resolved =
        line.unit_cost > 0
          ? line.unit_cost
          : itemCost(line.item_id, itemPrices.get(line.item_id) ?? 0);
      if (line.unit_cost === 0 && resolved !== null && resolved > 0) {
        upgrade.push({ ...line, resolved_cost: resolved });
      }
      total += line.quantity_consumed * (resolved ?? line.unit_cost);
    }
    if (upgrade.length === 0 || total <= 0) continue;

    console.log(
      `\n  ${order.order_number} ${order.manufacturing_date} — ${money(total)}` +
        ` (${upgrade.length}/${lines.length} lines were at zero)`,
    );
    for (const line of upgrade) {
      console.log(
        `    ${line.item_name.padEnd(40)} ${String(line.quantity_consumed).padStart(8)} × ` +
          `${money(line.resolved_cost).padStart(10)}`,
      );
    }

    if (apply) {
      const costed = lines.map((line) => {
        const found = upgrade.find((row) => row.id === line.id);
        return found
          ? { ...line, unit_cost: found.resolved_cost }
          : line;
      });
      const raw = costed
        .filter((line) => line.item_type === "RAW_MATERIAL")
        .reduce((sum, line) => sum + line.quantity_consumed * line.unit_cost, 0);
      const packing = costed
        .filter((line) => line.item_type !== "RAW_MATERIAL")
        .reduce((sum, line) => sum + line.quantity_consumed * line.unit_cost, 0);

      await db.transaction(async () => {
        for (const line of upgrade) {
          await db.run("UPDATE production_consumption SET unit_cost = ? WHERE id = ?", [
            line.resolved_cost,
            line.id,
          ]);
        }
        await db.run(
          "UPDATE production_orders SET production_cost = ?, raw_material_cost = ?, packing_material_cost = ? WHERE id = ?",
          [total, raw, packing, order.id],
        );

        const unitCost = Number((total / order.actual_quantity).toFixed(4));
        if (order.output_batch_number) {
          await db.run(
            `UPDATE stock_batches SET purchase_price = ?, raw_unit_cost = ?, packing_unit_cost = 0
              WHERE item_id = ? AND batch_number = ?`,
            [unitCost, unitCost, order.finished_item_id, order.output_batch_number],
          );
          await db.run(
            `UPDATE stock_movements SET unit_cost = ?
              WHERE movement_type = 'PRODUCTION_IN' AND reference_table = 'production_orders'
                AND reference_id = ?`,
            [unitCost, order.id],
          );
        }

        const entry = [
          {
            accountId: await accountId(SystemAccountCodes.INVENTORY_FINISHED_GOODS),
            debit: total,
            description: `Production output - ${order.order_number}`,
          },
        ];
        if (raw > 0) {
          entry.push({
            accountId: await accountId(SystemAccountCodes.INVENTORY_RAW_MATERIALS),
            credit: raw,
            description: `Raw materials consumed - ${order.order_number}`,
          });
        }
        if (packing > 0) {
          entry.push({
            accountId: await accountId(SystemAccountCodes.INVENTORY_PACKING_MATERIALS),
            credit: packing,
            description: `Packing materials consumed - ${order.order_number}`,
          });
        }
        await accounting.postJournalEntry({
          voucherType: "MANUFACTURING",
          entryDate: order.manufacturing_date,
          lines: entry,
          sourceTable: "production_orders",
          sourceId: order.id,
          narration: `Production order ${order.order_number} produced (costed on reprice)`,
          companyId: COMPANY,
        });
      });
    }
    recosted += 1;
  }
  console.log(`\nRe-costed orders: ${recosted}${apply ? "" : " (dry run — nothing written)"}`);

  // ---- 2. stock on hand with no cost anywhere ------------------------------
  const batches = await db.all<BatchRow>(
    `SELECT b.id, b.batch_number, b.item_id, i.item_name, i.item_type,
            b.quantity_in_stock qty, i.purchase_price item_price
       FROM stock_batches b
       JOIN items i ON i.id = b.item_id
      WHERE b.is_active = 1 AND b.quantity_in_stock > 0
        AND b.purchase_price = 0 AND (b.raw_unit_cost + b.packing_unit_cost) = 0
      ORDER BY i.item_name, b.id`,
    [],
  );

  let value = 0;
  const priced: Array<BatchRow & { price: number }> = [];
  console.log(`\nUnpriced stock on hand: ${batches.length} batches\n`);
  for (const batch of batches) {
    const unit = itemCost(batch.item_id, batch.item_price, batch.batch_number);
    if (unit !== null) {
      priced.push({ ...batch, price: unit });
      value += batch.qty * unit;
      console.log(
        `  ${batch.item_name.padEnd(40)} ${String(batch.qty).padStart(8)} × ` +
          `${money(unit).padStart(10)} = ${money(batch.qty * unit).padStart(12)}  ${batch.batch_number}`,
      );
    } else {
      console.log(
        `  ${batch.item_name.padEnd(40)} ${String(batch.qty).padStart(8)} ×   —no cost—   ` +
          `${batch.batch_number} (needs a price in Item Prices)`,
      );
    }
  }
  console.log(
    `\n  priced: ${priced.length} batches, value ${money(value)}` +
      `   ·   left unpriced: ${batches.length - priced.length}`,
  );

  let openingValue = 0;
  const byType = new Map<string, number>();
  // Count every OPEN- batch at its cost, not just the ones this run priced, so
  // a second run (nothing left to price) still posts the entry. Batches that
  // already carry an opening journal are skipped.
  for (const row of await db.all<{ item_type: string; value: number }>(
    `SELECT i.item_type,
            ROUND(SUM(b.quantity_in_stock *
                      COALESCE(NULLIF(b.raw_unit_cost + b.packing_unit_cost, 0), b.purchase_price)), 2) value
       FROM stock_batches b
       JOIN items i ON i.id = b.item_id
      WHERE b.is_active = 1 AND b.batch_number LIKE 'OPEN-%' AND b.quantity_in_stock > 0
        AND COALESCE(NULLIF(b.raw_unit_cost + b.packing_unit_cost, 0), b.purchase_price) > 0
        AND NOT EXISTS (SELECT 1 FROM journal_entries je
                         WHERE je.source_table = 'stock_batches' AND je.source_id = b.id)
      GROUP BY i.item_type`,
    [],
  )) {
    byType.set(row.item_type, Number(row.value));
    openingValue += Number(row.value);
  }

  if (apply) {
    await db.transaction(async () => {
      for (const batch of priced) {
        await db.run("UPDATE stock_batches SET purchase_price = ? WHERE id = ?", [
          batch.price,
          batch.id,
        ]);
      }
    });
    console.log(`\n  Applied ${priced.length} batch prices.`);
  }

  // ---- 3. the books never got the opening value ----------------------------
  console.log(`\nOpening stock still unbooked (OPEN- batches): ${money(openingValue)}`);
  for (const [type, amount] of byType) console.log(`  ${type.padEnd(18)} ${money(amount)}`);
  if (openingValue <= 0) return;

  const existing = await db.get<{ id: number }>(
    "SELECT id FROM journal_entries WHERE company_id = ? AND reference_no = ?",
    [COMPANY, REFERENCE],
  );
  if (existing) {
    console.log(`  Already posted as entry #${existing.id}.`);
    return;
  }
  if (!journal) {
    console.log("  Pass --journal with --apply to post Dr inventory / Cr retained earnings.");
    return;
  }
  if (!apply) {
    console.log("  Dry run — pass --apply to write.");
    return;
  }

  const inventoryByType: Record<string, string> = {
    RAW_MATERIAL: SystemAccountCodes.INVENTORY_RAW_MATERIALS,
    PACKING_MATERIAL: SystemAccountCodes.INVENTORY_PACKING_MATERIALS,
    FINISHED_GOOD: SystemAccountCodes.INVENTORY_FINISHED_GOODS,
  };
  const lines = [];
  for (const [type, amount] of byType) {
    lines.push({
      accountId: await accountId(inventoryByType[type] ?? SystemAccountCodes.INVENTORY_RAW_MATERIALS),
      debit: amount,
      description: "Opening stock valued from purchase history",
    });
  }
  lines.push({
    accountId: await accountId(SystemAccountCodes.RETAINED_EARNINGS),
    credit: openingValue,
    description: "Opening stock valued from purchase history",
  });
  const posted = await accounting.postJournalEntry({
    voucherType: "OPENING",
    entryDate: new Date().toISOString().slice(0, 10),
    lines,
    referenceNo: REFERENCE,
    narration: "Opening stock priced from the last confirmed purchase invoice",
    companyId: COMPANY,
  });
  console.log(`  Posted opening entry #${posted} for ${money(openingValue)}.`);
}

await main();
process.exit(0);
