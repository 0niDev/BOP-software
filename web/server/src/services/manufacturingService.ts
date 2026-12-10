/**
 * Manufacturing service, two independent stages:
 *
 *  Production (formulation): raw materials -> a batch of the "(Unpacked) <BOM>"
 *  finished-good item. Journals Dr Inventory - Finished Goods / Cr the raw
 *  material inventory accounts.
 *
 *  Packing: unpacked bulk + packing materials -> saleable finished goods, on its
 *  own packing order. Journals Dr Inventory - Finished Goods / Cr the inventory
 *  accounts of everything consumed (the unpacked bulk is itself finished goods).
 *
 * Both stages create Draft orders; stock and journals only move when the user
 * explicitly produces or packs.
 */
import type { SqlDatabase } from "../db/types.js";
import { SystemAccountCodes, type ItemType } from "../domain/enums.js";
import { NotFoundError, ValidationError } from "../domain/errors.js";
import { Decimal, dec, round2, toQuantity, toStorage } from "../domain/money.js";
import { insertRow } from "../repositories/base.js";
import { ItemRepository, type ItemRow } from "../repositories/itemRepository.js";
import { JournalRepository } from "../repositories/journalRepository.js";
import {
  ManufacturingRepository,
  type BomComponentRow,
  type BomRow,
  type PackingOrderRow,
  type ProductionOrderRow,
} from "../repositories/manufacturingRepository.js";
import { StockBatchRepository, type StockBatchRow } from "../repositories/stockBatchRepository.js";
import { SystemAccountResolver } from "../repositories/systemAccounts.js";
import { AccountingService, type JournalLineInput } from "./accountingService.js";
import { INVENTORY_ACCOUNT_BY_TYPE, ItemService } from "./itemService.js";

/** Prefix of the intermediate inventory item a formulation BOM produces. */
export const UNPACKED_ITEM_PREFIX = "(Unpacked) ";

export interface BomComponentInput {
  componentItemId: number;
  quantityRequired: number | string;
  wastagePercent?: number | string;
}

export interface CreateBomInput {
  /**
   * Formulation BOMs may omit it: the "(Unpacked) <BOM name>" output item is
   * created (or reused) automatically. Packing BOMs require the finished good.
   */
  finishedItemId?: number | null;
  outputQuantity: number | string;
  components: readonly BomComponentInput[];
  bomName?: string | null;
  notes?: string | null;
  companyId?: number;
}

export interface UpdateBomInput {
  finishedItemId?: number | null;
  outputQuantity: number | string;
  components: readonly BomComponentInput[];
  bomName?: string | null;
  notes?: string | null;
  isActive?: boolean;
}

/** One consumed material line in the production & packing report. */
export interface ManufacturingReportLine {
  itemName: string;
  unit: string;
  itemType: string;
  batchNumber: string | null;
  quantity: number;
  unitCost: number;
  amount: number;
  /** False for the unpacked bulk a packing order consumes: quantity only. */
  costed: boolean;
}

/** One production or packing order, with its materials, in the report. */
export interface ManufacturingReportOrder {
  type: "Production" | "Packing";
  orderNumber: string;
  date: string;
  expiryDate: string | null;
  bomName: string;
  outputItemName: string;
  outputUnit: string;
  status: string;
  plannedQuantity: number;
  actualQuantity: number;
  wastageQuantity: number;
  outputBatchNumber: string | null;
  rawMaterialCost: number;
  packingMaterialCost: number;
  totalCost: number;
  notes: string | null;
  consumptions: ManufacturingReportLine[];
}

export interface CreateProductionOrderInput {
  /** Saved formulation BOM to produce from — omit for a manual run. */
  bomId?: number | null;
  plannedQuantity: number | string;
  manufacturingDate: string;
  orderNumber?: string | null;
  expiryDate?: string | null;
  notes?: string | null;
  warehouseId?: number;
  createdBy?: number | null;
  companyId?: number;
  /** Manual run: name for the per-unit BOM saved from this run … */
  bomName?: string | null;
  /** … and the raw-material totals consumed by the whole run. */
  components?: readonly BomComponentInput[] | null;
}

export interface CompleteProductionInput {
  actualQuantity: number | string;
  wastageQuantity?: number | string;
  outputBatchNumber?: string | null;
}

export interface UpdateProductionOrderInput {
  /** Omit for a manual run, which saves a new per-unit BOM from `components`. */
  bomId?: number | null;
  plannedQuantity: number | string;
  manufacturingDate: string;
  expiryDate?: string | null;
  notes?: string | null;
  /** Manual run: name for the newly saved per-unit BOM. */
  bomName?: string | null;
  /** The run's own recipe (per output unit). Saved on the order, not the BOM. */
  components?: readonly BomComponentInput[] | null;
}

export interface CreatePackingOrderInput {
  /** Saved packing BOM — omit for a manual run (which saves one). */
  bomId?: number | null;
  plannedQuantity: number | string;
  manufacturingDate: string;
  orderNumber?: string | null;
  expiryDate?: string | null;
  notes?: string | null;
  warehouseId?: number;
  createdBy?: number | null;
  companyId?: number;
  /** Manual run: name for the per-unit packing BOM … */
  packingBomName?: string | null;
  /** … the finished good produced … */
  outputItemId?: number | null;
  /** … the unpacked bulk consumed … */
  unpackedItemId?: number | null;
  /** … its total quantity for the run … */
  unpackedQuantity?: number | string | null;
  /** … and the packing-material totals for the run. */
  materials?: readonly BomComponentInput[] | null;
  /** The run's own recipe (per output unit, unpacked line included). */
  components?: readonly BomComponentInput[] | null;
}

export interface UpdatePackingOrderInput {
  /** Omit for a manual run, which saves a new per-unit BOM from the totals. */
  bomId?: number | null;
  plannedQuantity: number | string;
  manufacturingDate: string;
  expiryDate?: string | null;
  notes?: string | null;
  /** Manual run: the fresh per-unit packing BOM spec. */
  packingBomName?: string | null;
  outputItemId?: number | null;
  unpackedItemId?: number | null;
  unpackedQuantity?: number | string | null;
  materials?: readonly BomComponentInput[] | null;
  /** The run's own recipe (per output unit, unpacked line included). */
  components?: readonly BomComponentInput[] | null;
}

export interface UpdatePackingOrderHeaderInput {
  /** New order number. Blank keeps the current one. */
  orderNumber?: string | null;
  manufacturingDate: string;
  expiryDate?: string | null;
  notes?: string | null;
}

export interface UpdateProductionOrderHeaderInput {
  /** New order number. Blank keeps the current one. */
  orderNumber?: string | null;
  manufacturingDate: string;
  expiryDate?: string | null;
  notes?: string | null;
}

/**
 * Reopen a completed order. `force` skips the "reopen that order first" guard:
 * the order's own output movement is still undone, but downstream movements
 * (a completed pack, a sale) are left in place and the output batch is allowed
 * to go negative instead of blocking the edit.
 */
export interface ReopenOrderInput {
  force?: boolean;
}

export interface PackPackingOrderInput {
  /** Items/packages to make now. Defaults to the order's planned quantity. */
  units?: number | string | null;
  /** Unpacked bulk consumed now. Defaults to the BOM ratio. */
  unpackedQuantity?: number | string | null;
  /** Packing materials used now. Defaults to the order's recipe. */
  materials?: readonly { itemId: number; quantity: number | string }[] | null;
  outputBatchNumber?: string | null;
}

/** One line of a run's own recipe (same per-output-unit scale as a BOM). */
interface OrderComponent {
  componentItemId: number;
  quantityRequired: number;
  wastagePercent: number;
}

interface ValidatedComponent {
  componentItemId: number;
  quantityRequired: Decimal;
  wastagePercent: Decimal;
  itemType: ItemType;
}

interface ConsumedMaterial {
  itemId: number;
  itemType: ItemType;
  batchId: number | null;
  quantity: Decimal;
  unitCost: Decimal;
  cost: Decimal;
}

/** One batch's share of a consumption: the quantity drawn from it and its cost. */
interface ConsumptionShare {
  batchId: number;
  quantity: Decimal;
  unitCost: Decimal;
  cost: Decimal;
}

export class ManufacturingService {
  private readonly items: ItemRepository;
  private readonly batches: StockBatchRepository;
  private readonly manufacturing: ManufacturingRepository;
  private readonly journal: JournalRepository;
  private readonly accounting: AccountingService;
  private readonly itemService: ItemService;

  constructor(
    private readonly db: SqlDatabase,
    private readonly companyId = 1,
  ) {
    this.items = new ItemRepository(db);
    this.batches = new StockBatchRepository(db);
    this.manufacturing = new ManufacturingRepository(db);
    this.journal = new JournalRepository(db);
    this.accounting = new AccountingService(db, companyId);
    this.itemService = new ItemService(db, companyId);
  }

