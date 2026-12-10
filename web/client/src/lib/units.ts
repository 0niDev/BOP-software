/**
 * Pack-size and quantity arithmetic for manufacturing.
 *
 * Stock is held in the item's own unit (KG, LIT, UNIT, …). The packer enters
 * the size of one item and how many items the run makes, and the bulk drawn
 * from stock is derived; a production order enters each raw material's total
 * the same way. The unit picker offers two metric pairs — g/ml and kg/lit — so
 * an item added to inventory at the wrong scale (a 500 g item typed in as kg)
 * still converts: the pair only sets the scale, the item's own dimension
 * decides whether it is grams or millilitres. Counted items use `unit`.
 */

export const PACK_UNITS = ["G_ML", "KG_LIT", "UNIT"] as const;
export type PackUnit = (typeof PACK_UNITS)[number];

export const PACK_UNIT_LABELS: Record<PackUnit, string> = {
  G_ML: "g/ml",
  KG_LIT: "kg/lit",
  UNIT: "unit",
};

type Dimension = "mass" | "volume" | "count";

/** Item units mapped to a dimension and a base factor (g / ml / each). */
const MEASURES: Record<string, { dimension: Dimension; toBase: number }> = {
  G: { dimension: "mass", toBase: 1 },
  GRAM: { dimension: "mass", toBase: 1 },
  KG: { dimension: "mass", toBase: 1000 },
  ML: { dimension: "volume", toBase: 1 },
  L: { dimension: "volume", toBase: 1000 },
  LIT: { dimension: "volume", toBase: 1000 },
  UNIT: { dimension: "count", toBase: 1 },
  TABLET: { dimension: "count", toBase: 1 },
  CAPSULE: { dimension: "count", toBase: 1 },
  VIAL: { dimension: "count", toBase: 1 },
  AMPOULE: { dimension: "count", toBase: 1 },
};

/** Base factor for a pack pair (g/ml = 1, kg/lit = 1000). */
const PACK_FACTORS: Record<PackUnit, number> = { G_ML: 1, KG_LIT: 1000, UNIT: 1 };

/** The pack-unit choice for an item's stock unit. */
export function defaultPackUnit(itemUnit: string): PackUnit {
  const measure = MEASURES[itemUnit];
  if (!measure || measure.dimension === "count") return "UNIT";
  return measure.toBase >= 1000 ? "KG_LIT" : "G_ML";
}

/**
 * Whether an item's stock unit is a known mass/volume/count measure, i.e.
 * whether the g/ml · kg/lit pairs mean anything for it. Legacy items can carry
 * a free-typed unit, in which case a quantity is just a quantity.
 */
export function hasKnownUnit(itemUnit: string): boolean {
  return MEASURES[itemUnit] !== undefined;
}

/**
 * A stock quantity as it reads best: mass becomes "250 g" or "2.5 kg", every
 * other unit stays "500 ML" / "5 BOX" rather than being called a mass.
 */
export function formatMeasure(quantity: number, unit: string): string {
  const measure = MEASURES[unit];
  if (!measure || measure.dimension !== "mass") return `${quantity} ${unit}`;
  const grams = quantity * measure.toBase;
  const inKg = grams >= 1000;
  return `${Number((inKg ? grams / 1000 : grams).toFixed(3))} ${inKg ? "kg" : "g"}`;
}

export type PacksBulkResult =
  | { bulk: number; error?: undefined }
  | { bulk: 0; error: string };

/**
 * Bulk (in `itemUnit`) drawn from stock for `packs` items of `packSize` in the
 * chosen pair. The pair is dimension-agnostic for mass/volume items, so
 * `500 g/ml` on a kg item consumes 0.5 kg and on a litre item consumes 0.5 lit.
 */
export function packsToBulk(
  packs: number,
  itemUnit: string,
  packSize: number,
  packUnit: string,
): PacksBulkResult {
  if (!(packs > 0) || !(packSize > 0)) {
    return { bulk: 0, error: "Size per item and items generated must be greater than 0." };
  }
  return amountToStockUnit(packs * packSize, itemUnit, packUnit);
}

/**
 * An amount typed in a g/ml or kg/lit pair, converted into the item's stock
 * unit: 500 g/ml on a KG item is 0.5 kg and on a LIT item 0.5 lit.
 */
export function amountToStockUnit(
  amount: number,
  itemUnit: string,
  packUnit: string,
): PacksBulkResult {
  const item = MEASURES[itemUnit];
  if (!item) return { bulk: 0, error: `Unknown item unit '${itemUnit}'.` };
  const factor = PACK_FACTORS[packUnit as PackUnit];
  if (!factor) return { bulk: 0, error: `Unknown pack unit '${packUnit}'.` };
  if (packUnit === "UNIT" && item.dimension !== "count") {
    return { bulk: 0, error: `Pick g/ml or kg/lit for a ${item.dimension} item.` };
  }
  if (packUnit !== "UNIT" && item.dimension === "count") {
    return { bulk: 0, error: "Pick unit for a counted item." };
  }
  if (!(amount > 0)) return { bulk: 0, error: "Quantity must be greater than 0." };
  return { bulk: (amount * factor) / item.toBase };
}

/** The amount to type in a g/ml or kg/lit pair for a stock quantity. */
export function stockUnitToAmount(
  stockAmount: number,
  itemUnit: string,
  packUnit: string,
): number {
  const item = MEASURES[itemUnit];
  const factor = PACK_FACTORS[packUnit as PackUnit];
  if (!item || !factor) return 0;
  return (stockAmount * item.toBase) / factor;
}
