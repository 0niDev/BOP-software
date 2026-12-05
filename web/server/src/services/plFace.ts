/**
 * The printed Profit & Loss face.
 *
 * The paper layout is fixed: line order, wording and note numbers never come
 * from the editable notes template. The figures, however, are the chart of
 * accounts: a heading that sums several accounts prints one line per account,
 * named exactly as the account is named in the CoA, and only the arithmetic
 * totals (Gross Profit, Operating Profit, Profit Before/After Tax, C/F) print
 * as a single line.
 *
 * The screen and every P&L export read this list, so a workbook cannot
 * disagree with the report it was printed from.
 */
import type { CustomReportHeadingResult, CustomReportRow } from "./customReportService.js";

export interface PlFaceLine {
  /** Heading whose value this line prints; omitted for captions/end lines. */
  headingId?: string;
  label: string;
  /** Printed note/reference number, right-aligned. */
  note?: string;
  /** 0 sits on the left margin, 1 prints under the section above it. */
  depth?: number;
  bold?: boolean;
  /** A caption line (Cost of Revenue, Operating Expenses) prints no figure. */
  noAmount?: boolean;
  value: number;
  side: "Dr" | "Cr" | "";
  /** Account rows behind the line, for "include account detail" exports. */
  rows: CustomReportRow[];
}

function flipped(side: "Dr" | "Cr" | ""): "Dr" | "Cr" | "" {
  if (side === "Dr") return "Cr";
  if (side === "Cr") return "Dr";
  return "";
}

/**
 * Resolve the fixed face onto the values from the default-template headings.
 * Each account heading already prints one line per CoA account; a subtotal
 * section is split the same way, so no renamed bucket survives on the face.
 */
export function resolvePlFace(
  headings: readonly CustomReportHeadingResult[],
): PlFaceLine[] {
  const byId = new Map(headings.map((heading) => [heading.id, heading]));
  const lines: PlFaceLine[] = [];
  const add = (line: Partial<PlFaceLine> & { label: string }): void => {
    lines.push({ value: 0, side: "", rows: [], ...line });
  };

  /** One line per CoA account behind a heading (subtotals walk their parts). */
  const expand = (
    headingId: string,
    sign: 1 | -1,
    depth: number,
    hideNote: boolean,
  ): void => {
    const heading = byId.get(headingId);
    if (!heading) return;
    if (heading.kind === "subtotal") {
      for (const part of heading.parts) {
        expand(part.headingId, (part.sign * sign) as 1 | -1, depth, hideNote);
      }
      return;
    }
    for (const row of heading.rows) {
      if (row.value === 0) continue;
      add({
        headingId: heading.id,
        label: row.name,
        ...(!hideNote && heading.note ? { note: heading.note } : {}),
        depth,
        value: sign === 1 ? row.value : -row.value,
        side: sign === 1 ? row.side : flipped(row.side),
        rows: sign === 1 ? [row] : [...heading.rows],
      });
    }
  };

  /** A section caption with its accounts divided out underneath it. */
  const section = (
    headingId: string,
    caption: string,
    note: string | undefined,
    depth: number,
  ): void => {
    const heading = byId.get(headingId);
    if (!heading) return;
    add({
      headingId,
      label: caption,
      ...(note ? { note } : {}),
      depth,
      noAmount: true,
      value: heading.value,
      side: heading.side,
    });
    const before = lines.length;
    expand(headingId, 1, depth + 1, true);
    // An empty placeholder heading (no accounts picked) prints its own total.
    if (lines.length === before) {
      const captionLine = lines[lines.length - 1];
      if (captionLine) captionLine.noAmount = false;
    }
  };

  const total = (headingId: string, label: string): void => {
    const heading = byId.get(headingId);
    if (!heading) return;
    add({ headingId, label, bold: true, value: heading.value, side: heading.side });
  };

  // Sales: the chart's revenue accounts, each on its own line (note 20).
  const grossProfit = byId.get("gross-profit");
  const revenueIds = (grossProfit?.parts ?? [])
    .filter((part) => part.sign === 1 && byId.get(part.headingId)?.kind === "accounts")
    .map((part) => part.headingId);
  for (const id of revenueIds) expand(id, 1, 0, false);

  section("cost-of-sales", "Cost of Sales", "21", 0);
  total("gross-profit", "Gross Profit/(Loss)");

  add({ label: "Operating Expenses", noAmount: true });
  section("administrative-expenses", "Administrative Expenses", "22", 1);
  section("selling-distribution-expenses", "Selling & Distribution", "23", 1);
  total("operating-profit", "Operating Profit/(Loss)");

  section("other-income", "Other Income", "24", 0);
  section("financial-charges", "Financial Charges", "25", 0);
  section("others", "Others", "26", 0);
  total("profit-before-tax", "Profit/(Loss) Before Taxation");

  section("taxation-current", "Taxation (Current)", "27", 1);
  total("profit-after-tax", "Profit/(Loss) After Taxation");

  section("prior-year-adjustment", "Prior Year Adjustment", "28", 1);
  {
    const heading = byId.get("accumulated-profit-bf");
    if (heading) {
      add({
        headingId: heading.id,
        label: "Acc. Profit/(Loss) B/F (y/opening)",
        note: "29",
        depth: 1,
        value: heading.value,
        side: heading.side,
      });
    }
  }
  total("profit-cf", "Profit/(Loss) C/F to B/Sheet");

  return lines;
}