  // --- BOM ---------------------------------------------------------------
  async listBoms(activeOnly = true): Promise<BomRow[]> {
    return this.manufacturing.listBoms(this.companyId, activeOnly);
  }

  async getBom(id: number): Promise<{ bom: BomRow; components: BomComponentRow[] }> {
    const bom = await this.manufacturing.findBomById(id);
    if (!bom) throw new NotFoundError(`BOM ${id} not found.`);
    const components = await this.manufacturing.findBomComponents(id);
    return { bom, components };
  }

  async createBom(
    input: CreateBomInput,
  ): Promise<{ id: number; bomName: string; finishedItemId: number }> {
    const companyId = input.companyId ?? this.companyId;
    const outputQuantity = dec(input.outputQuantity);
    if (outputQuantity.lessThanOrEqualTo(0)) {
      throw new ValidationError("Output quantity must be greater than 0.");
    }
    if (!input.components || input.components.length === 0) {
      throw new ValidationError("At least one component is required.");
    }
    const name = input.bomName?.trim() || null;
    if (name && (await this.manufacturing.findBomByName(name, companyId))) {
      throw new ValidationError(`BOM name '${name}' already exists.`);
    }

    const components = await this.validateComponents(input.components);
    if (components.phase === "PACKING" && input.finishedItemId == null) {
      throw new ValidationError("A packing BOM needs the finished output item.");
    }
    if (input.finishedItemId != null) {
      await this.requireFinishedItem(input.finishedItemId);
    }

    return this.db.transaction(async () => {
      const bomName = name ?? (await this.journal.nextVoucherNumber(companyId, "BOM"));
      const finished =
        input.finishedItemId != null
          ? await this.items.requireById(input.finishedItemId)
          : await this.ensureUnpackedItem(bomName, components.components);
      const bomId = await this.manufacturing.insertBom({
        company_id: companyId,
        finished_item_id: finished.id,
        bom_name: bomName,
        output_quantity: toQuantity(outputQuantity),
        notes: input.notes ?? null,
        phase: components.phase,
        is_active: 1,
      });
      for (const component of components.components) {
        await this.manufacturing.insertBomComponent({
          bom_id: bomId,
          component_item_id: component.componentItemId,
          quantity_required: toQuantity(component.quantityRequired),
          wastage_percent: toStorage(component.wastagePercent),
        });
      }
      return { id: bomId, bomName, finishedItemId: finished.id };
    });
  }

  async updateBom(id: number, input: UpdateBomInput): Promise<{ id: number; bomName: string }> {
    const existing = await this.manufacturing.findBomById(id);
    if (!existing) throw new NotFoundError(`BOM ${id} not found.`);

    const outputQuantity = dec(input.outputQuantity);
    if (outputQuantity.lessThanOrEqualTo(0)) {
      throw new ValidationError("Output quantity must be greater than 0.");
    }
    if (!input.components || input.components.length === 0) {
      throw new ValidationError("At least one component is required.");
    }
    const bomName = input.bomName?.trim() || existing.bom_name;
    if (bomName !== existing.bom_name) {
      if (await this.manufacturing.findBomByName(bomName, this.companyId)) {
        throw new ValidationError(`BOM name '${bomName}' already exists.`);
      }
    }
    const components = await this.validateComponents(input.components);
    // Renaming a formulation BOM must not touch its "(Unpacked)" item (Q3).
    const finishedItemId = input.finishedItemId ?? existing.finished_item_id;
    await this.requireFinishedItem(finishedItemId);

    await this.db.transaction(async () => {
      await this.manufacturing.updateBom(id, {
        finished_item_id: finishedItemId,
        bom_name: bomName,
        output_quantity: toQuantity(outputQuantity),
        notes: input.notes ?? existing.notes,
        phase: components.phase,
        is_active: input.isActive === false ? 0 : existing.is_active,
      });
      await this.manufacturing.deleteBomComponents(id);
      for (const component of components.components) {
        await this.manufacturing.insertBomComponent({
          bom_id: id,
          component_item_id: component.componentItemId,
          quantity_required: toQuantity(component.quantityRequired),
          wastage_percent: toStorage(component.wastagePercent),
        });
      }
    });
    return { id, bomName };
  }

  async deleteBom(id: number): Promise<void> {
    const existing = await this.manufacturing.findBomById(id);
    if (!existing) throw new NotFoundError(`BOM ${id} not found.`);
    if ((await this.manufacturing.countOrdersUsingBom(id)) > 0) {
      throw new ValidationError("Cannot delete a BOM that is used by production or packing orders.");
    }
    await this.db.transaction(async () => {
      await this.manufacturing.deleteBomComponents(id);
      await this.manufacturing.deleteBom(id);
    });
  }

  private async requireFinishedItem(id: number): Promise<ItemRow> {
    const item = await this.items.requireById(id);
    if (item.item_type !== "FINISHED_GOOD") {
      throw new ValidationError("Finished item must be of type FINISHED_GOOD.");
    }
    return item;
  }

  /** The "(Unpacked) <BOM name>" output item of a formulation BOM. */
  private async ensureUnpackedItem(
    bomName: string,
    components: readonly ValidatedComponent[],
  ): Promise<ItemRow> {
    const itemName = `${UNPACKED_ITEM_PREFIX}${bomName}`;
    const existing = await this.items.findByName(itemName, this.companyId);
    if (existing) return existing;
    // Bulk is measured in the first component's unit (e.g. KG or L).
    const first = await this.items.requireById(components[0]!.componentItemId);
    return this.itemService.create({
      itemName,
      itemType: "FINISHED_GOOD",
      unit: first.unit,
    });
  }

  private async validateComponents(
    components: readonly BomComponentInput[],
  ): Promise<{ components: ValidatedComponent[]; phase: "FORMULATION" | "PACKING" }> {
    const validated: ValidatedComponent[] = [];
    let rawName = "";
    let otherName = "";
    let finishedCount = 0;

    for (const raw of components) {
      const quantityRequired = dec(raw.quantityRequired);
      if (!raw.componentItemId || quantityRequired.lessThanOrEqualTo(0)) {
        throw new ValidationError("Each component requires an item and quantity.");
      }
      const item = await this.items.requireById(raw.componentItemId);
      if (
        item.item_type !== "RAW_MATERIAL" &&
        item.item_type !== "PACKING_MATERIAL" &&
        item.item_type !== "FINISHED_GOOD"
      ) {
        throw new ValidationError(
          `Component '${item.item_name}' must be a raw, packing or finished-good item.`,
        );
      }
      if (item.item_type === "RAW_MATERIAL") {
        rawName ||= item.item_name;
      } else {
        otherName ||= item.item_name;
        if (item.item_type === "FINISHED_GOOD") finishedCount += 1;
      }
      const wastagePercent = dec(raw.wastagePercent ?? 0);
      if (wastagePercent.lessThan(0) || wastagePercent.greaterThan(100)) {
        throw new ValidationError("Wastage percentage must be between 0 and 100.");
      }
      validated.push({
        componentItemId: item.id,
        quantityRequired,
        wastagePercent,
        itemType: item.item_type,
      });
    }

    // The formulation stage (raw materials) and the packing stage (unpacked
    // bulk + packaging) are separate recipes and never mix.
    if (rawName && otherName) {
      throw new ValidationError(
        `A BOM cannot mix raw materials and packing/finished materials ('${rawName}' + '${otherName}'). ` +
          "Keep the formulation BOM (raw materials) and the packing BOM separate.",
      );
    }
    if (finishedCount > 1) {
      throw new ValidationError("A packing BOM can consume only one unpacked material.");
    }
    return { components: validated, phase: rawName ? "FORMULATION" : "PACKING" };
  }

  /**
   * Validate a run's own recipe and serialise it for the order. `undefined`
   * means "leave whatever the order has"; `null` clears it (use the BOM).
   */
  private async recipeJson(
    components: readonly BomComponentInput[] | null | undefined,
    kind: "production" | "packing",
  ): Promise<string | null | undefined> {
    if (components === undefined) return undefined;
    if (components === null || components.length === 0) return null;
    return JSON.stringify(await this.validateOrderComponents(components, kind));
  }

