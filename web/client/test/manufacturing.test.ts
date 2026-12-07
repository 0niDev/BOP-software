import { test, expect } from "vitest";
import {
  mergeBomComponents,
  rescaleRunTotals,
  toPerUnit,
  toRunTotal,
} from "../src/lib/manufacturing";

test("converts a BOM per-unit quantity to the run total and back", () => {
  // 0.04 kg per item × 300 items, BOM output 1.
  expect(toRunTotal(0.04, 300, 1)).toBeCloseTo(12);
  expect(toPerUnit(12, 300, 1)).toBeCloseTo(0.04);
  // A BOM that yields 10 output units keeps the same per-output scale.
  expect(toPerUnit(12, 300, 10)).toBeCloseTo(0.4);
  expect(toPerUnit(12, 0, 1)).toBe(0);
});

test("rescales run totals when the output quantity changes", () => {
  const lines = [{ quantityRequired: 12 }, { quantityRequired: 0 }];
  expect(rescaleRunTotals(lines, 300, 600)).toEqual([
    { quantityRequired: 24 },
    { quantityRequired: 0 },
  ]);
  // No usable previous figure: leave the lines alone.
  expect(rescaleRunTotals(lines, 0, 600)).toEqual(lines);
});

test("merges only checked, non-zero run lines into the BOM", () => {
  const bom = [
    { component_item_id: 1, quantity_required: 5, wastage_percent: 0 },
    { component_item_id: 2, quantity_required: 3, wastage_percent: 1 },
  ];
  const merged = mergeBomComponents(bom, [
    // changed and checked: written back
    { itemId: 1, quantityPerUnit: 2, wastagePercent: 0, updateBom: true },
    // changed but unchecked: production-only
    { itemId: 2, quantityPerUnit: 9, wastagePercent: 1, updateBom: false },
    // new checked line: added
    { itemId: 3, quantityPerUnit: 4, wastagePercent: 0, updateBom: true },
    // new unchecked line and a zero line: never written
    { itemId: 4, quantityPerUnit: 7, wastagePercent: 0, updateBom: false },
    // a checked 0 line ("skip this run") is never written
    { itemId: 5, quantityPerUnit: 0, wastagePercent: 0, updateBom: true },
  ]);
  expect(merged).toEqual([
    { componentItemId: 1, quantityRequired: 2, wastagePercent: 0 },
    { componentItemId: 2, quantityRequired: 3, wastagePercent: 1 },
    { componentItemId: 3, quantityRequired: 4, wastagePercent: 0 },
  ]);
});
