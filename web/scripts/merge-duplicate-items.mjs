// Merge one item into another: repoint every reference from --from to --to,
// then delete the source row.
//
//   node scripts/merge-duplicate-items.mjs
//     -> asks for the DB URL, both items (id, code or name) and confirmation.
//
//   node scripts/merge-duplicate-items.mjs --url <url> --from "BOTTLE ROUND LIT" --to "BOTTLE LITER"
//   node scripts/merge-duplicate-items.mjs --url <url> --from 1753 --to 1606 --apply
//
// --from/--to accept an id, an exact item code/name, or a unique fragment.
// Without --apply it only prints the plan. --apply first writes a full local
// copy of the cloud DB to backups/<db>-before-merge-<from>-into-<to>-<ts>.sqlite.
// SQLITE_CLOUD_URL (main) needs --allow-main, same guard as the other scripts.

import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { DatabaseSync } from "node:sqlite";

const webRoot = path.resolve(import.meta.dirname, "..");

function envValue(key) {
  const file = path.join(webRoot, ".env");
  if (!existsSync(file)) return "";
  const line = readFileSync(file, "utf8")
    .split(/\r?\n/)
    .find((raw) => raw.trim().startsWith(`${key}=`));
  return line ? line.slice(line.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "") : "";
}

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const flag = (name) => args.includes(`--${name}`);
const mask = (url) => url.replace(/\/\/[^@]*@/, "//***@").replace(/apikey=[^&]+/, "apikey=***");

/** Every column that points at items(id). */
const REFERENCES = [
  ["stock_batches", "item_id"],
  ["stock_movements", "item_id"],
  ["purchase_invoice_items", "item_id"],
  ["purchase_return_items", "item_id"],
  ["sales_invoice_items", "item_id"],
  ["sales_return_items", "item_id"],
  ["bom_components", "component_item_id"],
  ["bill_of_materials", "finished_item_id"],
  ["production_consumption", "component_item_id"],
  ["packing_consumption", "component_item_id"],
  ["stock_losses", "item_id"],
  ["stock_value_entry_lines", "item_id"],
  ["inventory_rebuild_lines", "item_id"],
  ["stock_ledger_reset_lines", "item_id"],
  ["item_tag_links", "item_id"],
  ["item_tag_history", "item_id"],
];

async function connect(target) {
  if (target.startsWith("sqlitecloud://")) {
    const { Database } = await import("@sqlitecloud/drivers");
    const db = new Database(target);
    const query = (sql, params = []) =>
      params.length ? db.sql({ query: sql, parameters: params }) : db.sql(sql);
    return {
      cloud: db,
      all: async (sql, params = []) => {
        const out = await query(sql, params);
        return Array.isArray(out) ? out : [];
      },
      run: (sql, params = []) => query(sql, params),
      exec: (sql) =>
        new Promise((resolve, reject) => {
          try {
            db.exec(sql, (err) => (err ? reject(err) : resolve()));
          } catch (err) {
            reject(err);
          }
        }),
      close: async () => {},
    };
  }
  const db = new DatabaseSync(target);
  return {
    all: async (sql, params = []) => db.prepare(sql).all(...params),
    run: async (sql, params = []) => db.prepare(sql).run(...params),
    exec: async (sql) => db.exec(sql),
    close: async () => db.close(),
  };
}

const bindable = (v) => {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string" || typeof v === "number" || typeof v === "bigint") return v;
  if (v instanceof Uint8Array) return v;
  throw new Error(`Unsupported value in backup: ${Object.prototype.toString.call(v)}`);
};