  /**
   * A run's recipe may skip a material with 0 and may add lines, so it is a
   * per-order list, not the BOM. Zero quantities are kept (the line stays on
   * screen) but never consumed.
   */
  private async validateOrderComponents(
    components: readonly BomComponentInput[],
    kind: "production" | "packing",
  ): Promise<OrderComponent[]> {
    const rows: OrderComponent[] = [];
    const seen = new Set<number>();
    let unpackedCount = 0;
    let usedCount = 0;
    for (const raw of components) {
      const item = await this.items.requireById(raw.componentItemId);
      const quantityRequired = dec(raw.quantityRequired);
      if (quantityRequired.lessThan(0)) {
        throw new ValidationError(`Quantity for '${item.item_name}' cannot be negative.`);
      }
      const wastagePercent = dec(raw.wastagePercent ?? 0);
      if (wastagePercent.lessThan(0) || wastagePercent.greaterThan(100)) {
        throw new ValidationError("Wastage percentage must be between 0 and 100.");
      }
      if (kind === "production" && item.item_type !== "RAW_MATERIAL") {
        throw new ValidationError(`'${item.item_name}' is not a raw material.`);
      }
      if (
        kind === "packing" &&
        item.item_type !== "PACKING_MATERIAL" &&
        item.item_type !== "FINISHED_GOOD"
      ) {
        throw new ValidationError(`'${item.item_name}' is not a packing material or unpacked item.`);
      }
      if (item.item_type === "FINISHED_GOOD") unpackedCount += 1;
      if (seen.has(item.id)) {
        throw new ValidationError(`'${item.item_name}' appears more than once.`);
      }
      seen.add(item.id);
      if (quantityRequired.greaterThan(0)) usedCount += 1;
      rows.push({
        componentItemId: item.id,
        quantityRequired: toQuantity(quantityRequired),
        wastagePercent: toStorage(wastagePercent),
      });
    }
    if (usedCount === 0) {
      throw new ValidationError("At least one material must use a quantity greater than 0.");
    }
    if (kind === "packing" && unpackedCount !== 1) {
      throw new ValidationError("A packing run needs exactly one unpacked material.");
    }
    return rows;
  }

  /** A run's saved recipe, falling back to its BOM for older orders. */
  private orderComponents(
    json: string | null | undefined,
    bomComponents: readonly BomComponentRow[],
  ): OrderComponent[] {
    const parsed = this.parseOrderComponents(json);
    if (parsed) return parsed;
    return bomComponents.map((component) => ({
      componentItemId: component.component_item_id,
      quantityRequired: component.quantity_required,
      wastagePercent: component.wastage_percent,
    }));
  }

  private parseOrderComponents(json: string | null | undefined): OrderComponent[] | null {
    if (!json) return null;
    try {
      const parsed = JSON.parse(json) as unknown;
      if (!Array.isArray(parsed) || parsed.length === 0) return null;
      const rows: OrderComponent[] = [];
      for (const value of parsed) {
        const row = value as Partial<OrderComponent>;
        const itemId = Number(row.componentItemId);
        const quantityRequired = Number(row.quantityRequired);
        const wastagePercent = Number(row.wastagePercent ?? 0);
        if (!Number.isInteger(itemId) || itemId <= 0) return null;
        if (!Number.isFinite(quantityRequired) || quantityRequired < 0) return null;
        rows.push({
          componentItemId: itemId,
          quantityRequired,
          wastagePercent: Number.isFinite(wastagePercent) ? wastagePercent : 0,
        });
      }
      return rows;
    } catch {
      return null; // corrupt row: fall back to the BOM rather than fail the run
    }
  }

  /**
   * Refuse a run that needs more than the warehouse holds. Manufacturing used
   * to drive batches negative; now the shortfall is reported instead.
   */
  private async assertStock(
    required: ReadonlyArray<{ item: ItemRow; quantity: Decimal }>,
    warehouseId: number,
  ): Promise<void> {
    const shortfalls: string[] = [];
    for (const entry of required) {
      if (entry.quantity.lessThanOrEqualTo(0)) continue;
      const available = dec(await this.batches.getAvailableStock(entry.item.id, warehouseId));
      if (entry.quantity.lessThanOrEqualTo(available)) continue;
      const have = available.lessThan(0) ? new Decimal(0) : available;
      shortfalls.push(
        `${entry.item.item_name}: need ${entry.quantity.toNumber()} ${entry.item.unit}, ` +
          `have ${have.toNumber()} ${entry.item.unit}`,
      );
    }
    if (shortfalls.length === 0) return;
    const shown = shortfalls.slice(0, 5).join("; ");
    const more = shortfalls.length > 5 ? ` and ${shortfalls.length - 5} more` : "";
    throw new ValidationError(`Not enough stock for this run — ${shown}${more}.`);
  }

  // --- Production orders -------------------------------------------------
  async listProductionOrders(): Promise<ProductionOrderRow[]> {
    return this.manufacturing.listOrders(this.companyId);
  }

  async getProductionOrder(
    id: number,
  ): Promise<{
    order: ProductionOrderRow;
    consumptions: Record<string, unknown>[];
    components: OrderComponent[];
  }> {
    const order = await this.manufacturing.findOrderById(id);
    if (!order) throw new NotFoundError(`Production order ${id} not found.`);
    const consumptions = await this.manufacturing.findConsumptions(id);
    const bomComponents = await this.manufacturing.findBomComponents(order.bom_id);
    return {
      order,
      consumptions,
      components: this.orderComponents(order.components_json, bomComponents),
    };
  }

  async createProductionOrder(
    input: CreateProductionOrderInput,
  ): Promise<{ id: number; orderNumber: string; bomId: number; finishedItemId: number }> {
    const companyId = input.companyId ?? this.companyId;
    const warehouseId = input.warehouseId ?? 1;
    const plannedQuantity = dec(input.plannedQuantity);
    if (plannedQuantity.lessThanOrEqualTo(0)) {
      throw new ValidationError("Planned quantity must be greater than 0.");
    }

    // Manual run: no saved BOM, so save the typed per-item amounts as the
    // per-unit recipe. Producing multiplies them by the output quantity.
    if (input.bomId == null) {
      const bom = await this.createManualProductionBom(input, companyId);
      return this.db.transaction(async () => {
        const orderNumber = await this.resolveOrderNumber(input.orderNumber, companyId);
        const id = await this.manufacturing.insertOrder({
          company_id: companyId,
          warehouse_id: warehouseId,
          order_number: orderNumber,
          bom_id: bom.id,
          planned_quantity: toQuantity(plannedQuantity),
          manufacturing_date: input.manufacturingDate,
          expiry_date: input.expiryDate ?? null,
          notes: input.notes ?? null,
          created_by: input.createdBy ?? null,
          status: "DRAFT",
        });
        return { id, orderNumber, bomId: bom.id, finishedItemId: bom.finishedItemId };
      });
    }

    const orderNumber = await this.resolveOrderNumber(input.orderNumber, companyId);
    const bom = await this.manufacturing.findBomById(input.bomId);
    if (!bom) throw new ValidationError("BOM does not exist.");
    if (bom.phase === "PACKING") {
      throw new ValidationError("This is a packing BOM — create a packing order instead.");
    }

    const componentsJson = await this.recipeJson(input.components, "production");
    const id = await this.manufacturing.insertOrder({
      company_id: companyId,
      warehouse_id: warehouseId,
      order_number: orderNumber,
      bom_id: bom.id,
      planned_quantity: toQuantity(plannedQuantity),
      manufacturing_date: input.manufacturingDate,
      expiry_date: input.expiryDate ?? null,
      notes: input.notes ?? null,
      created_by: input.createdBy ?? null,
      status: "DRAFT",
      components_json: componentsJson ?? null,
    });
    return { id, orderNumber, bomId: bom.id, finishedItemId: bom.finished_item_id };
  }

  /** Save a manual run's typed per-item amounts as a new per-unit production BOM. */
  private async createManualProductionBom(
    input: { bomName?: string | null; components?: readonly BomComponentInput[] | null },
    companyId: number,
  ): Promise<{ id: number; finishedItemId: number }> {
    if (!input.bomName?.trim() || !input.components || input.components.length === 0) {
      throw new ValidationError(
        "A saved BOM, or a BOM name with the run's component totals, is required.",
      );
    }
    const bom = await this.createBom({
      bomName: input.bomName,
      outputQuantity: 1,
      components: input.components.map((component) => ({
        componentItemId: component.componentItemId,
        quantityRequired: toQuantity(dec(component.quantityRequired)),
      })),
      notes: "Saved from a production run",
      companyId,
    });
    return { id: bom.id, finishedItemId: bom.finishedItemId };
  }

