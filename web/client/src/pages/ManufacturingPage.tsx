import { Fragment, useEffect, useRef, useState, type FormEvent } from "react";
import { api, ApiError } from "../api";
import FilterBox, { matchesQuery } from "../components/FilterBox";
import NumberInput from "../components/NumberInput";
import SearchableSelect from "../components/SearchableSelect";
import { moveRowFocus } from "../lib/gridKeys";
import { saveBlob } from "../lib/download";
import { mergeBomComponents, rescaleRunTotals, toPerUnit, toRunTotal } from "../lib/manufacturing";
import { usePageVisible } from "../lib/pageVisibility";
import type {
  Bom,
  BomComponent,
  ConsumptionLine,
  Item,
  OrderComponent,
  PackingOrder,
  ProductionOrder,
} from "../types";
import {
  amountToStockUnit,
  defaultPackUnit,
  formatMeasure,
  hasKnownUnit,
  packsToBulk,
  PACK_UNITS,
  PACK_UNIT_LABELS,
  stockUnitToAmount,
  type PackUnit,
  type PacksBulkResult,
} from "../lib/units";

function money(value: number): string {
  return value.toLocaleString("en-PK", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function quantity(value: number): string {
  return value.toLocaleString("en-PK", { maximumFractionDigits: 6 });
}

const UNPACKED_PREFIX = "(Unpacked) ";

type Tab = "formulations" | "production" | "packing";
type BomKind = "FORMULATION" | "PACKING";

interface ComponentDraft {
  key: number;
  itemId: number;
  /** In the BOM editor this is per output unit; in a run table it is the total
   *  for the run (the figure the user types). */
  quantityRequired: number;
  /** Carried over from a saved BOM so editing an order does not drop it. */
  wastagePercent?: number;
  /** Scale the quantity was typed in (g/ml, kg/lit, unit), for the rows that
   * convert it — the production run's raw materials. */
  quantityUnit?: PackUnit;
  /** Run table only: write this line's figure back into the BOM. Default on. */
  updateBom?: boolean;
}

let componentKey = 1;
function newComponent(): ComponentDraft {
  return { key: componentKey++, itemId: 0, quantityRequired: 1 };
}

/** BOM rows as run-table drafts: the total this run will use. */
function bomRunDrafts(
  components: readonly BomComponent[],
  planned: number,
  outputQuantity: number,
): ComponentDraft[] {
  return components.length > 0
    ? components.map((component) => ({
        key: componentKey++,
        itemId: component.component_item_id,
        quantityRequired: toRunTotal(component.quantity_required, planned, outputQuantity),
        wastagePercent: component.wastage_percent,
      }))
    : [newComponent()];
}

/** An order's own recipe as run-table drafts: the total this run will use. */
function orderRunDrafts(
  components: readonly OrderComponent[],
  planned: number,
  outputQuantity: number,
): ComponentDraft[] {
  return components.length > 0
    ? components.map((component) => ({
        key: componentKey++,
        itemId: component.componentItemId,
        quantityRequired: toRunTotal(component.quantityRequired, planned, outputQuantity),
        wastagePercent: component.wastagePercent,
      }))
    : [newComponent()];
}

export default function ManufacturingPage() {
  const [tab, setTab] = useState<Tab>("formulations");
  const [boms, setBoms] = useState<Bom[]>([]);
  const [bomQuery, setBomQuery] = useState("");
  const [orders, setOrders] = useState<ProductionOrder[]>([]);
  const [packingOrders, setPackingOrders] = useState<PackingOrder[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Production & packing Excel export (blank dates = every order).
  const [exportFrom, setExportFrom] = useState("");
  const [exportTo, setExportTo] = useState("");
  const [exportBusy, setExportBusy] = useState(false);

  const [bomComponents, setBomComponents] = useState<Record<number, BomComponent[]>>({});
  const [expandedBomId, setExpandedBomId] = useState<number | null>(null);

  // Formulations form
  const [bomKind, setBomKind] = useState<BomKind>("FORMULATION");
  const [bomName, setBomName] = useState("");
  const [bomOutputItemId, setBomOutputItemId] = useState(0);
  const [outputQuantity, setOutputQuantity] = useState(1);
  const [componentLines, setComponentLines] = useState<ComponentDraft[]>([newComponent()]);
  const [editingBomId, setEditingBomId] = useState<number | null>(null);
  const addedComponent = useRef(false);

  // Production form
  const [productionBomId, setProductionBomId] = useState(0);
  const [productionQuantity, setProductionQuantity] = useState(1);
  const [productionDate, setProductionDate] = useState(today());
  const [productionBomName, setProductionBomName] = useState("");
  const [productionLines, setProductionLines] = useState<ComponentDraft[]>([newComponent()]);
  const [editingOrderId, setEditingOrderId] = useState<number | null>(null);
  const [showProductionForm, setShowProductionForm] = useState(true);
  const [orderQuery, setOrderQuery] = useState("");
  const addedProduction = useRef(false);

  // Packing form
  const [packingBomId, setPackingBomId] = useState(0);
  const [packingQuantity, setPackingQuantity] = useState(1);
  const [packingDate, setPackingDate] = useState(today());
  const [packingBomName, setPackingBomName] = useState("");
  const [packingOutputItemId, setPackingOutputItemId] = useState(0);
  const [packingUnpackedItemId, setPackingUnpackedItemId] = useState(0);
  const [packSize, setPackSize] = useState(1);
  const [packUnit, setPackUnit] = useState<string>("UNIT");
  const [packingLines, setPackingLines] = useState<ComponentDraft[]>([newComponent()]);
  const [editingPackingOrderId, setEditingPackingOrderId] = useState<number | null>(null);
  const [showPackingForm, setShowPackingForm] = useState(true);
  const [packingOrderQuery, setPackingOrderQuery] = useState("");
  const addedPacking = useRef(false);

  // Header-only edit (number, dates, notes) — works on completed orders too,
  // because it never reopens the order or touches stock/journal.
  const [headerEdit, setHeaderEdit] = useState<{
    kind: "production" | "packing";
    id: number;
    orderNumber: string;
    manufacturingDate: string;
    expiryDate: string;
    notes: string;
  } | null>(null);

  // Pack dialog
  const [packOrderId, setPackOrderId] = useState<number | null>(null);
  const [packUnits, setPackUnits] = useState(1);
  const [packUnpackedQty, setPackUnpackedQty] = useState(0);
  const [packUnpackedItemId, setPackUnpackedItemId] = useState(0);
  const [packLines, setPackLines] = useState<ComponentDraft[]>([]);

  // Read-only order detail ("View"), never edits or reopens the order.
  const [orderView, setOrderView] = useState<{
    kind: "production" | "packing";
    order: ProductionOrder | PackingOrder;
    consumptions: ConsumptionLine[];
    components: OrderComponent[];
  } | null>(null);
  const [viewBusy, setViewBusy] = useState(false);

  async function refresh() {
    try {
      setBoms(await api.boms(false));
      setOrders(await api.productionOrders());
      setPackingOrders(await api.packingOrders());
      // Creating a formulation BOM creates its "(Unpacked)" item, so the item
      // list has to come along on every refresh.
      setItems(await api.items({ activeOnly: false }));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to load manufacturing data.");
    }
  }

  async function exportProductionPacking() {
    setExportBusy(true);
    setError(null);
    try {
      const blob = await api.productionPackingXlsx(exportFrom || undefined, exportTo || undefined);
      const slug = exportFrom || exportTo
        ? `${exportFrom || "start"}_to_${exportTo || "today"}`
        : "all-dates";
      saveBlob(blob, `production-packing_${slug}.xlsx`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to export the report.");
    } finally {
      setExportBusy(false);
    }
  }

  async function exportBoms() {
    setExportBusy(true);
    setError(null);
    try {
      saveBlob(await api.bomsXlsx(), `boms_${new Date().toISOString().slice(0, 10)}.xlsx`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to export the BOMs.");
    } finally {
      setExportBusy(false);
    }
  }

  const pageVisible = usePageVisible();
  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageVisible]);

  const itemName = (id: number) => items.find((i) => i.id === id)?.item_name ?? String(id);
  const itemUnit = (id: number) => items.find((i) => i.id === id)?.unit ?? "UNIT";
  const activeItems = items.filter((i) => i.is_active === 1);
  const rawMaterials = activeItems.filter((i) => i.item_type === "RAW_MATERIAL");
  const packingMaterials = activeItems.filter((i) => i.item_type === "PACKING_MATERIAL");
  const finishedGoods = activeItems.filter((i) => i.item_type === "FINISHED_GOOD");

  const formulationBoms = boms.filter((bom) => bom.phase !== "PACKING");
  const packingBoms = boms.filter((bom) => bom.phase === "PACKING");
  const visibleBoms = boms.filter((bom) =>
    matchesQuery(bomQuery, [bom.bom_name, itemName(bom.finished_item_id)]),
  );

  const visibleOrders = orders.filter((order) => {
    const bom = boms.find((b) => b.id === order.bom_id);
    return matchesQuery(orderQuery, [
      order.order_number,
      order.status,
      order.manufacturing_date,
      bom ? itemName(bom.finished_item_id) : "",
    ]);
  });

  const visiblePackingOrders = packingOrders.filter((order) => {
    const bom = boms.find((b) => b.id === order.bom_id);
    return matchesQuery(packingOrderQuery, [
      order.order_number,
      order.status,
      order.manufacturing_date,
      bom ? itemName(bom.finished_item_id) : "",
    ]);
  });

  const viewedBom = orderView ? boms.find((b) => b.id === orderView.order.bom_id) : undefined;

  const optionsFor = (list: Item[]) => [
    { value: "0", label: "Select..." },
    ...list.map((i) => ({ value: String(i.id), label: i.item_name })),
  ];

  async function loadComponents(id: number): Promise<BomComponent[]> {
    if (bomComponents[id]) return bomComponents[id]!;
    const detail = await api.bom(id);
    setBomComponents((prev) => ({ ...prev, [id]: detail.components }));
    return detail.components;
  }

  function forgetComponents(id: number) {
    setBomComponents((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }

  function bomComponentList(id: number) {
    const components = bomComponents[id];
    if (!components) return "Loading components…";
    if (components.length === 0) return "No components.";
    return (
      <ul style={{ margin: 0, paddingLeft: 20 }}>
        {components.map((component) => (
          <li key={component.id}>
            {itemName(component.component_item_id)} —{" "}
            {formatMeasure(component.quantity_required, itemUnit(component.component_item_id))}
            {component.wastage_percent > 0 ? ` (+${component.wastage_percent}% wastage)` : ""}
          </li>
        ))}
      </ul>
    );
  }

  async function toggleBomComponents(id: number) {
    if (expandedBomId === id) {
      setExpandedBomId(null);
      return;
    }
    setExpandedBomId(id);
    try {
      await loadComponents(id);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to load BOM components.");
    }
  }

  // --- Formulations ------------------------------------------------------
  function resetBomForm() {
    setEditingBomId(null);
    setBomKind("FORMULATION");
    setBomName("");
    setBomOutputItemId(0);
    setOutputQuantity(1);
    setComponentLines([newComponent()]);
  }

  function validLines(lines: ComponentDraft[]) {
    return lines.filter((line) => line.itemId > 0 && line.quantityRequired > 0);
  }

  async function saveBom(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    const payload = validLines(componentLines);
    if (payload.length === 0) {
      setError("Add at least one component.");
      return;
    }
    if (bomKind === "PACKING" && !bomOutputItemId) {
      setError("Select the finished output item.");
      return;
    }
    try {
      const body = {
        bomName: bomName.trim() || null,
        outputQuantity,
        finishedItemId: bomKind === "PACKING" ? bomOutputItemId : undefined,
        components: payload.map((line) => ({
          componentItemId: line.itemId,
          quantityRequired: line.quantityRequired,
        })),
      };
      const bom =
        editingBomId === null
          ? await api.createBom(body)
          : await api.updateBom(editingBomId, body);
      if (editingBomId !== null) {
        forgetComponents(editingBomId);
        // Refetch immediately so the order form shows the fresh recipe.
        void loadComponents(editingBomId).catch(() => undefined);
      }
      setNotice(`${editingBomId === null ? "Created" : "Updated"} BOM ${bom.bomName}`);
      resetBomForm();
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to save BOM.");
    }
  }

  async function startEditBom(bom: Bom, copy = false) {
    setError(null);
    setNotice(null);
    try {
      const detail = await api.bom(bom.id);
      setBomKind(bom.phase === "PACKING" ? "PACKING" : "FORMULATION");
      setBomName(copy ? `${detail.bom.bom_name} (copy)` : detail.bom.bom_name);
      setBomOutputItemId(detail.bom.finished_item_id);
      setOutputQuantity(detail.bom.output_quantity);
      setComponentLines(
        detail.components.length > 0
          ? detail.components.map((c) => ({
              key: componentKey++,
              itemId: c.component_item_id,
              quantityRequired: c.quantity_required,
            }))
          : [newComponent()],
      );
      setEditingBomId(copy ? null : bom.id);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to load BOM.");
    }
  }

  async function removeBom(bom: Bom) {
    if (!window.confirm(`Delete BOM ${bom.bom_name}?`)) return;
    setError(null);
    setNotice(null);
    try {
      await api.deleteBom(bom.id);
      forgetComponents(bom.id);
      if (editingBomId === bom.id) resetBomForm();
      setNotice(`Deleted BOM ${bom.bom_name}`);
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to delete BOM.");
    }
  }

  // --- Production --------------------------------------------------------
  function resetProductionForm() {
    setEditingOrderId(null);
    setProductionBomId(0);
    setProductionQuantity(1);
    setProductionDate(today());
    setProductionBomName("");
    setProductionLines([newComponent()]);
  }

  function updateProductionLine(key: number, patch: Partial<ComponentDraft>) {
    setProductionLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  }

  /** Picking a raw material follows its stock unit (g/ml, kg/lit or unit). */
  function selectProductionItem(key: number, next: string) {
    const id = Number(next);
    updateProductionLine(key, { itemId: id, quantityUnit: defaultPackUnit(itemUnit(id)) });
  }

  /**
   * A production line's typed amount in the item's stock unit. A legacy item
   * with a free-typed unit is taken at face value; otherwise the g/ml or
   * kg/lit pair converts 500 g/ml to 0.5 on a KG item, exactly like packing.
   */
  function productionStock(line: ComponentDraft): PacksBulkResult {
    const unit = itemUnit(line.itemId);
    if (!hasKnownUnit(unit)) return { bulk: line.quantityRequired };
    return amountToStockUnit(
      line.quantityRequired,
      unit,
      line.quantityUnit ?? defaultPackUnit(unit),
    );
  }

  /** The selected BOM's output quantity (1 for a manual run). */
  function bomOutputQuantity(id: number): number {
    return boms.find((bom) => bom.id === id)?.output_quantity || 1;
  }

  /**
   * The on-screen run rows as the per-unit components the server stores. The
   * typed figure is a run total, and may be in g/ml or kg/lit.
   */
  function productionComponents(
    keepZeros: boolean,
  ): Array<{ componentItemId: number; quantityRequired: number; wastagePercent?: number }> | null {
    const outputQuantity = productionBomId > 0 ? bomOutputQuantity(productionBomId) : 1;
    const components: Array<{
      componentItemId: number;
      quantityRequired: number;
      wastagePercent?: number;
    }> = [];
    for (const line of productionLines.filter((item) => item.itemId > 0)) {
      const stock = productionStock(line);
      if (stock.error) {
        setError(`${itemName(line.itemId)}: ${stock.error}`);
        return null;
      }
      if (!keepZeros && !(stock.bulk > 0)) continue;
      components.push({
        componentItemId: line.itemId,
        quantityRequired: toPerUnit(stock.bulk, productionQuantity, outputQuantity),
        wastagePercent: line.wastagePercent ?? 0,
      });
    }
    if (!components.some((component) => component.quantityRequired > 0)) {
      setError("Add the raw materials this run consumes.");
      return null;
    }
    return components;
  }

  async function saveProductionOrder(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    const shared = {
      plannedQuantity: productionQuantity,
      manufacturingDate: productionDate,
    };
    try {
      if (productionBomId > 0) {
        const components = productionComponents(true);
        if (!components) return;
        if (editingOrderId !== null) {
          await api.updateProductionOrder(editingOrderId, {
            bomId: productionBomId,
            ...shared,
            components,
          });
          setNotice("Updated production order");
        } else {
          const order = await api.createProductionOrder({
            bomId: productionBomId,
            ...shared,
            components,
          });
          setNotice(`Created production order ${order.orderNumber}`);
        }
      } else {
        if (!productionBomName.trim()) {
          setError("Name the BOM this run saves.");
          return;
        }
        // A manual run saves its recipe as the BOM, so zero rows are dropped.
        const components = productionComponents(false);
        if (!components) return;
        if (editingOrderId !== null) {
          await api.updateProductionOrder(editingOrderId, {
            ...shared,
            bomName: productionBomName,
            components,
          });
          setNotice("Updated production order and saved its BOM");
        } else {
          const order = await api.createProductionOrder({
            bomName: productionBomName,
            ...shared,
            components,
          });
          setNotice(`Created production order ${order.orderNumber} and saved its BOM`);
        }
      }
      resetProductionForm();
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to save order.");
    }
  }

  function changeProductionQuantity(next: number) {
    const previous = productionQuantity;
    setProductionQuantity(next);
    if (previous > 0 && next > 0) {
      setProductionLines((lines) => rescaleRunTotals(lines, previous, next));
    }
  }

  async function selectProductionBom(next: string) {
    const id = Number(next);
    setProductionBomId(id);
    if (id) {
      try {
        const components = await loadComponents(id);
        setProductionLines(
          bomRunDrafts(components, productionQuantity, bomOutputQuantity(id)),
        );
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "Failed to load BOM components.");
      }
    }
  }

  function startEditOrder(order: ProductionOrder) {
    setError(null);
    setNotice(null);
    setShowProductionForm(true);
    setEditingOrderId(order.id);
    setProductionBomId(order.bom_id);
    setProductionQuantity(order.planned_quantity);
    setProductionDate(order.manufacturing_date);
    void Promise.all([api.productionOrder(order.id), loadComponents(order.bom_id)])
      .then(([detail]) =>
        setProductionLines(
          orderRunDrafts(
            detail.components,
            order.planned_quantity,
            bomOutputQuantity(order.bom_id),
          ),
        ),
      )
      .catch(() => undefined);
  }

  /**
   * Push the ticked run rows into the BOM being used. Unticked lines keep the
   * BOM's figure, so the run can differ without rewriting the recipe.
   */
  async function updateBomFromRun(kind: "production" | "packing") {
    setError(null);
    setNotice(null);
    const bomId = kind === "production" ? productionBomId : packingBomId;
    const bom = boms.find((row) => row.id === bomId);
    if (!bom) return;
    const planned = kind === "production" ? productionQuantity : packingQuantity;
    const outputQuantity = bom.output_quantity || 1;
    const drafts = kind === "production" ? productionLines : packingLines;
    const lines = drafts
      .filter((line) => line.itemId > 0 && (line.updateBom ?? true))
      .map((line) => ({
        itemId: line.itemId,
        quantityPerUnit: toPerUnit(
          kind === "production" ? productionStock(line).bulk : line.quantityRequired,
          planned,
          outputQuantity,
        ),
        wastagePercent: line.wastagePercent ?? 0,
        updateBom: true,
      }));
    if (lines.length === 0) {
      setNotice("Tick at least one changed line to update the BOM.");
      return;
    }
    try {
      const defaults = await loadComponents(bomId);
      await api.updateBom(bomId, {
        bomName: bom.bom_name,
        outputQuantity: bom.output_quantity,
        finishedItemId: bom.finished_item_id,
        components: mergeBomComponents(defaults, lines),
      });
      forgetComponents(bomId);
      await loadComponents(bomId).catch(() => undefined);
      setNotice(`Updated BOM ${bom.bom_name} from this run`);
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to update the BOM.");
    }
  }

  async function removeOrder(order: ProductionOrder) {
    if (!window.confirm(`Delete production order ${order.order_number}?`)) return;
    setError(null);
    setNotice(null);
    try {
      await api.deleteProductionOrder(order.id);
      if (editingOrderId === order.id) resetProductionForm();
      setNotice(`Deleted order ${order.order_number}`);
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to delete order.");
    }
  }

  /** Undo a completed order's stock/journal effects, then drop to DRAFT for editing. */
  async function reopenOrder(order: ProductionOrder) {
    if (
      !window.confirm(
        `Reopen order ${order.order_number}? Consumed materials return to stock, the output batch is removed, and the order goes back to draft so you can edit and produce again.`,
      )
    ) {
      return;
    }
    setError(null);
    setNotice(null);
    try {
      await api.reopenProduction(order.id);
      setNotice(`Reopened order ${order.order_number} — materials returned to stock.`);
      await refresh();
      startEditOrder(order);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : "Failed to reopen order.";
      if (!isDownstreamBlocker(message)) {
        setError(message);
        return;
      }
      if (
        !window.confirm(
          `${message}\n\nForce reopen anyway? The later order/sale keeps its stock movements; this output batch goes negative so you can edit and produce again.`,
        )
      ) {
        setError(message);
        return;
      }
      try {
        await api.reopenProduction(order.id, { force: true });
        setNotice(
          `Force-reopened order ${order.order_number} — stock may be negative until it is produced again.`,
        );
        await refresh();
        startEditOrder(order);
      } catch (forced) {
        setError(forced instanceof ApiError ? forced.message : "Failed to force reopen order.");
      }
    }
  }

  async function startProduction(id: number) {
    try {
      await api.startProduction(id);
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to start order.");
    }
  }

  async function produce(order: ProductionOrder) {
    const raw = window.prompt("Unpacked quantity produced:", String(order.planned_quantity));
    if (raw === null) return;
    const actual = Number(raw);
    if (!(actual > 0)) {
      setError("Unpacked quantity must be greater than 0.");
      return;
    }
    const batch = window.prompt("Unpacked batch number (optional):", "") ?? "";
    try {
      const result = await api.produceProduction(order.id, {
        actualQuantity: actual,
        outputBatchNumber: batch || undefined,
      });
      setNotice(
        `Produced ${quantity(actual)} unpacked (${result.outputBatchNumber}) — raw cost ${money(result.productionCost)}`,
      );
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to produce order.");
    }
  }

  /** Read-only detail: order header, its BOM recipe and what it actually consumed. */
  async function openOrderView(kind: "production" | "packing", id: number): Promise<void> {
    setError(null);
    setViewBusy(true);
    try {
      const detail =
        kind === "production" ? await api.productionOrder(id) : await api.packingOrder(id);
      setOrderView({
        kind,
        order: detail.order,
        consumptions: detail.consumptions,
        components: detail.components,
      });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to load order details.");
    } finally {
      setViewBusy(false);
    }
  }

  // --- Packing -----------------------------------------------------------
  function resetPackingForm() {
    setEditingPackingOrderId(null);
    setPackingBomId(0);
    setPackingQuantity(1);
    setPackingDate(today());
    setPackingBomName("");
    setPackingOutputItemId(0);
    setPackingUnpackedItemId(0);
    setPackSize(1);
    setPackUnit("UNIT");
    setPackingLines([newComponent()]);
  }

  function updatePackingLine(key: number, patch: Partial<ComponentDraft>) {
    setPackingLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  }

  /** The on-screen packing rows as the per-unit components the server stores. */
  function packingComponents(
    keepZeros: boolean,
  ): Array<{ componentItemId: number; quantityRequired: number; wastagePercent?: number }> | null {
    const outputQuantity = packingBomId > 0 ? bomOutputQuantity(packingBomId) : 1;
    const components: Array<{
      componentItemId: number;
      quantityRequired: number;
      wastagePercent?: number;
    }> = [];
    for (const line of packingLines.filter((item) => item.itemId > 0)) {
      if (!keepZeros && !(line.quantityRequired > 0)) continue;
      components.push({
        componentItemId: line.itemId,
        quantityRequired: toPerUnit(line.quantityRequired, packingQuantity, outputQuantity),
        wastagePercent: line.wastagePercent ?? 0,
      });
    }
    if (!components.some((component) => component.quantityRequired > 0)) {
      setError("Add the packing materials this run consumes.");
      return null;
    }
    return components;
  }

  function changePackingQuantity(next: number) {
    const previous = packingQuantity;
    setPackingQuantity(next);
    if (previous > 0 && next > 0) {
      setPackingLines((lines) => rescaleRunTotals(lines, previous, next));
    }
  }

  function selectUnpackedItem(next: string) {
    const id = Number(next);
    setPackingUnpackedItemId(id);
    setPackUnit(defaultPackUnit(itemUnit(id)));
  }

  const unpackedBulk = packsToBulk(
    packingQuantity,
    itemUnit(packingUnpackedItemId),
    packSize,
    packUnit,
  );

  async function savePackingOrder(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    const shared = {
      plannedQuantity: packingQuantity,
      manufacturingDate: packingDate,
    };
    try {
      if (packingBomId > 0) {
        const components = packingComponents(true);
        if (!components) return;
        if (editingPackingOrderId !== null) {
          await api.updatePackingOrder(editingPackingOrderId, {
            bomId: packingBomId,
            ...shared,
            components,
          });
          setNotice("Updated packing order");
        } else {
          const order = await api.createPackingOrder({
            bomId: packingBomId,
            ...shared,
            components,
          });
          setNotice(`Created packing order ${order.orderNumber}`);
        }
      } else {
        if (!packingOutputItemId || !packingUnpackedItemId) {
          setError("Select the output item and the unpacked material.");
          return;
        }
        if (unpackedBulk.error || unpackedBulk.bulk <= 0) {
          setError(unpackedBulk.error ?? "Set the size per item and the items generated.");
          return;
        }
        const materials = validLines(packingLines);
        if (editingPackingOrderId !== null) {
          await api.updatePackingOrder(editingPackingOrderId, {
            ...shared,
            packingBomName: packingBomName.trim() || null,
            outputItemId: packingOutputItemId,
            unpackedItemId: packingUnpackedItemId,
            unpackedQuantity: unpackedBulk.bulk,
            materials: materials.map((line) => ({
              componentItemId: line.itemId,
              quantityRequired: line.quantityRequired,
              wastagePercent: line.wastagePercent ?? 0,
            })),
          });
          setNotice("Updated packing order and saved its per-unit BOM");
        } else {
          const order = await api.createPackingOrder({
            packingBomName: packingBomName.trim() || null,
            ...shared,
            outputItemId: packingOutputItemId,
            unpackedItemId: packingUnpackedItemId,
            unpackedQuantity: unpackedBulk.bulk,
            materials: materials.map((line) => ({
              componentItemId: line.itemId,
              quantityRequired: line.quantityRequired,
              wastagePercent: line.wastagePercent ?? 0,
            })),
          });
          setNotice(`Created packing order ${order.orderNumber} and saved its per-unit BOM`);
        }
      }
      resetPackingForm();
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to save packing order.");
    }
  }

  async function selectPackingBom(next: string) {
    const id = Number(next);
    setPackingBomId(id);
    if (id) {
      try {
        const components = await loadComponents(id);
        setPackingLines(bomRunDrafts(components, packingQuantity, bomOutputQuantity(id)));
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "Failed to load BOM components.");
      }
    }
  }

  function startEditPackingOrder(order: PackingOrder) {
    setShowPackingForm(true);
    setError(null);
    setNotice(null);
    setEditingPackingOrderId(order.id);
    setPackingBomId(order.bom_id);
    setPackingQuantity(order.planned_quantity);
    setPackingDate(order.manufacturing_date);
    void api
      .packingOrder(order.id)
      .then((detail) =>
        setPackingLines(
          orderRunDrafts(
            detail.components,
            order.planned_quantity,
            bomOutputQuantity(order.bom_id),
          ),
        ),
      )
      .catch(() => undefined);
  }

  async function removePackingOrder(order: PackingOrder) {
    if (!window.confirm(`Delete packing order ${order.order_number}?`)) return;
    setError(null);
    setNotice(null);
    try {
      await api.deletePackingOrder(order.id);
      if (editingPackingOrderId === order.id) resetPackingForm();
      setNotice(`Deleted packing order ${order.order_number}`);
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to delete packing order.");
    }
  }

  async function startPackingOrder(id: number) {
    try {
      await api.startPacking(id);
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to start packing order.");
    }
  }

  function startEditHeader(kind: "production" | "packing", order: ProductionOrder | PackingOrder) {
    setError(null);
    setNotice(null);
    setHeaderEdit({
      kind,
      id: order.id,
      orderNumber: order.order_number,
      manufacturingDate: order.manufacturing_date,
      expiryDate: order.expiry_date ?? "",
      notes: order.notes ?? "",
    });
  }

  async function saveHeader(event: FormEvent) {
    event.preventDefault();
    if (!headerEdit) return;
    setError(null);
    setNotice(null);
    const body = {
      orderNumber: headerEdit.orderNumber.trim() || null,
      manufacturingDate: headerEdit.manufacturingDate,
      expiryDate: headerEdit.expiryDate || null,
      notes: headerEdit.notes.trim() || null,
    };
    try {
      if (headerEdit.kind === "production") {
        await api.updateProductionOrderHeader(headerEdit.id, body);
      } else {
        await api.updatePackingOrderHeader(headerEdit.id, body);
      }
      setNotice(
        `Updated ${headerEdit.kind} order ${headerEdit.orderNumber.trim() || headerEdit.id}`,
      );
      setHeaderEdit(null);
      await refresh();
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : `Failed to update the ${headerEdit.kind} order.`,
      );
    }
  }

  /** Undo a completed packing order (all packs) so it can be edited and packed again. */
  async function reopenPackingOrder(order: PackingOrder) {
    if (
      !window.confirm(
        `Reopen packing order ${order.order_number}? Consumed materials return to stock, output batches are removed, and the order goes back to draft so you can edit and pack again.`,
      )
    ) {
      return;
    }
    setError(null);
    setNotice(null);
    try {
      await api.reopenPacking(order.id);
      setNotice(`Reopened packing order ${order.order_number} — materials returned to stock.`);
      await refresh();
      startEditPackingOrder(order);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : "Failed to reopen packing order.";
      if (!isDownstreamBlocker(message)) {
        setError(message);
        return;
      }
      if (
        !window.confirm(
          `${message}\n\nForce reopen anyway? The later order/sale keeps its stock movements; this output batch goes negative so you can edit and pack again.`,
        )
      ) {
        setError(message);
        return;
      }
      try {
        await api.reopenPacking(order.id, { force: true });
        setNotice(
          `Force-reopened packing order ${order.order_number} — stock may be negative until it is packed again.`,
        );
        await refresh();
        startEditPackingOrder(order);
      } catch (forced) {
        setError(
          forced instanceof ApiError ? forced.message : "Failed to force reopen packing order.",
        );
      }
    }
  }

  /** The order's own per-output recipe scaled to `units`. */
  function scaledLines(
    components: OrderComponent[],
    units: number,
    output: number,
  ): ComponentDraft[] {
    const ratio = units / (output || 1);
    return components
      .filter((component) => {
        const type = items.find((i) => i.id === component.componentItemId)?.item_type;
        return type === "PACKING_MATERIAL";
      })
      .map((component) => ({
        key: componentKey++,
        itemId: component.componentItemId,
        quantityRequired:
          component.quantityRequired * ratio * (1 + (component.wastagePercent || 0) / 100),
      }));
  }

  async function openPackDialog(order: PackingOrder) {
    setError(null);
    setNotice(null);
    try {
      // Pack from this order's own recipe, not the BOM others may have changed.
      const detail = await api.packingOrder(order.id);
      const components = detail.components;
      const unpacked = components.find(
        (component) => items.find((i) => i.id === component.componentItemId)?.item_type === "FINISHED_GOOD",
      );
      if (!unpacked) {
        setError("This packing order has no unpacked material.");
        return;
      }
      const ratio = order.planned_quantity / (bomOutputQuantity(order.bom_id) || 1);
      const perUnit = unpacked.quantityRequired * ratio * (1 + (unpacked.wastagePercent || 0) / 100);
      setPackOrderId(order.id);
      setPackUnits(order.planned_quantity);
      setPackUnpackedItemId(unpacked.componentItemId);
      setPackUnpackedQty(perUnit);
      const lines = scaledLines(components, order.planned_quantity, bomOutputQuantity(order.bom_id));
      setPackLines(lines.length > 0 ? lines : [newComponent()]);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to load the packing order.");
    }
  }

  async function confirmPack() {
    if (packOrderId === null) return;
    if (!(packUnits > 0) || !(packUnpackedQty > 0)) {
      setError("Items generated and unpacked quantity must be greater than 0.");
      return;
    }
    const batch = window.prompt("Finished-goods batch number (optional):", "");
    if (batch === null) return;
    const materials = validLines(packLines).map((line) => ({
      itemId: line.itemId,
      quantity: line.quantityRequired,
    }));
    try {
      const result = await api.packPackingOrder(packOrderId, {
        units: packUnits,
        unpackedQuantity: packUnpackedQty,
        materials,
        outputBatchNumber: batch || undefined,
      });
      setNotice(
        `Packed ${quantity(packUnits)} (${result.outputBatchNumber}) — cost ${money(result.productionCost)}`,
      );
      setPackOrderId(null);
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to pack order.");
    }
  }

  const packOrder = packingOrders.find((order) => order.id === packOrderId);
  const packUnpackedAvailable = items.find((i) => i.id === packUnpackedItemId)?.current_stock ?? 0;

  // Editable raw-material rows: the manual run's entry and, while editing an
  // order, the order-specific copy of the selected BOM.
  /** Whether a run line's figure differs from the BOM it came from. */
  function bomLineChanged(line: ComponentDraft, outputQuantity: number): boolean {
    if (line.itemId <= 0 || productionBomId <= 0) return false;
    const saved = (bomComponents[productionBomId] ?? []).find(
      (component) => component.component_item_id === line.itemId,
    );
    const perUnit = toPerUnit(productionStock(line).bulk, productionQuantity, outputQuantity);
    if (!saved) return perUnit > 0;
    return (
      Math.abs(saved.quantity_required - perUnit) > 1e-9 ||
      Math.abs((saved.wastage_percent ?? 0) - (line.wastagePercent ?? 0)) > 1e-9
    );
  }

  /** The production run's material rows, with live stock and BOM write-back. */
  function productionRunTable() {
    const outputQuantity = productionBomId > 0 ? bomOutputQuantity(productionBomId) : 1;
    const showBom = productionBomId > 0;
    return (
      <>
        <table style={{ marginTop: 16 }} onKeyDown={moveRowFocus}>
          <thead>
            <tr>
              <th>Raw material</th>
              <th className="num">Uses this run</th>
              {showBom && <th className="num">Per unit</th>}
              <th className="num">In stock</th>
              <th className="num">After</th>
              {showBom && <th>Update BOM</th>}
              <th />
            </tr>
          </thead>
          <tbody>
            {productionLines.map((line) => {
              const stock = productionStock(line);
              const unit = itemUnit(line.itemId);
              const used = stock.error ? 0 : stock.bulk * (1 + (line.wastagePercent ?? 0) / 100);
              const onHand = items.find((item) => item.id === line.itemId)?.current_stock ?? 0;
              const after = onHand - used;
              const changed = bomLineChanged(line, outputQuantity);
              const perUnit = Number(
                toPerUnit(stock.bulk, productionQuantity, outputQuantity).toFixed(6),
              );
              return (
                <tr key={line.key}>
                  <td>
                    <SearchableSelect
                      value={String(line.itemId)}
                      autoFocus={addedProduction.current && line.key === productionLines.at(-1)?.key}
                      ariaLabel="Raw material"
                      onChange={(next) => selectProductionItem(line.key, next)}
                      placeholder="Select..."
                      emptyText="No matching item"
                      options={optionsFor(rawMaterials)}
                    />
                  </td>
                  <td className="num">
                    <div className="row" style={{ justifyContent: "flex-end" }}>
                      <NumberInput
                        min="0"
                        step="0.001"
                        aria-label="Uses this run"
                        value={line.quantityRequired}
                        onChange={(e) =>
                          updateProductionLine(line.key, {
                            quantityRequired: Number(e.target.value),
                          })
                        }
                        style={{ width: 110 }}
                      />
                      {/* A native select keeps ↑/↓ for its options instead of
                          the table's row navigation. */}
                      {hasKnownUnit(unit) ? (
                        <select
                          value={line.quantityUnit ?? defaultPackUnit(unit)}
                          onChange={(e) =>
                            updateProductionLine(line.key, {
                              quantityUnit: e.target.value as PackUnit,
                            })
                          }
                          aria-label="Consumed unit"
                          onKeyDown={(event) => event.stopPropagation()}
                        >
                          {PACK_UNITS.map((packUnit) => (
                            <option key={packUnit} value={packUnit}>
                              {PACK_UNIT_LABELS[packUnit]}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <span className="badge">{unit}</span>
                      )}
                    </div>
                  </td>
                  {showBom && (
                    <td className="num">
                      <NumberInput
                        min="0"
                        step="0.001"
                        aria-label={`Per unit (${unit})`}
                        value={perUnit}
                        onChange={(e) => {
                          const runBulk = toRunTotal(
                            Number(e.target.value),
                            productionQuantity,
                            outputQuantity,
                          );
                          updateProductionLine(line.key, {
                            quantityRequired: hasKnownUnit(unit)
                              ? stockUnitToAmount(
                                  runBulk,
                                  unit,
                                  line.quantityUnit ?? defaultPackUnit(unit),
                                )
                              : runBulk,
                          });
                        }}
                        style={{ width: 110 }}
                      />
                    </td>
                  )}
                  <td className="num">
                    {line.itemId > 0 && (
                      <span className="badge">
                        {quantity(onHand)} {unit}
                      </span>
                    )}
                  </td>
                  <td className="num">
                    {line.itemId > 0 &&
                      (after < 0 ? (
                        <span style={{ color: "var(--danger)", fontSize: 12 }}>
                          short {quantity(-after)} {unit}
                        </span>
                      ) : (
                        <span className="badge">
                          {quantity(after)} {unit}
                        </span>
                      ))}
                  </td>
                  {showBom && (
                    <td>
                      {changed ? (
                        <label style={{ fontSize: 12 }}>
                          <input
                            type="checkbox"
                            aria-label={`Update BOM with ${itemName(line.itemId)}`}
                            checked={line.updateBom ?? true}
                            onChange={(e) =>
                              updateProductionLine(line.key, { updateBom: e.target.checked })
                            }
                          />{" "}
                          update
                        </label>
                      ) : null}
                    </td>
                  )}
                  <td>
                    <button
                      type="button"
                      onClick={() =>
                        setProductionLines((prev) => prev.filter((l) => l.key !== line.key))
                      }
                      disabled={productionLines.length === 1}
                    >
                      ✕
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <button
          type="button"
          style={{ marginTop: 12 }}
          onClick={() => {
            addedProduction.current = true;
            setProductionLines((prev) => [...prev, newComponent()]);
          }}
        >
          Add raw material
        </button>
      </>
    );
  }

  /** Whether a packing run line's figure differs from the BOM it came from. */
  function packingBomChanged(line: ComponentDraft, outputQuantity: number): boolean {
    if (line.itemId <= 0 || packingBomId <= 0) return false;
    const saved = (bomComponents[packingBomId] ?? []).find(
      (component) => component.component_item_id === line.itemId,
    );
    const perUnit = toPerUnit(line.quantityRequired, packingQuantity, outputQuantity);
    if (!saved) return perUnit > 0;
    return (
      Math.abs(saved.quantity_required - perUnit) > 1e-9 ||
      Math.abs((saved.wastage_percent ?? 0) - (line.wastagePercent ?? 0)) > 1e-9
    );
  }

  /** Packing run rows: this run's totals, live stock and BOM write-back.
   *  `showBom` adds the per-unit recipe and the update tick. */
  function packingRunTable(showBom: boolean) {
    const outputQuantity = packingBomId > 0 ? bomOutputQuantity(packingBomId) : 1;
    return (
      <>
        <table style={{ marginTop: 16 }} onKeyDown={moveRowFocus}>
          <thead>
            <tr>
              <th>{showBom ? "Unpacked / packing material" : "Packing material"}</th>
              <th className="num">Uses this run</th>
              {showBom && <th className="num">BOM / unit</th>}
              <th className="num">In stock</th>
              <th className="num">After</th>
              {showBom && <th>Update BOM</th>}
              <th />
            </tr>
          </thead>
          <tbody>
            {packingLines.map((line) => {
              const used = line.quantityRequired * (1 + (line.wastagePercent ?? 0) / 100);
              const onHand = items.find((item) => item.id === line.itemId)?.current_stock ?? 0;
              const after = onHand - used;
              const changed = packingBomChanged(line, outputQuantity);
              const saved = (bomComponents[packingBomId] ?? []).find(
                (component) => component.component_item_id === line.itemId,
              );
              const unit = itemUnit(line.itemId);
              return (
                <tr key={line.key}>
                  <td>
                    <SearchableSelect
                      value={String(line.itemId)}
                      autoFocus={addedPacking.current && line.key === packingLines.at(-1)?.key}
                      ariaLabel="Packing material"
                      onChange={(next) => updatePackingLine(line.key, { itemId: Number(next) })}
                      placeholder="Select packing material..."
                      emptyText="No matching packing material"
                      options={optionsFor(
                        showBom ? [...finishedGoods, ...packingMaterials] : packingMaterials,
                      )}
                    />
                  </td>
                  <td className="num">
                    <NumberInput
                      min="0"
                      step="0.001"
                      aria-label="Uses this run"
                      value={line.quantityRequired}
                      onChange={(e) =>
                        updatePackingLine(line.key, {
                          quantityRequired: Number(e.target.value),
                        })
                      }
                      style={{ width: 140 }}
                    />
                  </td>
                  {showBom && (
                    <td className="num">
                      {saved ? (
                        <span className="badge">
                          {formatMeasure(saved.quantity_required, unit)}
                        </span>
                      ) : (
                        <span className="sub" style={{ fontSize: 12 }}>
                          new
                        </span>
                      )}
                    </td>
                  )}
                  <td className="num">
                    {line.itemId > 0 && (
                      <span className="badge">
                        {quantity(onHand)} {unit}
                      </span>
                    )}
                  </td>
                  <td className="num">
                    {line.itemId > 0 &&
                      (after < 0 ? (
                        <span style={{ color: "var(--danger)", fontSize: 12 }}>
                          short {quantity(-after)} {unit}
                        </span>
                      ) : (
                        <span className="badge">
                          {quantity(after)} {unit}
                        </span>
                      ))}
                  </td>
                  {showBom && (
                    <td>
                      {changed ? (
                        <label style={{ fontSize: 12 }}>
                          <input
                            type="checkbox"
                            aria-label={`Update BOM with ${itemName(line.itemId)}`}
                            checked={line.updateBom ?? true}
                            onChange={(e) =>
                              updatePackingLine(line.key, { updateBom: e.target.checked })
                            }
                          />{" "}
                          update
                        </label>
                      ) : null}
                    </td>
                  )}
                  <td>
                    <button
                      type="button"
                      onClick={() =>
                        setPackingLines((prev) => prev.filter((l) => l.key !== line.key))
                      }
                      disabled={packingLines.length === 1}
                    >
                      ✕
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <button
          type="button"
          style={{ marginTop: 12 }}
          onClick={() => {
            addedPacking.current = true;
            setPackingLines((prev) => [...prev, newComponent()]);
          }}
        >
          Add packing material
        </button>
      </>
    );
  }

  // One BOM editor, reused by the formulations tab (create + edit) and rendered
  // on the production/packing tabs while an order edit has a BOM loaded.
  const bomEditorCard = (
    <form className="card" onSubmit={saveBom}>
      <h2>{editingBomId === null ? "New bill of materials" : "Edit bill of materials"}</h2>
      <div className="row">
        <div>
          <label>BOM type</label>
          <select
            value={bomKind}
            onChange={(e) => setBomKind(e.target.value as BomKind)}
            aria-label="BOM type"
            disabled={editingBomId !== null}
          >
            <option value="FORMULATION">Formulation (raw materials)</option>
            <option value="PACKING">Packing (unpacked + packaging)</option>
          </select>
        </div>
        <div>
          <label>BOM name</label>
          <input
            value={bomName}
            onChange={(e) => setBomName(e.target.value)}
            placeholder="e.g. Syrup 500ml"
            style={{ width: 220 }}
          />
        </div>
        {bomKind === "PACKING" && (
          <div>
            <label>Finished output item</label>
            <SearchableSelect
              value={String(bomOutputItemId)}
              onChange={(next) => setBomOutputItemId(Number(next))}
              ariaLabel="Finished output item"
              placeholder="Select..."
              emptyText="No matching item"
              options={optionsFor(finishedGoods)}
            />
          </div>
        )}
        <div>
          <label>Output quantity</label>
          <NumberInput
            min="0"
            step="0.001"
            aria-label="Output quantity"
            value={outputQuantity}
            onChange={(e) => setOutputQuantity(Number(e.target.value))}
            style={{ width: 120 }}
          />
        </div>
      </div>
      {bomKind === "FORMULATION" && (
        <p style={{ opacity: 0.7, fontSize: 12 }}>
          Output item: {UNPACKED_PREFIX}
          {bomName.trim() || "<BOM name>"} — created in inventory automatically.
        </p>
      )}

      <table style={{ marginTop: 16 }} onKeyDown={moveRowFocus}>
        <thead>
          <tr>
            <th>{bomKind === "PACKING" ? "Unpacked / packing material" : "Raw material"}</th>
            <th className="num">Qty required</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {componentLines.map((line) => (
            <tr key={line.key}>
              <td>
                <SearchableSelect
                  value={String(line.itemId)}
                  autoFocus={addedComponent.current && line.key === componentLines.at(-1)?.key}
                  ariaLabel="Component item"
                  onChange={(next) => setComponentLines((prev) =>
                    prev.map((l) => (l.key === line.key ? { ...l, itemId: Number(next) } : l)),
                  )}
                  placeholder="Select..."
                  emptyText="No matching item"
                  options={optionsFor(
                    bomKind === "PACKING"
                      ? [...finishedGoods, ...packingMaterials]
                      : rawMaterials,
                  )}
                />
              </td>
              <td className="num">
                <NumberInput
                  min="0"
                  step="0.001"
                  aria-label="Component quantity"
                  value={line.quantityRequired}
                  onChange={(e) => setComponentLines((prev) =>
                    prev.map((l) =>
                      l.key === line.key
                        ? { ...l, quantityRequired: Number(e.target.value) }
                        : l,
                    ),
                  )}
                  style={{ width: 120 }}
                />
              </td>
              <td>
                <button
                  type="button"
                  onClick={() =>
                    setComponentLines((prev) => prev.filter((l) => l.key !== line.key))
                  }
                  disabled={componentLines.length === 1}
                >
                  ✕
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="row" style={{ marginTop: 14, justifyContent: "space-between" }}>
        <button
          type="button"
          onClick={() => {
            addedComponent.current = true;
            setComponentLines((prev) => [...prev, newComponent()]);
          }}
        >
          Add component
        </button>
        <div className="row">
          {editingBomId !== null && (
            <button type="button" onClick={resetBomForm}>
              Cancel
            </button>
          )}
          <button className="primary" type="submit">
            {editingBomId === null ? "Create BOM" : "Save changes"}
          </button>
        </div>
      </div>
    </form>
  );

  return (
    <>
      <div className="card">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2 style={{ margin: 0 }}>Manufacturing</h2>
          <div className="coa-tabs" role="tablist">
            {(
              [
                ["formulations", "Formulations"],
                ["production", "Production"],
                ["packing", "Packing"],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={tab === value}
                className={tab === value ? "active" : undefined}
                onClick={() => setTab(value)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className="row" style={{ marginTop: 12, alignItems: "flex-end" }}>
          <div>
            <label htmlFor="manufacturing-export-from">From date</label>
            <input
              id="manufacturing-export-from"
              type="date"
              value={exportFrom}
              onChange={(e) => setExportFrom(e.target.value)}
            />
          </div>
          <div>
            <label htmlFor="manufacturing-export-to">To date</label>
            <input
              id="manufacturing-export-to"
              type="date"
              value={exportTo}
              onChange={(e) => setExportTo(e.target.value)}
            />
          </div>
          <button type="button" onClick={() => void exportProductionPacking()} disabled={exportBusy}>
            {exportBusy ? "Preparing…" : "Export Excel"}
          </button>
        </div>
        {error && <div className="error" style={{ marginTop: 12 }}>{error}</div>}
        {notice && <div className="badge" style={{ display: "inline-block", marginTop: 12 }}>{notice}</div>}
      </div>

      {tab === "formulations" && (
        <>
          {bomEditorCard}

          <div className="card">
            <h2>Bills of materials</h2>
            <div className="row" style={{ marginBottom: 12 }}>
              <FilterBox
                value={bomQuery}
                onChange={setBomQuery}
                placeholder="Search BOMs or products…"
              />
              <button type="button" onClick={() => void exportBoms()} disabled={exportBusy}>
                {exportBusy ? "Preparing…" : "Export all BOMs (Excel)"}
              </button>
            </div>
            <table>
              <thead>
                <tr>
                  <th>BOM</th>
                  <th>Stage</th>
                  <th>Output item</th>
                  <th className="num">Output qty</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {visibleBoms.map((bom) => (
                  <Fragment key={bom.id}>
                    <tr>
                      <td>{bom.bom_name}</td>
                      <td>{bom.phase === "PACKING" ? "Packing" : "Formulation"}</td>
                      <td>{itemName(bom.finished_item_id)}</td>
                      <td className="num">
                        {formatMeasure(bom.output_quantity, itemUnit(bom.finished_item_id))}
                      </td>
                      <td>
                        <button type="button" onClick={() => void toggleBomComponents(bom.id)}>
                          {expandedBomId === bom.id ? "Hide components" : "Components"}
                        </button>{" "}
                        <button type="button" onClick={() => void startEditBom(bom)}>
                          Edit
                        </button>{" "}
                        <button type="button" onClick={() => void startEditBom(bom, true)}>
                          Copy
                        </button>{" "}
                        <button type="button" onClick={() => void removeBom(bom)}>
                          Delete
                        </button>
                      </td>
                    </tr>
                    {expandedBomId === bom.id && (
                      <tr>
                        <td colSpan={5} style={{ opacity: 0.85 }}>
                          {bomComponentList(bom.id)}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
                {visibleBoms.length === 0 && (
                  <tr>
                    <td colSpan={5}>
                      {boms.length === 0 ? "No bills of materials yet." : "No matching BOMs."}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}

      {tab === "production" && (
        <>
          {showProductionForm && (
          <form className="card" onSubmit={saveProductionOrder}>
            <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
              <h2 style={{ margin: 0 }}>
                {editingOrderId === null ? "New production order" : "Edit production order"}
              </h2>
              {editingOrderId === null && (
                <button
                  type="button"
                  onClick={() => {
                    resetProductionForm();
                    setShowProductionForm(false);
                  }}
                >
                  Close
                </button>
              )}
            </div>
            <div className="row">
              <div>
                <label>BOM</label>
                <SearchableSelect
                  value={String(productionBomId)}
                  onChange={(next) => void selectProductionBom(next)}
                  ariaLabel="Production BOM"
                  placeholder="Search by product or BOM..."
                  emptyText="No matching BOM"
                  options={[
                    { value: "0", label: "Manual run — save a new BOM" },
                    ...formulationBoms.map((b) => ({
                      value: String(b.id),
                      label: `${b.bom_name} — ${itemName(b.finished_item_id)}`,
                    })),
                  ]}
                />
              </div>
              <div>
                <label>Items generated</label>
                <NumberInput
                  min="0"
                  step="0.001"
                  aria-label="Items generated"
                  value={productionQuantity}
                  onChange={(e) => changeProductionQuantity(Number(e.target.value))}
                  style={{ width: 140 }}
                />
              </div>
              <div>
                <label>Manufacturing date</label>
                <input
                  type="date"
                  value={productionDate}
                  onChange={(e) => setProductionDate(e.target.value)}
                />
              </div>
            </div>

            {productionBomId > 0 ? (
              <div style={{ marginTop: 16 }}>
                <div className="row" style={{ alignItems: "center", gap: 8 }}>
                  <strong>This run's raw materials</strong>
                  {formulationBoms
                    .filter((bom) => bom.id === productionBomId)
                    .map((bom) => (
                      <button key={bom.id} type="button" onClick={() => void startEditBom(bom)}>
                        Edit this BOM
                      </button>
                    ))}
                  <button
                    type="button"
                    onClick={() => void updateBomFromRun("production")}
                    title="Write the ticked lines into the BOM (unticked lines stay on this run only)"
                  >
                    Update BOM from this run
                  </button>
                </div>
                <p style={{ opacity: 0.7, fontSize: 12, marginTop: 6 }}>
                  Set what this run uses. A line changed from the BOM gets a tick — untick it to
                  keep the run's figure out of the recipe. 0 skips that material for this run.
                </p>
                {productionRunTable()}
              </div>
            ) : (
              <>
                <p style={{ opacity: 0.7, fontSize: 12 }}>
                  No BOM selected: enter the total each raw material will use this run. The numbers
                  are saved as the run's own recipe (per item) and stock is deducted on production.
                  The output item {UNPACKED_PREFIX}
                  {productionBomName.trim() || "<BOM name>"} is created in inventory. Type each raw
                  material in g/ml or kg/lit — stock is deducted in the item's own unit.
                </p>
                <div className="row">
                  <div>
                    <label>BOM name</label>
                    <input
                      value={productionBomName}
                      onChange={(e) => setProductionBomName(e.target.value)}
                      placeholder="e.g. Syrup 500ml"
                      style={{ width: 220 }}
                    />
                  </div>
                </div>
                {productionRunTable()}
              </>
            )}

            <div className="row" style={{ marginTop: 14, justifyContent: "flex-end" }}>
              {editingOrderId !== null && (
                <button type="button" onClick={resetProductionForm}>
                  Cancel
                </button>
              )}
              <button className="primary" type="submit">
                {editingOrderId === null ? "Create order" : "Save changes"}
              </button>
            </div>
          </form>
          )}

          {/* Edit the recipe itself without leaving the order. */}
          {editingBomId !== null && bomEditorCard}

          <div className="card">
            <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
              <h2 style={{ margin: 0 }}>Production orders</h2>
              {!showProductionForm && (
                <button type="button" onClick={() => setShowProductionForm(true)}>
                  New production order
                </button>
              )}
            </div>
            <div className="row" style={{ marginBottom: 12 }}>
              <FilterBox
                value={orderQuery}
                onChange={setOrderQuery}
                placeholder="Search orders, items, status or date…"
              />
            </div>
            <table>
              <thead>
                <tr>
                  <th>Order</th>
                  <th>Unpacked item</th>
                  <th>Date</th>
                  <th>Status</th>
                  <th className="num">Planned</th>
                  <th className="num">Actual</th>
                  <th className="num">Raw cost</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {visibleOrders.map((order) => {
                  const bom = boms.find((b) => b.id === order.bom_id);
                  return (
                  <tr key={order.id}>
                    <td>{order.order_number}</td>
                    <td>{bom ? itemName(bom.finished_item_id) : order.bom_id}</td>
                    <td>{order.manufacturing_date}</td>
                    <td>{order.status}</td>
                    <td className="num">{order.planned_quantity}</td>
                    <td className="num">{order.actual_quantity}</td>
                    <td className="num">{money(order.production_cost)}</td>
                    <td>
                      <button
                        onClick={() => void openOrderView("production", order.id)}
                        disabled={viewBusy}
                      >
                        View
                      </button>{" "}
                      <button onClick={() => startEditHeader("production", order)}>
                        Edit details
                      </button>{" "}
                      {order.status === "DRAFT" && (
                        <>
                          <button onClick={() => startEditOrder(order)}>Edit</button>{" "}
                          <button onClick={() => void removeOrder(order)}>Delete</button>{" "}
                          <button onClick={() => void startProduction(order.id)}>Start</button>
                        </>
                      )}
                      {order.status === "IN_PROGRESS" && order.actual_quantity <= 0 && (
                        <button onClick={() => void produce(order)}>Produce</button>
                      )}
                      {order.status === "COMPLETED" && (
                        <>
                          {order.output_batch_number && (
                            <span style={{ opacity: 0.7, fontSize: 12 }}>
                              batch {order.output_batch_number}
                            </span>
                          )}{" "}
                          <button onClick={() => void reopenOrder(order)}>Reopen</button>
                        </>
                      )}
                    </td>
                  </tr>
                  );
                })}
                {visibleOrders.length === 0 && (
                  <tr>
                    <td colSpan={8}>No production orders yet.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}

      {tab === "packing" && (
        <>
          {showPackingForm && (
          <form className="card" onSubmit={savePackingOrder}>
            <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
              <h2 style={{ margin: 0 }}>
                {editingPackingOrderId === null ? "New packing order" : "Edit packing order"}
              </h2>
              {editingPackingOrderId === null && (
                <button
                  type="button"
                  onClick={() => {
                    resetPackingForm();
                    setShowPackingForm(false);
                  }}
                >
                  Close
                </button>
              )}
            </div>
            <div className="row">
              <div>
                <label>Packing BOM</label>
                <SearchableSelect
                  value={String(packingBomId)}
                  onChange={(next) => void selectPackingBom(next)}
                  ariaLabel="Packing BOM"
                  placeholder="Search packing BOM..."
                  emptyText="No matching packing BOM"
                  options={[
                    { value: "0", label: "Manual run — save a new BOM" },
                    ...packingBoms.map((b) => ({
                      value: String(b.id),
                      label: `${b.bom_name} — ${itemName(b.finished_item_id)}`,
                    })),
                  ]}
                />
              </div>
              <div>
                <label>Items generated</label>
                <NumberInput
                  min="1"
                  step="1"
                  aria-label="Items generated"
                  value={packingQuantity}
                  onChange={(e) => changePackingQuantity(Number(e.target.value))}
                  style={{ width: 120 }}
                />
              </div>
              <div>
                <label>Packing date</label>
                <input
                  type="date"
                  value={packingDate}
                  onChange={(e) => setPackingDate(e.target.value)}
                />
              </div>
            </div>

            {packingBomId > 0 ? (
              <div style={{ marginTop: 16 }}>
                <div className="row" style={{ alignItems: "center", gap: 8 }}>
                  <strong>This run's unpacked item and packing materials</strong>
                  {packingBoms
                    .filter((b) => b.id === packingBomId)
                    .map((bom) => (
                      <button key={bom.id} type="button" onClick={() => void startEditBom(bom)}>
                        Edit this BOM
                      </button>
                    ))}
                  <button
                    type="button"
                    onClick={() => void updateBomFromRun("packing")}
                    title="Write the ticked lines into the BOM (unticked lines stay on this run only)"
                  >
                    Update BOM from this run
                  </button>
                </div>
                <p style={{ opacity: 0.7, fontSize: 12, marginTop: 6 }}>
                  Set what this run uses. A line changed from the BOM gets a tick — untick it to
                  keep the run's figure out of the recipe. 0 skips that material for this run.
                </p>
                {packingRunTable(true)}
              </div>
            ) : (
              <>
                <p style={{ opacity: 0.7, fontSize: 12 }}>
                  No BOM selected: pick the output item and the unpacked material, then set the size
                  per item. Unpacked used = items generated × size per item.
                </p>
                <div className="row">
                  <div>
                    <label>Packing BOM name</label>
                    <input
                      value={packingBomName}
                      onChange={(e) => setPackingBomName(e.target.value)}
                      placeholder="e.g. Syrup 500ml bottle"
                      style={{ width: 220 }}
                    />
                  </div>
                  <div>
                    <label>Output item</label>
                    <SearchableSelect
                      value={String(packingOutputItemId)}
                      onChange={(next) => setPackingOutputItemId(Number(next))}
                      ariaLabel="Output item"
                      placeholder="Select..."
                      emptyText="No matching item"
                      options={optionsFor(finishedGoods)}
                    />
                  </div>
                  <div>
                    <label>Unpacked material</label>
                    <SearchableSelect
                      value={String(packingUnpackedItemId)}
                      onChange={selectUnpackedItem}
                      ariaLabel="Unpacked material"
                      placeholder="Select..."
                      emptyText="No matching item"
                      options={optionsFor(finishedGoods)}
                    />
                  </div>
                  <div>
                    <label>Size per item</label>
                    <div className="row">
                      <NumberInput
                        min="0.001"
                        step="0.001"
                        aria-label="Size per item"
                        value={packSize}
                        onChange={(e) => setPackSize(Number(e.target.value))}
                        style={{ width: 100 }}
                      />
                      <select value={packUnit} onChange={(e) => setPackUnit(e.target.value)}>
                        {PACK_UNITS.map((unit) => (
                          <option key={unit} value={unit}>
                            {PACK_UNIT_LABELS[unit]}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <div style={{ alignSelf: "flex-end", paddingBottom: 6 }}>
                    {unpackedBulk.error ? (
                      <span style={{ color: "var(--danger)", fontSize: 12 }}>{unpackedBulk.error}</span>
                    ) : (
                      <span className="badge">
                        Unpacked used: {quantity(unpackedBulk.bulk)}{" "}
                        {itemUnit(packingUnpackedItemId)}
                      </span>
                    )}
                  </div>
                </div>
                {packingRunTable(false)}
              </>
            )}

            <div className="row" style={{ marginTop: 14, justifyContent: "flex-end" }}>
              {editingPackingOrderId !== null && (
                <button type="button" onClick={resetPackingForm}>
                  Cancel
                </button>
              )}
              <button className="primary" type="submit">
                {editingPackingOrderId === null ? "Create packing order" : "Save changes"}
              </button>
            </div>
          </form>
          )}

          {packOrder && (
            <div className="card">
              <h2>Pack order {packOrder.order_number}</h2>
              <p style={{ opacity: 0.7, fontSize: 12 }}>
                Consumes the unpacked bulk and the packing materials, then puts the finished goods
                into stock.
              </p>
              <div className="row" style={{ marginBottom: 12, alignItems: "flex-end" }}>
                <div>
                  <label>Items generated</label>
                  <NumberInput
                    min="1"
                    step="1"
                    aria-label="Items generated"
                    value={packUnits}
                    onChange={(e) => setPackUnits(Number(e.target.value))}
                    style={{ width: 100 }}
                  />
                </div>
                <div>
                  <label>Unpacked used ({itemUnit(packUnpackedItemId)})</label>
                  <NumberInput
                    min="0.001"
                    step="0.001"
                    aria-label="Unpacked used"
                    value={packUnpackedQty}
                    onChange={(e) => setPackUnpackedQty(Number(e.target.value))}
                    style={{ width: 140 }}
                  />
                </div>
                <div style={{ opacity: 0.7, fontSize: 12, alignSelf: "flex-end", paddingBottom: 6 }}>
                  {quantity(packUnpackedAvailable)} {itemUnit(packUnpackedItemId)} unpacked available
                </div>
              </div>
              <table>
                <thead>
                  <tr>
                    <th>Packing material</th>
                    <th className="num">Quantity used</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {packLines.map((line) => (
                    <tr key={line.key}>
                      <td>
                        <SearchableSelect
                          value={String(line.itemId)}
                          ariaLabel="Packing material"
                          onChange={(next) =>
                            setPackLines((prev) =>
                              prev.map((l) => (l.key === line.key ? { ...l, itemId: Number(next) } : l)),
                            )
                          }
                          placeholder="Select packing material..."
                          emptyText="No matching packing material"
                          options={optionsFor(packingMaterials)}
                        />
                      </td>
                      <td className="num">
                        <NumberInput
                          min="0"
                          step="0.001"
                          aria-label="Quantity used"
                          value={line.quantityRequired}
                          onChange={(e) =>
                            setPackLines((prev) =>
                              prev.map((l) =>
                                l.key === line.key
                                  ? { ...l, quantityRequired: Number(e.target.value) }
                                  : l,
                              ),
                            )
                          }
                          style={{ width: 140 }}
                        />
                      </td>
                      <td>
                        <button
                          type="button"
                          onClick={() => setPackLines((prev) => prev.filter((l) => l.key !== line.key))}
                          disabled={packLines.length === 1}
                        >
                          ✕
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="row" style={{ marginTop: 14, justifyContent: "space-between" }}>
                <button
                  type="button"
                  onClick={() => setPackLines((prev) => [...prev, newComponent()])}
                >
                  Add packing material
                </button>
                <div className="row">
                  <button type="button" onClick={() => setPackOrderId(null)}>
                    Cancel
                  </button>
                  <button className="primary" type="button" onClick={() => void confirmPack()}>
                    Confirm pack
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Edit the recipe itself without leaving the order. */}
          {editingBomId !== null && bomEditorCard}

          <div className="card">
            <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
              <h2 style={{ margin: 0 }}>Packing orders</h2>
              {!showPackingForm && (
                <button type="button" onClick={() => setShowPackingForm(true)}>
                  New packing order
                </button>
              )}
            </div>
            <div className="row" style={{ marginBottom: 12 }}>
              <FilterBox
                value={packingOrderQuery}
                onChange={setPackingOrderQuery}
                placeholder="Search orders, items, status or date…"
              />
            </div>
            <table>
              <thead>
                <tr>
                  <th>Order</th>
                  <th>Output item</th>
                  <th>Date</th>
                  <th>Expiry</th>
                  <th>Status</th>
                  <th className="num">Planned</th>
                  <th className="num">Actual</th>
                  <th className="num">Cost</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {visiblePackingOrders.map((order) => {
                  const bom = boms.find((b) => b.id === order.bom_id);
                  return (
                    <tr key={order.id}>
                      <td>{order.order_number}</td>
                      <td>{bom ? itemName(bom.finished_item_id) : order.bom_id}</td>
                      <td>{order.manufacturing_date}</td>
                      <td>{order.expiry_date || ""}</td>
                      <td>{order.status}</td>
                      <td className="num">{order.planned_quantity}</td>
                      <td className="num">{order.actual_quantity}</td>
                      <td className="num">{money(order.production_cost)}</td>
                      <td>
                        <button
                          onClick={() => void openOrderView("packing", order.id)}
                          disabled={viewBusy}
                        >
                          View
                        </button>{" "}
                        <button onClick={() => startEditHeader("packing", order)}>Edit details</button>{" "}
                        {order.status === "DRAFT" && (
                          <>
                            <button onClick={() => startEditPackingOrder(order)}>Edit</button>{" "}
                            <button onClick={() => void removePackingOrder(order)}>Delete</button>{" "}
                            <button onClick={() => void startPackingOrder(order.id)}>Start</button>
                          </>
                        )}
                        {order.status === "IN_PROGRESS" && (
                          <button onClick={() => void openPackDialog(order)}>Pack</button>
                        )}
                        {order.status === "COMPLETED" && (
                          <>
                            {order.output_batch_number && (
                              <span style={{ opacity: 0.7, fontSize: 12 }}>
                                batch {order.output_batch_number}
                              </span>
                            )}{" "}
                            <button onClick={() => void reopenPackingOrder(order)}>
                              Reopen
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {visiblePackingOrders.length === 0 && (
                  <tr>
                    <td colSpan={9}>No packing orders yet.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}

      {orderView && (
        <div
          className="modal-overlay"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setOrderView(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") setOrderView(null);
          }}
        >
          <div
            className="modal modal-wide"
            role="dialog"
            aria-modal="true"
            aria-label="Order details"
          >
            <div className="row" style={{ alignItems: "flex-start", marginBottom: 4 }}>
              <div style={{ flex: 1 }}>
                <h2 style={{ margin: 0 }}>{orderView.order.order_number}</h2>
                <p className="sub" style={{ margin: "5px 0 0" }}>
                  {orderView.kind === "production" ? "Production order" : "Packing order"} ·{" "}
                  {orderView.order.status}
                </p>
              </div>
              <button type="button" onClick={() => setOrderView(null)}>
                Close
              </button>
            </div>

            <table style={{ marginTop: 12 }}>
              <tbody>
                <tr>
                  <th>Date</th>
                  <td>{orderView.order.manufacturing_date}</td>
                </tr>
                <tr>
                  <th>Status</th>
                  <td>{orderView.order.status}</td>
                </tr>
                <tr>
                  <th>Planned</th>
                  <td>{quantity(orderView.order.planned_quantity)}</td>
                </tr>
                <tr>
                  <th>Actual</th>
                  <td>{quantity(orderView.order.actual_quantity)}</td>
                </tr>
                {"wastage_quantity" in orderView.order && (
                  <tr>
                    <th>Wastage</th>
                    <td>{quantity(orderView.order.wastage_quantity ?? 0)}</td>
                  </tr>
                )}
                <tr>
                  <th>Production cost</th>
                  <td>{money(orderView.order.production_cost)}</td>
                </tr>
                <tr>
                  <th>Output batch</th>
                  <td>{orderView.order.output_batch_number ?? "—"}</td>
                </tr>
                <tr>
                  <th>Expiry</th>
                  <td>{orderView.order.expiry_date ?? "—"}</td>
                </tr>
                <tr>
                  <th>BOM</th>
                  <td>{viewedBom?.bom_name ?? orderView.order.bom_id}</td>
                </tr>
              </tbody>
            </table>

            <h3 style={{ marginBottom: 4 }}>
              Recipe
              {viewedBom && (
                <span className="sub" style={{ fontWeight: 400 }}>
                  {" "}
                  — per {formatMeasure(viewedBom.output_quantity, itemUnit(viewedBom.finished_item_id))} output
                </span>
              )}
            </h3>
            <div className="modal-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Component</th>
                    <th className="num">Qty required</th>
                    <th className="num">Wastage</th>
                  </tr>
                </thead>
                <tbody>
                  {orderView.components.map((line) => (
                    <tr key={line.componentItemId}>
                      <td>{itemName(line.componentItemId)}</td>
                      <td className="num">
                        {formatMeasure(line.quantityRequired, itemUnit(line.componentItemId))}
                      </td>
                      <td className="num">{line.wastagePercent}%</td>
                    </tr>
                  ))}
                  {orderView.components.length === 0 && (
                    <tr>
                      <td colSpan={3} className="sub">
                        No recipe lines.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            <h3 style={{ marginBottom: 4 }}>Actually consumed</h3>
            <div className="modal-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Component</th>
                    <th className="num">Qty consumed</th>
                    <th className="num">Unit cost</th>
                    <th className="num">Value</th>
                  </tr>
                </thead>
                <tbody>
                  {orderView.consumptions.map((line, index) => (
                    <tr key={index}>
                      <td>{itemName(line.component_item_id)}</td>
                      <td className="num">
                        {quantity(line.quantity_consumed)} {itemUnit(line.component_item_id)}
                      </td>
                      <td className="num">{money(line.unit_cost)}</td>
                      <td className="num">{money(line.quantity_consumed * line.unit_cost)}</td>
                    </tr>
                  ))}
                  {orderView.consumptions.length === 0 && (
                    <tr>
                      <td colSpan={4} className="sub">
                        Nothing consumed yet.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
      {headerEdit && (
        <div
          className="modal-overlay"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setHeaderEdit(null);
          }}
        >
          <form
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-label={`Edit ${headerEdit.kind} order details`}
            onSubmit={saveHeader}
          >
            <h2 style={{ marginTop: 0 }}>Edit {headerEdit.kind} order details</h2>
            <p className="sub" style={{ marginTop: 0 }}>
              Changes the number, dates and notes only. Stock, costs and the posted journal are
              left exactly as they are.
            </p>
            <div className="row">
              <div>
                <label>Order number</label>
                <input
                  value={headerEdit.orderNumber}
                  onChange={(e) =>
                    setHeaderEdit({ ...headerEdit, orderNumber: e.target.value })
                  }
                  style={{ width: 160 }}
                />
              </div>
              <div>
                <label>{headerEdit.kind === "production" ? "Production date" : "Packing date"}</label>
                <input
                  type="date"
                  required
                  value={headerEdit.manufacturingDate}
                  onChange={(e) =>
                    setHeaderEdit({
                      ...headerEdit,
                      manufacturingDate: e.target.value,
                    })
                  }
                />
              </div>
              <div>
                <label>Expiry date</label>
                <input
                  type="date"
                  value={headerEdit.expiryDate}
                  onChange={(e) =>
                    setHeaderEdit({ ...headerEdit, expiryDate: e.target.value })
                  }
                />
              </div>
            </div>
            <div style={{ marginTop: 12 }}>
              <label>Notes</label>
              <textarea
                rows={2}
                value={headerEdit.notes}
                onChange={(e) =>
                  setHeaderEdit({ ...headerEdit, notes: e.target.value })
                }
                style={{ width: "100%" }}
              />
            </div>
            <div className="row" style={{ marginTop: 14, justifyContent: "flex-end" }}>
              <button type="button" onClick={() => setHeaderEdit(null)}>
                Cancel
              </button>
              <button className="primary" type="submit">
                Save changes
              </button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** The reopen guard's messages, which offer a force reopen as the workaround. */
function isDownstreamBlocker(message: string): boolean {
  return /reopen that order first|has other stock movements/i.test(message);
}
