/**
 * The BOM stores a quantity per output unit; a run entry is the total for the
 * run. These helpers convert between the two so the form can show the figures
 * the user actually thinks in, while the server keeps BOM-scale numbers.
 */
export function toRunTotal(perUnit: number, planned: number, outputQuantity: number): number {
  const output = outputQuantity > 0 ? outputQuantity : 1;
  return (perUnit * planned) / output;
}

export function toPerUnit(runTotal: number, planned: number, outputQuantity: number): number {
  const output = outputQuantity > 0 ? outputQuantity : 1;
  if (!(planned > 0)) return 0;
  return (runTotal * output) / planned;
}

/** Keep a run's totals proportional when "Items generated" changes. */
export function rescaleRunTotals<T extends { quantityRequired: number }>(
  lines: readonly T[],
  previous: number,
  next: number,
): T[] {
  if (!(previous > 0) || !(next > 0)) return [...lines];
  const ratio = next / previous;
  return lines.map((line) => ({ ...line, quantityRequired: line.quantityRequired * ratio }));
}

export interface BomLineLike {
  component_item_id: number;
  quantity_required: number;
  wastage_percent: number;
}

export interface RunLineForBom {
  itemId: number;
  quantityPerUnit: number;
  wastagePercent: number;
  updateBom: boolean;
}

/**
 * Write only the checked run lines into the BOM. Unchecked lines keep the BOM
 * value, a 0 line is a "skip this run" and never lands in the recipe, and a
 * checked line that is not in the BOM is added.
 */
export function mergeBomComponents(
  bom: readonly BomLineLike[],
  lines: readonly RunLineForBom[],
): Array<{ componentItemId: number; quantityRequired: number; wastagePercent: number }> {
  const byItem = new Map(lines.map((line) => [line.itemId, line]));
  const merged = bom.map((component) => {
    const line = byItem.get(component.component_item_id);
    const useLine = line?.updateBom === true && line.quantityPerUnit > 0;
    return {
      componentItemId: component.component_item_id,
      quantityRequired: useLine ? line.quantityPerUnit : component.quantity_required,
      wastagePercent: useLine ? line.wastagePercent : component.wastage_percent,
    };
  });
  for (const line of lines) {
    if (!line.updateBom || !(line.quantityPerUnit > 0)) continue;
    if (bom.some((component) => component.component_item_id === line.itemId)) continue;
    merged.push({
      componentItemId: line.itemId,
      quantityRequired: line.quantityPerUnit,
      wastagePercent: line.wastagePercent,
    });
  }
  return merged;
}