  async updateProductionOrder(id: number, input: UpdateProductionOrderInput): Promise<void> {
    const order = await this.manufacturing.findOrderById(id);
    if (!order) throw new NotFoundError(`Production order ${id} not found.`);
    if (order.status !== "DRAFT") {
      throw new ValidationError(`Cannot edit an order with status '${order.status}'.`);
    }
    const plannedQuantity = dec(input.plannedQuantity);
    if (plannedQuantity.lessThanOrEqualTo(0)) {
      throw new ValidationError("Planned quantity must be greater than 0.");
    }
    let bomId = input.bomId ?? null;
    if (bomId == null) {
      // Manual run on an edit: save the typed amounts as a brand-new per-unit BOM.
      bomId = (await this.createManualProductionBom(input, this.companyId)).id;
    } else {
      const bom = await this.manufacturing.findBomById(bomId);
      if (!bom) throw new ValidationError("BOM does not exist.");
      if (bom.phase === "PACKING") {
        throw new ValidationError("This is a packing BOM — create a packing order instead.");
      }
    }

    // The run's own figures live on the order; the BOM is only changed through
    // the explicit "Update BOM" action, so no [ORDER-NUM] copies are created.
    const componentsJson = await this.recipeJson(input.components, "production");
    await this.manufacturing.updateOrder(id, {
      bom_id: bomId,
      planned_quantity: toQuantity(plannedQuantity),
      manufacturing_date: input.manufacturingDate,
      expiry_date: input.expiryDate ?? null,
      notes: input.notes ?? null,
      updated_at: new Date().toISOString(),
      ...(componentsJson !== undefined ? { components_json: componentsJson } : {}),
    });
  }

  async deleteProductionOrder(id: number): Promise<void> {
    const order = await this.manufacturing.findOrderById(id);
    if (!order) throw new NotFoundError(`Production order ${id} not found.`);
    if (order.status !== "DRAFT") {
      throw new ValidationError(`Cannot delete an order with status '${order.status}'.`);
    }
    await this.manufacturing.deleteOrder(id);
  }

  /** Explicit order number (rejected if taken) or the next PRODUCTION_ORDER one. */
  private async resolveOrderNumber(
    requested: string | null | undefined,
    companyId: number,
  ): Promise<string> {
    const orderNumber = requested?.trim() || "";
    if (!orderNumber) {
      return this.journal.nextVoucherNumber(companyId, "PRODUCTION_ORDER");
    }
    if (await this.manufacturing.orderNumberExists(orderNumber, companyId)) {
      throw new ValidationError(`Order number '${orderNumber}' already exists.`);
    }
    return orderNumber;
  }

  async startProduction(orderId: number): Promise<void> {
    const order = await this.manufacturing.findOrderById(orderId);
    if (!order) throw new NotFoundError(`Production order ${orderId} not found.`);
    if (order.status !== "DRAFT") {
      throw new ValidationError(`Cannot start an order with status '${order.status}'.`);
    }
    await this.manufacturing.updateOrder(orderId, { status: "IN_PROGRESS" });
  }

  /** Consume raw materials and put a batch of the unpacked item into stock. */
  async produceProduction(
    orderId: number,
    input: CompleteProductionInput,
  ): Promise<{ id: number; productionCost: number; journalEntryId: number; outputBatchNumber: string }> {
    const order = await this.manufacturing.findOrderById(orderId);
    if (!order) throw new NotFoundError(`Production order ${orderId} not found.`);
    if (order.status !== "IN_PROGRESS") {
      throw new ValidationError(`Cannot produce an order with status '${order.status}'.`);
    }
    if (dec(order.actual_quantity).greaterThan(0)) {
      throw new ValidationError("This order has already been produced.");
    }
    const actualQuantity = dec(input.actualQuantity);
    if (actualQuantity.lessThanOrEqualTo(0)) {
      throw new ValidationError("Actual quantity must be greater than 0.");
    }
    const wastageQuantity = dec(input.wastageQuantity ?? 0);
    if (wastageQuantity.lessThan(0)) {
      throw new ValidationError("Wastage quantity cannot be negative.");
    }

    const bom = await this.manufacturing.findBomById(order.bom_id);
    if (!bom) throw new ValidationError("BOM not found.");
    const bomComponents = await this.manufacturing.findBomComponents(bom.id);
    const ratio = actualQuantity.dividedBy(dec(bom.output_quantity));

    // The run uses its own recipe when it has one; 0 means "skip this run".
    const required: Array<{ item: ItemRow; quantity: Decimal }> = [];
    for (const component of this.orderComponents(order.components_json, bomComponents)) {
      if (dec(component.quantityRequired).lessThanOrEqualTo(0)) continue;
      const item = await this.items.requireById(component.componentItemId);
      // Packing and unpacked materials belong to the packing stage.
      if (item.item_type !== "RAW_MATERIAL") continue;
      const requiredQty = dec(component.quantityRequired).times(ratio);
      const wastageQty = requiredQty.times(dec(component.wastagePercent).dividedBy(100));
      required.push({ item, quantity: requiredQty.plus(wastageQty) });
    }
    if (required.length === 0) {
      throw new ValidationError("This run has no raw materials to produce.");
    }
    await this.assertStock(required, order.warehouse_id);

    const materials: ConsumedMaterial[] = [];
    let rawCost = new Decimal(0);
    for (const entry of required) {
      // Draw the requirement FIFO across the batches it actually came from, so
      // each price layer consumed is costed at its own purchase price.
      const shares = await this.planConsumption(entry.item, order.warehouse_id, entry.quantity);
      for (const share of shares) {
        rawCost = rawCost.plus(share.cost);
        materials.push({
          itemId: entry.item.id,
          itemType: entry.item.item_type,
          batchId: share.batchId,
          quantity: share.quantity,
          unitCost: share.unitCost,
          cost: share.cost,
        });
      }
    }

    const outputBatchNumber = await this.uniqueBatchNumber(
      bom.finished_item_id,
      order.warehouse_id,
      input.outputBatchNumber,
      order.order_number,
    );
    const journalLines = await this.consumptionJournal(
      materials,
      SystemAccountCodes.INVENTORY_FINISHED_GOODS,
      `Unpacked production output - ${order.order_number}`,
      `Raw materials consumed - ${order.order_number}`,
    );

    return this.db.transaction(async () => {
      await this.manufacturing.updateOrder(orderId, {
        actual_quantity: toQuantity(actualQuantity),
        wastage_quantity: toQuantity(wastageQuantity),
        output_batch_number: outputBatchNumber,
        production_cost: toStorage(rawCost),
        raw_material_cost: toStorage(rawCost),
        packing_material_cost: 0,
        status: "COMPLETED",
        completed_at: new Date().toISOString(),
      });

      for (const material of materials) {
        if (material.batchId === null) continue;
        await this.manufacturing.insertConsumption({
          production_order_id: orderId,
          component_item_id: material.itemId,
          batch_id: material.batchId,
          quantity_consumed: toQuantity(material.quantity),
          unit_cost: toStorage(material.unitCost),
        });
        await this.batches.adjustQuantity(material.batchId, -toQuantity(material.quantity));
        await insertRow(this.db, "stock_movements", {
          item_id: material.itemId,
          batch_id: material.batchId,
          warehouse_id: order.warehouse_id,
          movement_type: "PRODUCTION_CONSUME",
          quantity: -toQuantity(material.quantity),
          unit_cost: toStorage(material.unitCost),
          reference_table: "production_orders",
          reference_id: orderId,
          movement_date: order.manufacturing_date,
          notes: `Production order ${order.order_number}`,
        });
      }

      const unitCost = rawCost.dividedBy(actualQuantity);
      const outputBatchId = await this.batches.insert({
        item_id: bom.finished_item_id,
        warehouse_id: order.warehouse_id,
        batch_number: outputBatchNumber,
        manufacturing_date: order.manufacturing_date,
        expiry_date: order.expiry_date,
        purchase_price: toStorage(unitCost),
        raw_unit_cost: toStorage(unitCost),
        packing_unit_cost: 0,
        quantity_in_stock: toQuantity(actualQuantity),
        is_active: 1,
      });
      await insertRow(this.db, "stock_movements", {
        item_id: bom.finished_item_id,
        batch_id: outputBatchId,
        warehouse_id: order.warehouse_id,
        movement_type: "PRODUCTION_IN",
        quantity: toQuantity(actualQuantity),
        unit_cost: toStorage(unitCost),
        reference_table: "production_orders",
        reference_id: orderId,
        movement_date: order.manufacturing_date,
        notes: `Production order ${order.order_number} (unpacked)`,
      });

      const journalEntryId = journalLines.length
        ? await this.accounting.postJournalEntry({
            voucherType: "MANUFACTURING",
            entryDate: new Date().toISOString().slice(0, 10),
            lines: journalLines,
            sourceTable: "production_orders",
            sourceId: orderId,
            narration: `Production order ${order.order_number} produced`,
            companyId: this.companyId,
          })
        : 0;

      return {
        id: orderId,
        productionCost: toStorage(rawCost),
        journalEntryId,
        outputBatchNumber,
      };
    });
  }

