// Undo the 2026-12-17 reopen+delete of PO-00224 and PO-00299 and restore
// those two eacumenth production orders exactly from the 2026-12-10 snapshot.
//
//   node scripts/restore-eacumenth-orders.mjs "<url>" [--apply]
//
// Dry run unless --apply is given. Several `-e` flags / anonymous arg order
// friendly.

import { readFileSync } from "node:fs";
import path from "node:path";
import { Database } from "@sqlitecloud/drivers";

const webRoot = path.resolve(import.meta.dirname, "..");
const snapshotDir = path.join(webRoot, "backups", "fixed-before-reprice-2026-12-10");
const ORDER_IDS = [225, 300];

const args = process.argv.slice(2);
const url = args.find((a) => a.startsWith("sqlitecloud://") || a.endsWith(".db") || a.endsWith(".sqlite"));
const apply = args.includes("--apply");
if (!url) {
  console.error('usage: node scripts/restore-eacumenth-orders.mjs "<url>" [--apply]');
  process.exit(1);
}

const load = (table) =>
  readFileSync(path.join(snapshotDir, `${table}.ndjson`), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

const orders = load("production_orders").filter((r) => ORDER_IDS.includes(r.id));
const consumption = load("production_consumption").filter((r) => ORDER_IDS.includes(r.production_order_id));
const movements = load("stock_movements").filter(
  (r) => r.reference_table === "production_orders" && ORDER_IDS.includes(r.reference_id),
);
if (orders.length !== 2) throw new Error(`expected 2 orders in snapshot, got ${orders.length}`);
if (consumption.length !== 10) throw new Error(`expected 10 consumption rows, got ${consumption.length}`);
if (movements.length !== 12) throw new Error(`expected 12 movements, got ${movements.length}`);

const db = new Database(url);
const all = async (query, parameters = []) => {
  const out = await db.sql({ query, parameters });
  return Array.isArray(out) ? out : [];
};
const run = (query, parameters = []) => db.sql({ query, parameters });
const exec = (sql) =>
  new Promise((resolve, reject) => {
    try {
      db.exec(sql, (err) => (err ? reject(err) : resolve()));
    } catch (err) {
      reject(err);
    }
  });

const q = (list) => list.map(() => "?").join(",");

const batchDelta = new Map();
for (const m of movements) {
  batchDelta.set(m.batch_id, (batchDelta.get(m.batch_id) ?? 0) + Number(m.quantity));
}

console.log(`snapshot orders: ${orders.map((o) => `${o.order_number} (id ${o.id}, qty ${o.actual_quantity})`).join(", ")}`);
for (const [batchId, delta] of batchDelta) {
  const row = (await all("SELECT id, batch_number, quantity_in_stock FROM stock_batches WHERE id = ?", [batchId]))[0];
  console.log(`  batch ${batchId} ${row?.batch_number ?? "MISSING"}: ${row?.quantity_in_stock} -> ${Number(row?.quantity_in_stock ?? 0) + delta}`);
}

const existingOrders = await all(`SELECT id FROM production_orders WHERE id IN (${q(ORDER_IDS)})`, ORDER_IDS);
const existingConsumption = await all(
  `SELECT id FROM production_consumption WHERE production_order_id IN (${q(ORDER_IDS)})`,
  ORDER_IDS,
);
const existingMovements = await all(
  `SELECT id FROM stock_movements WHERE reference_table = 'production_orders' AND reference_id IN (${q(ORDER_IDS)})`,
  ORDER_IDS,
);
const reversals = await all(
  `SELECT id, narration FROM journal_entries
    WHERE source_table = 'production_orders' AND source_id IN (${q(ORDER_IDS)})
      AND created_at >= '2026-12-17' ORDER BY id`,
  ORDER_IDS,
);
const conflictIds = [
  ...(await all(`SELECT id FROM production_consumption WHERE id IN (${q(consumption.map((r) => r.id))})`, consumption.map((r) => r.id))),
  ...(await all(`SELECT id FROM stock_movements WHERE id IN (${q(movements.map((r) => r.id))})`, movements.map((r) => r.id))),
];

console.log(`current rows to restore: orders ${existingOrders.length}/0, consumption ${existingConsumption.length}/0, movements ${existingMovements.length}/0`);
console.log(`reversal journal entries to remove: ${reversals.map((r) => r.id).join(", ") || "(none)"}`);
if (reversals.some((r) => !String(r.narration).startsWith("Reversal - production order"))) {
  throw new Error("unexpected journal entry on these orders — refusing");
}
if (conflictIds.length) throw new Error(`snapshot ids already in use: ${JSON.stringify(conflictIds)}`);
if (existingOrders.length || existingConsumption.length || existingMovements.length) {
  throw new Error("some order rows already exist — refusing to duplicate");
}

if (!apply) {
  console.log("dry run: no changes written");
  db.close();
  process.exit(0);
}

const insertRows = async (table, rows) => {
  for (const row of rows) {
    const cols = Object.keys(row);
    await run(
      `INSERT INTO ${table} (${cols.join(",")}) VALUES (${q(cols)})`,
      cols.map((c) => row[c]),
    );
  }
};

await exec("BEGIN");
try {
  for (const [batchId, delta] of batchDelta) {
    await run("UPDATE stock_batches SET quantity_in_stock = ROUND(quantity_in_stock + ?, 10) WHERE id = ?", [delta, batchId]);
  }
  await insertRows("production_orders", orders);
  await insertRows("production_consumption", consumption);
  await insertRows("stock_movements", movements);

  const jeIds = reversals.map((r) => r.id);
  if (jeIds.length) {
    await run(`DELETE FROM journal_entry_lines WHERE journal_entry_id IN (${q(jeIds)})`, jeIds);
    await run(`DELETE FROM journal_entries WHERE id IN (${q(jeIds)})`, jeIds);
  }

  // Verification before commit.
  const problems = [];
  for (const o of orders) {
    const got = await all("SELECT id, status, actual_quantity FROM production_orders WHERE id = ?", [o.id]);
    if (!got.length || got[0].status !== "COMPLETED" || Number(got[0].actual_quantity) !== Number(o.actual_quantity)) {
      problems.push(`order ${o.order_number} not restored correctly`);
    }
  }
  const eac = await all(
    "SELECT ROUND(COALESCE(SUM(quantity_in_stock),0),4) qty FROM stock_batches WHERE item_id = 1920",
  );
  const item1920 = Number(eac[0]?.qty ?? 0);
  if (Math.abs(item1920) > 1e-6) problems.push(`item 1920 total is ${item1920}, expected 0`);
  const jnet = await all(
    `SELECT je.source_id, a.account_code, ROUND(SUM(jel.debit - jel.credit), 2) net
       FROM journal_entries je
       JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
       JOIN accounts a ON a.id = jel.account_id
      WHERE je.source_table = 'production_orders' AND je.source_id IN (${q(ORDER_IDS)})
        AND a.account_code IN ('1200','1220')
      GROUP BY 1,2 ORDER BY 1,2`,
    ORDER_IDS,
  );
  const expected = { 225: 96129.46, 300: 105160.51 };
  for (const orderId of ORDER_IDS) {
    const fg = jnet.find((r) => Number(r.source_id) === orderId && r.account_code === "1220");
    const raw = jnet.find((r) => Number(r.source_id) === orderId && r.account_code === "1200");
    if (!fg || Math.abs(Number(fg.net) - expected[orderId]) > 0.01) {
      problems.push(`order ${orderId} FG net ${fg?.net} != ${expected[orderId]}`);
    }
    if (!raw || Math.abs(Number(raw.net) + expected[orderId]) > 0.01) {
      problems.push(`order ${orderId} Raw net ${raw?.net} != -${expected[orderId]}`);
    }
  }
  if (problems.length) throw new Error(`verification failed:\n  ${problems.join("\n  ")}`);
  await exec("COMMIT");
  console.log("committed.");
} catch (err) {
  try {
    await exec("ROLLBACK");
  } catch {}
  throw err;
}

console.log("verification:");
for (const o of orders) console.log(`  order ${o.order_number} restored`);
console.log(`  item 1920 total: 0`);
for (const r of await all(
  `SELECT source_id, ROUND(SUM(jel.debit - jel.credit),2) net
     FROM journal_entries je JOIN journal_entry_lines jel ON jel.journal_entry_id=je.id
     JOIN accounts a ON a.id=jel.account_id
    WHERE je.source_table='production_orders' AND je.source_id IN (${q(ORDER_IDS)}) AND a.account_code='1220'
    GROUP BY source_id`,
  ORDER_IDS,
)) {
  console.log(`  order ${r.source_id} FG journal net: ${r.net}`);
}
for (const [batchId, delta] of batchDelta) {
  const row = (await all("SELECT batch_number, quantity_in_stock FROM stock_batches WHERE id = ?", [batchId]))[0];
  console.log(`  batch ${batchId} ${row.batch_number}: ${row.quantity_in_stock}`);
}
db.close();
