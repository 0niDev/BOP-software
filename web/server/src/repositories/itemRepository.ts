import type { SqlDatabase } from "../db/types.js";
import { NotFoundError } from "../domain/errors.js";
import type { ItemType } from "../domain/enums.js";
import { insertRow, type InsertData } from "./base.js";

/** An item row plus its on-hand quantity (the list view's stock column). */
export interface ItemListRow extends ItemRow {
  current_stock: number;
  /** Comma-joined tag names, e.g. "bottle, cap". Null when untagged. */
  tags: string | null;
  /** Latest production/packing order date that consumed this item. Null = never used. */
  last_consumed_at: string | null;
}

/** One production or packing run that consumed an item. */
export interface ItemConsumptionRow {
  item_id: number;
  kind: "PRODUCTION" | "PACKING";
  order_number: string;
  manufacturing_date: string;
  quantity_consumed: number;
}

export interface ItemRow {
  id: number;
  company_id: number;
  item_code: string;
  item_name: string;
  generic_name: string | null;
  formula: string | null;
  strength: string | null;
  dosage_form: string | null;
  unit: string;
  manufacturer: string | null;
  category_id: number | null;
  item_type: ItemType;
  purchase_price: number;
  selling_price: number;
  minimum_stock: number;
  maximum_stock: number;
  tax_rate_id: number | null;
  notes: string | null;
  is_active: number;
  created_at: string;
}

export class ItemRepository {
  constructor(private readonly db: SqlDatabase) {}

  async findById(id: number): Promise<ItemRow | undefined> {
    return this.db.get<ItemRow>("SELECT * FROM items WHERE id = ?", [id]);
  }

  async requireById(id: number): Promise<ItemRow> {
    const item = await this.findById(id);
    if (!item) throw new NotFoundError(`Item ${id} not found.`);
    return item;
  }

  async findByCode(code: string, companyId = 1): Promise<ItemRow | undefined> {
    return this.db.get<ItemRow>(
      "SELECT * FROM items WHERE item_code = ? AND company_id = ?",
      [code, companyId],
    );
  }

  /** First item with this exact name (names are not unique, unlike codes). */
  async findByName(name: string, companyId = 1): Promise<ItemRow | undefined> {
    return this.db.get<ItemRow>(
      "SELECT * FROM items WHERE item_name = ? AND company_id = ? ORDER BY id LIMIT 1",
      [name, companyId],
    );
  }

  /**
   * Items with their on-hand quantity. The stock figure is the sum of the
   * active batches' remaining quantity — the same definition the dashboard's
   * low-stock widget uses — evaluated per item so the list needs no extra
   * round trip.
   */
  async list(
    companyId = 1,
    opts: { activeOnly?: boolean; search?: string; itemType?: ItemType; unpricedOnly?: boolean } = {},
  ): Promise<ItemListRow[]> {
    let sql = `
      SELECT i.*,
             COALESCE((SELECT SUM(sb.quantity_in_stock)
                         FROM stock_batches sb
                        WHERE sb.item_id = i.id AND sb.is_active = 1), 0) AS current_stock,
             (SELECT GROUP_CONCAT(t.name, ', ')
                FROM item_tag_links l
                JOIN item_tags t ON t.id = l.tag_id
               WHERE l.item_id = i.id) AS tags,
             (SELECT MAX(d) FROM (
                SELECT po.manufacturing_date AS d
                  FROM production_consumption pc
                  JOIN production_orders po ON po.id = pc.production_order_id
                 WHERE pc.component_item_id = i.id
                UNION ALL
                SELECT pk.manufacturing_date AS d
                  FROM packing_consumption pkc
                  JOIN packing_orders pk ON pk.id = pkc.packing_order_id
                 WHERE pkc.component_item_id = i.id
             )) AS last_consumed_at
        FROM items i
       WHERE i.company_id = ?`;
    const params: Array<string | number> = [companyId];
    if (opts.activeOnly !== false) sql += " AND i.is_active = 1";
    if (opts.unpricedOnly) {
      // Missing-prices tool: stock that is actually there, still worth nothing,
      // and cannot be priced from a purchase invoice either. Same rule as the
      // trial balance's "Unpriced items" memo, plus the invoice guard.
      sql +=
        " AND i.purchase_price = 0" +
        " AND NOT EXISTS (SELECT 1 FROM purchase_invoice_items pii WHERE pii.item_id = i.id)" +
        " AND EXISTS (SELECT 1 FROM stock_batches sb" +
        "              WHERE sb.item_id = i.id AND sb.is_active = 1 AND sb.quantity_in_stock > 0" +
        "                AND sb.purchase_price = 0" +
        "                AND (sb.raw_unit_cost + sb.packing_unit_cost) = 0)";
    }
    if (opts.itemType) {
      sql += " AND i.item_type = ?";
      params.push(opts.itemType);
    }
    if (opts.search) {
      sql += " AND (i.item_name LIKE ? OR i.item_code LIKE ?)";
      const like = `%${opts.search}%`;
      params.push(like, like);
    }
    sql += " ORDER BY i.item_name";
    return this.db.all<ItemListRow>(sql, params);
  }

  /** Every production/packing run that consumed an item, oldest first. */
  async consumptionHistory(companyId = 1): Promise<ItemConsumptionRow[]> {
    return this.db.all<ItemConsumptionRow>(
      `SELECT pc.component_item_id AS item_id,
              'PRODUCTION' AS kind,
              po.order_number AS order_number,
              po.manufacturing_date AS manufacturing_date,
              pc.quantity_consumed AS quantity_consumed
         FROM production_consumption pc
         JOIN production_orders po ON po.id = pc.production_order_id
        WHERE po.company_id = ?
        UNION ALL
        SELECT pkc.component_item_id AS item_id,
               'PACKING' AS kind,
               pk.order_number AS order_number,
               pk.manufacturing_date AS manufacturing_date,
               pkc.quantity_consumed AS quantity_consumed
          FROM packing_consumption pkc
          JOIN packing_orders pk ON pk.id = pkc.packing_order_id
         WHERE pk.company_id = ?
        ORDER BY manufacturing_date, order_number, item_id`,
      [companyId, companyId],
    );
  }

  /**
   * What the item last cost on a confirmed purchase invoice, or null when it
   * was never bought. Last rung of the costing fallback for opening stock that
   * was added without a price.
   */
  async lastPurchaseCost(itemId: number, companyId = 1): Promise<number | null> {
    const row = await this.db.get<{ unit_cost: number }>(
      `SELECT pii.unit_cost
         FROM purchase_invoice_items pii
         JOIN purchase_invoices pi ON pi.id = pii.invoice_id
        WHERE pii.item_id = ? AND pi.company_id = ? AND pi.status = 'CONFIRMED'
        ORDER BY date(pi.invoice_date) DESC, pii.id DESC
        LIMIT 1`,
      [itemId, companyId],
    );
    return row ? Number(row.unit_cost) : null;
  }

  async update(id: number, data: InsertData): Promise<void> {    const cols = Object.keys(data);
    if (cols.length === 0) return;
    await this.db.run(
      `UPDATE items SET ${cols.map((col) => `${col} = ?`).join(", ")} WHERE id = ?`,
      [...cols.map((col) => data[col] ?? null), id],
    );
  }

  async deactivate(id: number): Promise<void> {
    await this.db.run("UPDATE items SET is_active = 0 WHERE id = ?", [id]);
  }

  async insert(data: InsertData): Promise<number> {
    return insertRow(this.db, "items", data);
  }
}