  /**
   * Reopen a completed production order: return consumed raw materials to
   * stock, undo the output batch and reset the order to DRAFT so it can be
   * edited and produced again.
   */
  async reopenProductionOrder(
    orderId: number,
    input: ReopenOrderInput = {},
  ): Promise<void> {
    const order = await this.manufacturing.findOrderById(orderId);
    if (!order) throw new NotFoundError(`Production order ${orderId} not found.`);
    if (order.status !== "COMPLETED") {
      throw new ValidationError(
        `Cannot reopen an order with status '${order.status}'; only a completed order can be reopened.`,
      );
    }

    await this.db.transaction(async () => {
      await this.reverseJournalEntry(
        "production_orders",
        orderId,
        `Reversal - production order ${order.order_number}`,
      );
      await this.returnConsumptions("production_consumption", "production_order_id", orderId);
      await this.removeOutputBatches(
        "production_orders",
        orderId,
        order.order_number,
        input.force === true,
      );
      await this.db.run("DELETE FROM production_consumption WHERE production_order_id = ?", [orderId]);
      await this.manufacturing.updateOrder(orderId, {
        actual_quantity: 0,
        wastage_quantity: 0,
        output_batch_number: null,
        production_cost: 0,
        raw_material_cost: 0,
        packing_material_cost: 0,
        status: "DRAFT",
        completed_at: null,
        updated_at: new Date().toISOString(),
      });
    });
  }

  // --- Packing orders ----------------------------------------------------
  async listPackingOrders(): Promise<PackingOrderRow[]> {
    return this.manufacturing.listPackingOrders(this.companyId);
  }

  async getPackingOrder(
    id: number,
  ): Promise<{
    order: PackingOrderRow;
    consumptions: Record<string, unknown>[];
    components: OrderComponent[];
  }> {
    const order = await this.manufacturing.findPackingOrderById(id);
    if (!order) throw new NotFoundError(`Packing order ${id} not found.`);
    const consumptions = await this.manufacturing.findPackingConsumptions(id);
    const bomComponents = await this.manufacturing.findBomComponents(order.bom_id);
    return {
      order,
      consumptions,
      components: this.orderComponents(order.components_json, bomComponents),
    };
  }

  async createPackingOrder(
    input: CreatePackingOrderInput,
  ): Promise<{ id: number; orderNumber: string; bomId: number; outputItemId: number }> {
    const companyId = input.companyId ?? this.companyId;
    const warehouseId = input.warehouseId ?? 1;
    const plannedQuantity = dec(input.plannedQuantity);
    if (plannedQuantity.lessThanOrEqualTo(0)) {
      throw new ValidationError("Items generated must be greater than 0.");
    }

    // Manual run: save a per-unit packing BOM from the run's totals.
    if (input.bomId == null) {
      const output = await this.createManualPackingBom(input, plannedQuantity, companyId);
      return this.db.transaction(async () => {
        const orderNumber = await this.resolvePackingOrderNumber(input.orderNumber, companyId);
        const id = await this.manufacturing.insertPackingOrder({
          company_id: companyId,
          warehouse_id: warehouseId,
          order_number: orderNumber,
          bom_id: output.bomId,
          planned_quantity: toQuantity(plannedQuantity),
          manufacturing_date: input.manufacturingDate,
          expiry_date: input.expiryDate ?? null,
          notes: input.notes ?? null,
          created_by: input.createdBy ?? null,
          status: "DRAFT",
        });
        return { id, orderNumber, bomId: output.bomId, outputItemId: output.outputItemId };
      });
    }

    const bom = await this.manufacturing.findBomById(input.bomId);
    if (!bom) throw new ValidationError("BOM does not exist.");
    if (bom.phase !== "PACKING") {
      throw new ValidationError("Packing needs a packing BOM.");
    }
    const orderNumber = await this.resolvePackingOrderNumber(input.orderNumber, companyId);
    const componentsJson = await this.recipeJson(input.components, "packing");
    const id = await this.manufacturing.insertPackingOrder({
      company_id: companyId,
      warehouse_id: warehouseId,
      order_number: orderNumber,
      bom_id: bom.id,
      planned_quantity: toQuantity(plannedQuantity),
      manufacturing_date: input.manufacturingDate,
      expiry_date: input.expiryDate ?? null,
      notes: input.notes ?? null,
      created_by: input.createdBy ?? null,
      status: "DRAFT",
      components_json: componentsJson ?? null,
    });
    return { id, orderNumber, bomId: bom.id, outputItemId: bom.finished_item_id };
  }

  /** Save a manual packing run's totals as a new per-unit packing BOM. */
  private async createManualPackingBom(
    input: CreatePackingOrderInput,
    plannedQuantity: Decimal,
    companyId: number,
  ): Promise<{ bomId: number; outputItemId: number }> {
    if (input.outputItemId == null || input.unpackedItemId == null) {
      throw new ValidationError("A packing order needs an output item and an unpacked material.");
    }
    const unpackedQuantity = dec(input.unpackedQuantity);
    if (unpackedQuantity.lessThanOrEqualTo(0)) {
      throw new ValidationError("Unpacked quantity must be greater than 0.");
    }
    const output = await this.requireFinishedItem(input.outputItemId);
    if (output.id === input.unpackedItemId) {
      throw new ValidationError("The output item must differ from the unpacked material.");
    }
    await this.requireFinishedItem(input.unpackedItemId);
    const materials = input.materials ?? [];
    for (const material of materials) {
      const item = await this.items.requireById(material.componentItemId);
      if (item.item_type !== "PACKING_MATERIAL") {
        throw new ValidationError(`'${item.item_name}' is not a packing material.`);
      }
    }

    const bom = await this.createBom({
      finishedItemId: output.id,
      outputQuantity: 1,
      bomName: input.packingBomName?.trim() || null,
      components: [
        {
          componentItemId: input.unpackedItemId!,
          quantityRequired: toQuantity(unpackedQuantity.dividedBy(plannedQuantity)),
        },
        ...materials.map((material) => ({
          componentItemId: material.componentItemId,
          quantityRequired: toQuantity(
            dec(material.quantityRequired).dividedBy(plannedQuantity),
          ),
        })),
      ],
      notes: "Saved from a packing run",
      companyId,
    });
    return { bomId: bom.id, outputItemId: output.id };
  }

  async updatePackingOrder(id: number, input: UpdatePackingOrderInput): Promise<void> {
    const order = await this.manufacturing.findPackingOrderById(id);
    if (!order) throw new NotFoundError(`Packing order ${id} not found.`);
    if (order.status !== "DRAFT") {
      throw new ValidationError(`Cannot edit an order with status '${order.status}'.`);
    }
    const plannedQuantity = dec(input.plannedQuantity);
    if (plannedQuantity.lessThanOrEqualTo(0)) {
      throw new ValidationError("Items generated must be greater than 0.");
    }
    let bomId = input.bomId ?? null;
    if (bomId == null) {
      // Manual run on an edit: save the typed totals as a brand-new per-unit BOM.
      bomId = (await this.createManualPackingBom(input, plannedQuantity, this.companyId)).bomId;
    } else {
      const bom = await this.manufacturing.findBomById(bomId);
      if (!bom) throw new ValidationError("BOM does not exist.");
      if (bom.phase !== "PACKING") throw new ValidationError("Packing needs a packing BOM.");
    }

    // The run's own figures live on the order; the BOM is only changed through
    // the explicit "Update BOM" action, so no [ORDER-NUM] copies are created.
    const componentsJson = await this.recipeJson(input.components, "packing");
    await this.manufacturing.updatePackingOrder(id, {
      bom_id: bomId,
      planned_quantity: toQuantity(plannedQuantity),
      manufacturing_date: input.manufacturingDate,
      expiry_date: input.expiryDate ?? null,
      notes: input.notes ?? null,
      updated_at: new Date().toISOString(),
      ...(componentsJson !== undefined ? { components_json: componentsJson } : {}),
    });
  }

  /**
   * Correct a production order's header (number, dates, notes) on any status.
   * Stock, consumption and the posted journal are untouched, so this is the
   * safe way to fix a typo on a COMPLETED order.
   */
  async updateProductionOrderHeader(
    id: number,
    input: UpdateProductionOrderHeaderInput,
  ): Promise<void> {
    const order = await this.manufacturing.findOrderById(id);
    if (!order) throw new NotFoundError(`Production order ${id} not found.`);

    const patch: {
      order_number?: string;
      manufacturing_date: string;
      expiry_date: string | null;
      notes: string | null;
      updated_at: string;
    } = {
      manufacturing_date: input.manufacturingDate,
      expiry_date: input.expiryDate ?? null,
      notes: input.notes ?? null,
      updated_at: new Date().toISOString(),
    };

    const orderNumber = input.orderNumber?.trim() ?? "";
    if (orderNumber && orderNumber !== order.order_number) {
      if (await this.manufacturing.orderNumberExists(orderNumber, order.company_id)) {
        throw new ValidationError(`Order number '${orderNumber}' already exists.`);
      }
      patch.order_number = orderNumber;
    }

    await this.manufacturing.updateOrder(id, patch);
  }