/** Full local copy of the target, so the merge can be undone manually. */
async function backup(db, target, from, to) {
  const dbName = target.split("?")[0].split("/").pop() || "cloud";
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "_");
  const dir = path.join(webRoot, "backups");
  mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `${dbName}-before-merge-${from}-into-${to}-${stamp}.sqlite`);

  const schema = await db.all(
    "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'",
  );
  const tables = schema.filter((e) => e.type === "table").map((e) => e.name);
  const data = {};
  for (const table of tables) data[table] = await db.all(`SELECT * FROM "${table.replace(/"/g, '""')}"`);

  const local = new DatabaseSync(out);
  try {
    local.exec("PRAGMA foreign_keys = OFF");
    local.exec("BEGIN");
    for (const entry of schema.filter((e) => e.type === "table")) local.exec(entry.sql);
    for (const [table, rows] of Object.entries(data)) {
      if (!rows.length) continue;
      const cols = Object.keys(rows[0]);
      const stmt = local.prepare(
        `INSERT INTO "${table.replace(/"/g, '""')}" (${cols.map((c) => `"${c}"`).join(", ")}) ` +
          `VALUES (${cols.map(() => "?").join(", ")})`,
      );
      for (const row of rows) stmt.run(...cols.map((c) => bindable(row[c])));
    }
    for (const entry of schema.filter((e) => e.type !== "table")) local.exec(entry.sql);
    local.exec("COMMIT");
  } catch (err) {
    try {
      local.exec("ROLLBACK");
    } catch {}
    local.close();
    rmSync(out, { force: true });
    throw err;
  }
  local.close();
  console.log(`  backup: ${out} (${statSync(out).size} bytes)`);
  return out;
}

// --- item lookup ---------------------------------------------------------

const ITEM_COLS = "id, item_code, item_name, item_type, is_active";

async function findItems(db, text) {
  const q = String(text).trim();
  if (/^\d+$/.test(q)) return db.all(`SELECT ${ITEM_COLS} FROM items WHERE id = ?`, [Number(q)]);
  const exact = await db.all(
    `SELECT ${ITEM_COLS} FROM items
      WHERE item_code = ? COLLATE NOCASE OR item_name = ? COLLATE NOCASE
      ORDER BY is_active DESC, id LIMIT 20`,
    [q, q],
  );
  if (exact.length) return exact;
  return db.all(
    `SELECT ${ITEM_COLS} FROM items
      WHERE item_code LIKE ? COLLATE NOCASE OR item_name LIKE ? COLLATE NOCASE
      ORDER BY is_active DESC, id LIMIT 20`,
    [`%${q}%`, `%${q}%`],
  );
}

async function chooseItem(rl, db, label, preset) {
  let text = preset;
  for (;;) {
    if (!text) {
      if (!rl) throw new Error(`${label}: no item given`);
      text = (await rl.question(`${label} (id, code or name): `)).trim();
      if (!text) continue;
    }
    const found = await findItems(db, text);
    if (found.length === 1) return found[0];
    if (!found.length) {
      if (!rl) throw new Error(`${label}: no item matches "${text}"`);
      console.log(`  no item matches "${text}"`);
      text = undefined;
      continue;
    }
    console.log(`  ${label} — ${found.length} matches:`);
    found.forEach((it, i) =>
      console.log(
        `   ${i + 1}. ${it.item_code}  ${it.item_name} (${it.item_type})${it.is_active ? "" : " [inactive]"}`,
      ),
    );
    if (!rl) throw new Error(`${label}: "${text}" is ambiguous; use the item code or id`);
    const answer = Number((await rl.question("  pick #: ")).trim());
    if (Number.isInteger(answer) && answer >= 1 && answer <= found.length) return found[answer - 1];
    console.log("  invalid choice");
  }
}

// --- main ----------------------------------------------------------------

const fromArg = arg("from");
const toArg = arg("to");
const explicit = arg("url");
const main = process.env.SQLITE_CLOUD_URL || envValue("SQLITE_CLOUD_URL");
let target = explicit || main;
const applyFlag = flag("apply");
const allowMain = flag("allow-main");

const interactive = Boolean(process.stdin.isTTY) && (!fromArg || !toArg || !target);
if (!interactive && (!fromArg || !toArg)) {
  console.error(
    "usage: node scripts/merge-duplicate-items.mjs [--url <url>] --from <id|code|name> --to <id|code|name> [--apply]",
  );
  process.exit(1);
}

const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : null;

try {
  if (!target) {
    target = (await rl.question("Database URL: ")).trim();
    if (!target) throw new Error("no database URL");
  }
  if (main && target === main && !allowMain) {
    throw new Error("target is SQLITE_CLOUD_URL (main); pass --allow-main to override");
  }
  console.log(`target: ${mask(target)}`);
} catch (err) {
  console.error(`  ${err?.message ?? err}`);
  rl?.close();
  process.exit(1);
}