  /**
   * Correct a packing order's header (number, dates, notes) on any status.
   * Stock, consumption and the posted journal are untouched, so this is the
   * safe way to fix a typo on a COMPLETED order.
   */
  async updatePackingOrderHeader(
    id: number,
    input: UpdatePackingOrderHeaderInput,
  ): Promise<void> {
    const order = await this.manufacturing.findPackingOrderById(id);
    if (!order) throw new NotFoundError(`Packing order ${id} not found.`);

    const patch: {
      order_number?: string;
      manufacturing_date: string;
      expiry_date: string | null;
      notes: string | null;
      updated_at: string;
    } = {
      manufacturing_date: input.manufacturingDate,
      expiry_date: input.expiryDate ?? null,
      notes: input.notes ?? null,
      updated_at: new Date().toISOString(),
    };

    const orderNumber = input.orderNumber?.trim() ?? "";
    if (orderNumber && orderNumber !== order.order_number) {
      if (await this.manufacturing.packingOrderNumberExists(orderNumber, order.company_id)) {
        throw new ValidationError(`Order number '${orderNumber}' already exists.`);
      }
      patch.order_number = orderNumber;
    }

    await this.manufacturing.updatePackingOrder(id, patch);
  }

  async deletePackingOrder(id: number): Promise<void> {
    const order = await this.manufacturing.findPackingOrderById(id);
    if (!order) throw new NotFoundError(`Packing order ${id} not found.`);
    if (order.status !== "DRAFT") {
      throw new ValidationError(`Cannot delete an order with status '${order.status}'.`);
    }
    await this.manufacturing.deletePackingOrder(id);
  }

  private async resolvePackingOrderNumber(
    requested: string | null | undefined,
    companyId: number,
  ): Promise<string> {
    const orderNumber = requested?.trim() || "";
    if (!orderNumber) {
      return this.journal.nextVoucherNumber(companyId, "PACKING_ORDER");
    }
    if (await this.manufacturing.packingOrderNumberExists(orderNumber, companyId)) {
      throw new ValidationError(`Order number '${orderNumber}' already exists.`);
    }
    return orderNumber;
  }

  async startPacking(orderId: number): Promise<void> {
    const order = await this.manufacturing.findPackingOrderById(orderId);
    if (!order) throw new NotFoundError(`Packing order ${orderId} not found.`);
    if (order.status !== "DRAFT") {
      throw new ValidationError(`Cannot start an order with status '${order.status}'.`);
    }
    await this.manufacturing.updatePackingOrder(orderId, { status: "IN_PROGRESS" });
  }

  /** Consume unpacked bulk + packing materials and put finished goods into stock. */
  async packPackingOrder(
    orderId: number,
    input: PackPackingOrderInput = {},
  ): Promise<{ id: number; productionCost: number; journalEntryId: number; outputBatchNumber: string }> {
    const order = await this.manufacturing.findPackingOrderById(orderId);
    if (!order) throw new NotFoundError(`Packing order ${orderId} not found.`);
    if (order.status !== "IN_PROGRESS") {
      throw new ValidationError(`Cannot pack an order with status '${order.status}'.`);
    }
    const bom = await this.manufacturing.findBomById(order.bom_id);
    if (!bom) throw new ValidationError("BOM not found.");
    const bomComponents = await this.manufacturing.findBomComponents(bom.id);
    const ratio = dec(input.units ?? order.planned_quantity).dividedBy(dec(bom.output_quantity));
    const units = dec(input.units ?? order.planned_quantity);
    if (units.lessThanOrEqualTo(0)) {
      throw new ValidationError("Items generated must be greater than 0.");
    }

    let unpacked: { itemId: number; quantity: Decimal } | null = null;
    const bomMaterials: Array<{ itemId: number; quantity: Decimal }> = [];
    // The run uses its own recipe when it has one; 0 means "skip this run".
    for (const component of this.orderComponents(order.components_json, bomComponents)) {
      if (dec(component.quantityRequired).lessThanOrEqualTo(0)) continue;
      const item = await this.items.requireById(component.componentItemId);
      const required = dec(component.quantityRequired)
        .times(ratio)
        .times(dec(component.wastagePercent).dividedBy(100).plus(1));
      if (item.item_type === "FINISHED_GOOD") {
        unpacked = { itemId: item.id, quantity: required };
      } else if (item.item_type === "PACKING_MATERIAL") {
        bomMaterials.push({ itemId: item.id, quantity: required });
      }
    }

    const unpackedQuantity =
      input.unpackedQuantity != null ? dec(input.unpackedQuantity) : (unpacked?.quantity ?? new Decimal(0));
    if (!unpacked || unpackedQuantity.lessThanOrEqualTo(0)) {
      throw new ValidationError("This packing BOM has no unpacked material to consume.");
    }

    const requested: Array<{ itemId: number; quantity: Decimal }> = [];
    if (input.materials != null) {
      for (const raw of input.materials) {
        const item = await this.items.requireById(raw.itemId);
        if (item.item_type !== "PACKING_MATERIAL") {
          throw new ValidationError(`'${item.item_name}' is not a packing material.`);
        }
        const quantity = dec(raw.quantity);
        if (quantity.lessThanOrEqualTo(0)) {
          throw new ValidationError(`Quantity for '${item.item_name}' must be greater than 0.`);
        }
        requested.push({ itemId: item.id, quantity });
      }
    } else {
      requested.push(...bomMaterials);
    }

    const consumed: ConsumedMaterial[] = [];
    let totalCost = new Decimal(0);
    const toConsume = [
      { itemId: unpacked.itemId, quantity: unpackedQuantity },
      ...requested,
    ];
    const required: Array<{ item: ItemRow; quantity: Decimal }> = [];
    for (const entry of toConsume) {
      const item = await this.items.requireById(entry.itemId);
      // The same item can appear twice (bulk + a material): combine before checking.
      const existing = required.find((row) => row.item.id === item.id);
      if (existing) existing.quantity = existing.quantity.plus(entry.quantity);
      else required.push({ item, quantity: entry.quantity });
    }
    await this.assertStock(required, order.warehouse_id);

    for (const entry of toConsume) {
      const item = await this.items.requireById(entry.itemId);
      // Same FIFO split as production: bulk and packing materials are drawn
      // oldest batch first, each at the price of the layer it came from.
      const shares = await this.planConsumption(item, order.warehouse_id, entry.quantity);
      for (const share of shares) {
        totalCost = totalCost.plus(share.cost);
        consumed.push({
          itemId: entry.itemId,
          itemType: item.item_type,
          batchId: share.batchId,
          quantity: share.quantity,
          unitCost: share.unitCost,
          cost: share.cost,
        });
      }
    }

    const outputBatchNumber = await this.uniqueBatchNumber(
      bom.finished_item_id,
      order.warehouse_id,
      input.outputBatchNumber,
      order.order_number,
    );
    const journalLines = await this.consumptionJournal(
      consumed,
      SystemAccountCodes.INVENTORY_FINISHED_GOODS,
      `Packed finished goods - ${order.order_number}`,
      `Packing materials consumed - ${order.order_number}`,
    );

    return this.db.transaction(async () => {
      for (const material of consumed) {
        if (material.batchId === null) continue;
        await this.manufacturing.insertPackingConsumption({
          packing_order_id: orderId,
          component_item_id: material.itemId,
          batch_id: material.batchId,
          quantity_consumed: toQuantity(material.quantity),
          unit_cost: toStorage(material.unitCost),
        });
        await this.batches.adjustQuantity(material.batchId, -toQuantity(material.quantity));
        await insertRow(this.db, "stock_movements", {
          item_id: material.itemId,
          batch_id: material.batchId,
          warehouse_id: order.warehouse_id,
          movement_type: "PRODUCTION_CONSUME",
          quantity: -toQuantity(material.quantity),
          unit_cost: toStorage(material.unitCost),
          reference_table: "packing_orders",
          reference_id: orderId,
          movement_date: order.manufacturing_date,
          notes: `Packing order ${order.order_number}`,
        });
      }

      const unpackedCost = consumed
        .filter((material) => material.itemType === "FINISHED_GOOD")
        .reduce((sum, material) => sum.plus(material.cost), new Decimal(0));
      const packingCost = totalCost.minus(unpackedCost);
      const outputUnitCost = totalCost.dividedBy(units);

      const outputBatchId = await this.batches.insert({
        item_id: bom.finished_item_id,
        warehouse_id: order.warehouse_id,
        batch_number: outputBatchNumber,
        manufacturing_date: order.manufacturing_date,
        expiry_date: order.expiry_date,
        purchase_price: toStorage(outputUnitCost),
        raw_unit_cost: toStorage(unpackedCost.dividedBy(units)),
        packing_unit_cost: toStorage(packingCost.dividedBy(units)),
        quantity_in_stock: toQuantity(units),
        is_active: 1,
      });
      await insertRow(this.db, "stock_movements", {
        item_id: bom.finished_item_id,
        batch_id: outputBatchId,
        warehouse_id: order.warehouse_id,
        movement_type: "PRODUCTION_IN",
        quantity: toQuantity(units),
        unit_cost: toStorage(outputUnitCost),
        reference_table: "packing_orders",
        reference_id: orderId,
        movement_date: order.manufacturing_date,
        notes: `Packing order ${order.order_number}`,
      });

      const cumulative = dec(order.actual_quantity).plus(units);
      await this.manufacturing.updatePackingOrder(orderId, {
        actual_quantity: toQuantity(cumulative),
        output_batch_number: outputBatchNumber,
        production_cost: toStorage(dec(order.production_cost).plus(totalCost)),
        ...(cumulative.greaterThanOrEqualTo(dec(order.planned_quantity))
          ? { status: "COMPLETED", completed_at: new Date().toISOString() }
          : {}),
      });

      const journalEntryId = journalLines.length
        ? await this.accounting.postJournalEntry({
            voucherType: "MANUFACTURING",
            entryDate: new Date().toISOString().slice(0, 10),
            lines: journalLines,
            sourceTable: "packing_orders",
            sourceId: orderId,
            narration: `Packing order ${order.order_number} packed`,
            companyId: this.companyId,
          })
        : 0;

      return {
        id: orderId,
        productionCost: toStorage(totalCost),
        journalEntryId,
        outputBatchNumber,
      };
    });
  }

  /**
   * Reopen a completed packing order: return every consumed material of every
   * pack to stock, undo all output batches and reset the order to DRAFT.
   */
  async reopenPackingOrder(orderId: number, input: ReopenOrderInput = {}): Promise<void> {
    const order = await this.manufacturing.findPackingOrderById(orderId);
    if (!order) throw new NotFoundError(`Packing order ${orderId} not found.`);
    if (order.status !== "COMPLETED") {
      throw new ValidationError(
        `Cannot reopen an order with status '${order.status}'; only a completed order can be reopened.`,
      );
    }

    await this.db.transaction(async () => {
      await this.reverseJournalEntry("packing_orders", orderId, `Reversal - packing order ${order.order_number}`);
      await this.returnConsumptions("packing_consumption", "packing_order_id", orderId);
      await this.removeOutputBatches(
        "packing_orders",
        orderId,
        order.order_number,
        input.force === true,
      );
      await this.db.run("DELETE FROM packing_consumption WHERE packing_order_id = ?", [orderId]);
      await this.manufacturing.updatePackingOrder(orderId, {
        actual_quantity: 0,
        output_batch_number: null,
        production_cost: 0,
        status: "DRAFT",
        completed_at: null,
        updated_at: new Date().toISOString(),
      });
    });
  }

  /**
   * Production and packing orders dated in [from, to], each with the materials
   * it actually consumed. One report row per order, flat, so the workbook and
   * the screen can never disagree about a cost or a batch.
   */
  async manufacturingReport(
    from?: string | null,
    to?: string | null,
  ): Promise<ManufacturingReportOrder[]> {
    const [orders, packingOrders, boms, items, batches] = await Promise.all([
      this.manufacturing.listOrdersBetween(from ?? null, to ?? null, this.companyId),
      this.manufacturing.listPackingOrdersBetween(from ?? null, to ?? null, this.companyId),
      this.manufacturing.listBoms(this.companyId, false),
      this.items.list(this.companyId, { activeOnly: false }),
      this.db.all<{ id: number; batch_number: string }>(
        "SELECT id, batch_number FROM stock_batches",
      ),
    ]);

    const itemById = new Map(items.map((item) => [item.id, item]));
    const bomById = new Map(boms.map((bom) => [bom.id, bom]));
    const batchNumberById = new Map(batches.map((batch) => [batch.id, batch.batch_number]));

    const itemName = (id: number) => itemById.get(id)?.item_name ?? `#${id}`;
    const itemUnit = (id: number) => itemById.get(id)?.unit ?? "UNIT";
    const itemType = (id: number) => itemById.get(id)?.item_type ?? "";

    const consumptionLines = (
      rows: Record<string, unknown>[],
      packingOnly = false,
    ): ManufacturingReportLine[] =>
      rows.map((row) => {
        const itemId = Number(row.component_item_id);
        const batchId = Number(row.batch_id);
        const quantity = Number(row.quantity_consumed);
        const unitCost = Number(row.unit_cost);
        const type = itemType(itemId);
        return {
          itemName: itemName(itemId),
          unit: itemUnit(itemId),
          itemType: type,
          batchNumber: batchNumberById.get(batchId) ?? null,
          quantity,
          unitCost,
          amount: toStorage(round2(dec(quantity).times(unitCost))),
          // A packing order's unpacked bulk is shown but never costed here.
          costed: !packingOnly || type === "PACKING_MATERIAL",
        };
      });

    const reportOrders: ManufacturingReportOrder[] = [];

    for (const order of orders) {
      const bom = bomById.get(order.bom_id);
      reportOrders.push({
        type: "Production",
        orderNumber: order.order_number,
        date: order.manufacturing_date,
        expiryDate: order.expiry_date,
        bomName: bom?.bom_name ?? String(order.bom_id),
        outputItemName: bom ? itemName(bom.finished_item_id) : "",
        outputUnit: bom ? itemUnit(bom.finished_item_id) : "",
        status: order.status,
        plannedQuantity: Number(order.planned_quantity),
        actualQuantity: Number(order.actual_quantity),
        wastageQuantity: Number(order.wastage_quantity),
        outputBatchNumber: order.output_batch_number,
        rawMaterialCost: Number(order.raw_material_cost),
        packingMaterialCost: Number(order.packing_material_cost),
        totalCost: Number(order.production_cost),
        notes: order.notes,
        consumptions: consumptionLines(await this.manufacturing.findConsumptions(order.id)),
      });
    }

    for (const order of packingOrders) {
      const bom = bomById.get(order.bom_id);
      const consumptions = consumptionLines(
        await this.manufacturing.findPackingConsumptions(order.id),
        true,
      );
      // The packing order's stored cost includes the unpacked bulk it consumed;
      // this report is about packaging, so only packing materials are costed.
      const packingCost = consumptions
        .filter((line) => line.costed)
        .reduce((sum, line) => sum + line.amount, 0);
      reportOrders.push({
        type: "Packing",
        orderNumber: order.order_number,
        date: order.manufacturing_date,
        expiryDate: order.expiry_date,
        bomName: bom?.bom_name ?? String(order.bom_id),
        outputItemName: bom ? itemName(bom.finished_item_id) : "",
        outputUnit: bom ? itemUnit(bom.finished_item_id) : "",
        status: order.status,
        plannedQuantity: Number(order.planned_quantity),
        actualQuantity: Number(order.actual_quantity),
        wastageQuantity: 0,
        outputBatchNumber: order.output_batch_number,
        rawMaterialCost: 0,
        packingMaterialCost: packingCost,
        totalCost: packingCost,
        notes: order.notes,
        consumptions,
      });
    }

    return reportOrders.sort(
      (a, b) => a.date.localeCompare(b.date) || a.orderNumber.localeCompare(b.orderNumber),
    );
  }

  /** Post the opposite of every manufacturing journal entry sourced on an order. */
  private async reverseJournalEntry(
    sourceTable: string,
    sourceId: number,
    narration: string,
  ): Promise<void> {
    const entries = await this.db.all<{ id: number }>(
      "SELECT id FROM journal_entries WHERE source_table = ? AND source_id = ? ORDER BY id",
      [sourceTable, sourceId],
    );
    for (const entry of entries) {
      const original = await this.journal.findLinesForEntry(entry.id);
      await this.accounting.postJournalEntry({
        voucherType: "MANUFACTURING",
        entryDate: new Date().toISOString().slice(0, 10),
        lines: original.map((line) => ({
          accountId: Number(line.account_id),
          debit: line.credit ? dec(line.credit as number) : undefined,
          credit: line.debit ? dec(line.debit as number) : undefined,
          partyId: line.party_id ? Number(line.party_id) : null,
          description: line.description ? String(line.description) : null,
        })),
        sourceTable,
        sourceId,
        narration,
        companyId: this.companyId,
      });
    }
  }