const db = await connect(target);
try {
  const item = async (id) =>
    (await db.all("SELECT id, item_code, item_name, item_type, is_active FROM items WHERE id = ?", [id]))[0];
  const src = await chooseItem(rl, db, "Move FROM", fromArg);
  const dst = await chooseItem(rl, db, "Move TO", toArg);
  if (src.id === dst.id) throw new Error("FROM and TO are the same item");
  const from = src.id;
  const to = dst.id;
  console.log(`  from: ${src.item_code} ${src.item_name} (${src.item_type})`);
  console.log(`  to:   ${dst.item_code} ${dst.item_name} (${dst.item_type})`);

  const counts = {};
  for (const [table, column] of REFERENCES) {
    const row = (await db.all(`SELECT COUNT(*) AS n FROM "${table}" WHERE ${column} = ?`, [from]))[0];
    if (Number(row.n)) counts[table] = Number(row.n);
  }
  for (const [table, n] of Object.entries(counts)) console.log(`  ${table.padEnd(26)} ${n} row(s)`);

  const collisions = await db.all(
    `SELECT a.batch_number, a.warehouse_id
       FROM stock_batches a
       JOIN stock_batches b
         ON b.item_id = ? AND a.warehouse_id = b.warehouse_id AND a.batch_number = b.batch_number
      WHERE a.item_id = ?`,
    [to, from],
  );
  if (collisions.length) {
    throw new Error(
      `batch number collision(s): ${collisions.map((c) => `${c.batch_number} @ wh ${c.warehouse_id}`).join(", ")}`,
    );
  }

  const dupBom = await db.all(
    `SELECT bom_id, COUNT(*) AS n FROM bom_components
      WHERE component_item_id IN (?, ?) GROUP BY bom_id HAVING n > 1`,
    [from, to],
  );
  if (dupBom.length) throw new Error(`BOM(s) would end with duplicate component: ${dupBom.map((r) => r.bom_id).join(", ")}`);

  const stock = async (ids) =>
    Number(
      (
        await db.all(
          `SELECT COALESCE(SUM(quantity_in_stock), 0) AS q
             FROM stock_batches WHERE item_id IN (${ids.map(() => "?").join(",")})`,
          ids,
        )
      )[0].q,
    );

  const beforeQty = await stock([from, to]);
  console.log(`  stock before (both items): ${beforeQty}`);

  let apply = applyFlag;
  if (!apply && rl) {
    apply = /^y(es)?$/i.test((await rl.question("\nApply? [y/N] ")).trim());
  }
  if (!apply) {
    console.log("\n  DRY RUN — nothing changed.");
  } else {
    await backup(db, target, from, to);
    await db.exec("BEGIN");
    try {
      for (const [table, column] of REFERENCES) {
        if (table === "item_tag_links" || table === "item_tag_history") continue;
        await db.run(`UPDATE "${table}" SET ${column} = ? WHERE ${column} = ?`, [to, from]);
      }
      await db.run(
        `INSERT OR IGNORE INTO item_tag_links (item_id, tag_id) SELECT ?, tag_id FROM item_tag_links WHERE item_id = ?`,
        [to, from],
      );
      await db.run("DELETE FROM item_tag_links WHERE item_id = ?", [from]);
      await db.run("DELETE FROM item_tag_history WHERE item_id = ?", [from]);
      await db.run("DELETE FROM items WHERE id = ?", [from]);
      await db.exec("COMMIT");
    } catch (err) {
      try {
        await db.exec("ROLLBACK");
      } catch {}
      throw err;
    }

    const left = {};
    for (const [table, column] of REFERENCES) {
      const row = (await db.all(`SELECT COUNT(*) AS n FROM "${table}" WHERE ${column} = ?`, [from]))[0];
      if (Number(row.n)) left[table] = Number(row.n);
    }
    const afterQty = await stock([to]);
    const problems = [];
    if (Object.keys(left).length) problems.push(`references left: ${JSON.stringify(left)}`);
    if (afterQty !== beforeQty) problems.push(`stock total changed ${beforeQty} -> ${afterQty}`);
    if ((await item(from))) problems.push(`item ${from} still exists`);

    console.log(`\n  merged and deleted ${from}; stock now on ${to}: ${afterQty}`);
    if (problems.length) {
      console.error("  VERIFY FAILED:");
      for (const p of problems) console.error(`    - ${p}`);
      process.exitCode = 1;
    } else {
      console.log("  VERIFY OK");
    }
  }
} catch (err) {
  console.error(`  FAILED: ${err?.message ?? err}`);
  process.exitCode = 1;
} finally {
  await db.close();
  rl?.close();
}

process.exit(process.exitCode ?? 0);