  /**
   * Return every consumption row of an order to stock. The order's consume
   * movements are removed rather than reversed, so the batches it drew from
   * are free again (same as undoing a return or an invoice).
   */
  private async returnConsumptions(
    table: string,
    orderColumn: string,
    orderId: number,
  ): Promise<void> {
    const rows = await this.db.all<{ batch_id: number; component_item_id: number; quantity_consumed: number; unit_cost: number }>(
      `SELECT batch_id, component_item_id, quantity_consumed, unit_cost FROM ${table} WHERE ${orderColumn} = ?`,
      [orderId],
    );
    const stage = table === "production_consumption" ? "production" : "packing";
    for (const row of rows) {
      if (!row.batch_id) continue;
      await this.batches.adjustQuantity(
        Number(row.batch_id),
        toQuantity(dec(row.quantity_consumed)),
      );
    }
    await this.db.run(
      `DELETE FROM stock_movements
       WHERE reference_table = ? AND reference_id = ? AND movement_type = 'PRODUCTION_CONSUME'`,
      [`${stage}_orders`, orderId],
    );
  }

  /**
   * Undo an order's PRODUCTION_IN movements: each output batch must have no
   * live movements (i.e. nothing was sold, packed or adjusted from it), then
   * its movements are removed and the batch is zeroed and deactivated.
   */
  private async removeOutputBatches(
    sourceTable: string,
    orderId: number,
    orderNumber: string,
    force = false,
  ): Promise<void> {
    const outputs = await this.db.all<{ id: number; batch_id: number; quantity: number }>(
      `SELECT id, batch_id, quantity FROM stock_movements
       WHERE reference_table = ? AND reference_id = ? AND movement_type = 'PRODUCTION_IN'`,
      [sourceTable, orderId],
    );
    const batchIds = [...new Set(outputs.map((row) => Number(row.batch_id)))];
    for (const batchId of batchIds) {
      const batch = await this.batches.findById(batchId);
      if (!batch) continue;
      await this.dropUndoneConsumptions(batchId);
      const blocker = await this.db.get<{ reference_table: string | null; reference_id: number | null }>(
        `SELECT reference_table, reference_id FROM stock_movements
         WHERE batch_id = ? AND NOT (reference_table = ? AND reference_id = ? AND movement_type = 'PRODUCTION_IN')
         LIMIT 1`,
        [batchId, sourceTable, orderId],
      );
      if (blocker && !force) {
        throw new ValidationError(
          `Batch '${batch.batch_number}' (${orderNumber}) ${await this.describeBlocker(blocker)} — reopen that order first.`,
        );
      }
      if (blocker) {
        // Force: keep every downstream movement (the pack or sale still refers
        // to this batch) and undo only this order's output. If the batch was
        // already consumed, it is left negative — that is the correction, not
        // an error.
        for (const output of outputs.filter((row) => Number(row.batch_id) === batchId)) {
          await this.db.run("DELETE FROM stock_movements WHERE id = ?", [output.id]);
          await this.batches.adjustQuantity(batchId, -toQuantity(dec(output.quantity)));
        }
        continue;
      }
      await this.db.run("DELETE FROM stock_movements WHERE batch_id = ?", [batchId]);
      await this.batches.adjustQuantity(batchId, -toQuantity(dec(batch.quantity_in_stock)));
      await this.db.run("UPDATE stock_batches SET quantity_in_stock = 0, is_active = 0 WHERE id = ?", [batchId]);
    }
  }

  /**
   * Drop consume movements left on a batch by orders that are DRAFT (already
   * undone, stock returned) or deleted, so an old undone run never blocks.
   */
  private async dropUndoneConsumptions(batchId: number): Promise<void> {
    const rows = await this.db.all<{ id: number; reference_table: string; reference_id: number | null }>(
      `SELECT id, reference_table, reference_id FROM stock_movements
       WHERE batch_id = ? AND movement_type = 'PRODUCTION_CONSUME'
         AND reference_table IN ('production_orders', 'packing_orders')`,
      [batchId],
    );
    for (const row of rows) {
      if (!row.reference_id) continue;
      const order = await this.db.get<{ status: string }>(
        `SELECT status FROM ${row.reference_table} WHERE id = ?`,
        [row.reference_id],
      );
      if (order && order.status !== "DRAFT") continue;
      await this.db.run("DELETE FROM stock_movements WHERE id = ?", [row.id]);
    }
  }

  /** "was already packed into PCO-4 (COMPLETED)" for an order movement. */
  private async describeBlocker(blocker: {
    reference_table: string | null;
    reference_id: number | null;
  }): Promise<string> {
    if (
      blocker.reference_id &&
      (blocker.reference_table === "packing_orders" || blocker.reference_table === "production_orders")
    ) {
      const order = await this.db.get<{ order_number: string; status: string }>(
        `SELECT order_number, status FROM ${blocker.reference_table} WHERE id = ?`,
        [blocker.reference_id],
      );
      if (order) {
        return `was already ${blocker.reference_table === "packing_orders" ? "packed into" : "consumed by"} ${order.order_number} (${order.status})`;
      }
    }
    return "has other stock movements";
  }

  /**
   * Split a required quantity across the item's batches FIFO — soonest expiry,
   * then oldest receipt — returning one share per batch, each costed at that
   * batch's own price. Bought 100 at 5 and 50 at 7: consumption at 5 until that
   * layer is empty, then 7, exactly like a sale's COGS.
   *
   * `assertStock` has already proved the quantity is on hand, so a missing
   * batch here means the stock moved between the check and this call.
   */
  private async planConsumption(
    item: ItemRow,
    warehouseId: number,
    needed: Decimal,
  ): Promise<ConsumptionShare[]> {
    const batches = await this.batches.listAvailableFifo(item.id, warehouseId);
    if (batches.length === 0) {
      throw new ValidationError(
        `'${item.item_name}' has no stock in this warehouse — refresh and try again.`,
      );
    }

    const shares: ConsumptionShare[] = [];
    const invoiceCosts = new Map<number, Decimal>();
    let remaining = needed;
    for (let i = 0; i < batches.length; i++) {
      if (remaining.lessThanOrEqualTo(0)) break;
      const batch = batches[i]!;
      const isLast = i === batches.length - 1;
      const take = isLast ? remaining : Decimal.min(dec(batch.quantity_in_stock), remaining);
      const unitCost = await this.batchUnitCost(item, batch, invoiceCosts);
      shares.push({
        batchId: batch.id,
        quantity: take,
        unitCost,
        cost: round2(take.times(unitCost)),
      });
      remaining = remaining.minus(take);
    }
    return shares;
  }

  /**
   * Best available unit cost for a batch: what the batch was received at, then
   * the item's own price, then what it last cost on a confirmed purchase
   * invoice — an opening batch added at 0 still costs what it was bought for.
   */
  private async batchUnitCost(
    item: ItemRow,
    batch: StockBatchRow,
    invoiceCosts: Map<number, Decimal>,
  ): Promise<Decimal> {
    const composed = dec(batch.raw_unit_cost).plus(dec(batch.packing_unit_cost));
    if (composed.greaterThan(0)) return composed;
    if (dec(batch.purchase_price).greaterThan(0)) return dec(batch.purchase_price);
    if (dec(item.purchase_price).greaterThan(0)) return dec(item.purchase_price);
    let bought = invoiceCosts.get(item.id);
    if (bought === undefined) {
      const cost = await this.items.lastPurchaseCost(item.id, this.companyId);
      bought = cost === null ? new Decimal(0) : dec(cost);
      invoiceCosts.set(item.id, bought);
    }
    return bought;
  }

  /** Dr the output inventory account, Cr each consumed item's inventory account. */
  private async consumptionJournal(
    consumed: readonly ConsumedMaterial[],
    debitAccountCode: string,
    debitDescription: string,
    creditDescription: string,
  ): Promise<JournalLineInput[]> {
    const total = consumed.reduce((sum, material) => sum.plus(material.cost), new Decimal(0));
    if (total.lessThanOrEqualTo(0)) return [];
    const resolver = new SystemAccountResolver(this.db, this.companyId);
    const credits = new Map<string, Decimal>();
    for (const material of consumed) {
      if (material.cost.lessThanOrEqualTo(0)) continue;
      const code =
        INVENTORY_ACCOUNT_BY_TYPE[material.itemType] ??
        SystemAccountCodes.INVENTORY_RAW_MATERIALS;
      credits.set(code, (credits.get(code) ?? new Decimal(0)).plus(material.cost));
    }
    const lines: JournalLineInput[] = [
      {
        accountId: await resolver.idFor(debitAccountCode),
        debit: total,
        description: debitDescription,
      },
    ];
    for (const [code, amount] of credits) {
      lines.push({
        accountId: await resolver.idFor(code),
        credit: amount,
        description: creditDescription,
      });
    }
    return lines;
  }

  /** A free stock-batch number: the requested one, or the order number, with a suffix on clash. */
  private async uniqueBatchNumber(
    itemId: number,
    warehouseId: number,
    requested: string | null | undefined,
    fallback: string,
  ): Promise<string> {
    const base = requested?.trim() || fallback;
    let name = base;
    let suffix = 1;
    while (await this.batches.findByNumber(itemId, warehouseId, name)) {
      name = `${base}-${suffix}`;
      suffix += 1;
    }
    return name;
  }
}
