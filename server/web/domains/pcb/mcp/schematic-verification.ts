// Run the same checks and draw the same views for an applied edit and a requested sheet inspection.
// These read the current editor, never a proposed or partially staged drawing.
import { K, runChecks, ToolError } from "../ai/design";
import { localLabelIssues } from "../ai/labels";
import { checkLayout, isDivider, pageAreas, passiveFieldShifts, type LayoutInput } from "../ai/layout";
import { renderPicture } from "./picture";
import type { DocEntry } from "./session";

type Point = [number, number];
type Box = [number, number, number, number];
type Detail = { area: Box; ref?: string };
type InspectionView = { document: string; kind: "sheet" | "section" | "detail"; area?: Box; section?: number; title?: string; ref?: string };
type Section = { title: string; box: Box; parts: string[] };
type SectionIssue = { title: string; box: Box; issue: string };
type Layout = {
  document: string; count: number; overlaps: unknown[]; by_kind: Record<string, number>; sections: Section[]; extent: Box | null;
  section_checks: { ready: boolean; errors: SectionIssue[]; warnings: SectionIssue[] };
};
type Finding = { id: string; ref?: string; at: Point };
const mm = (n: number) => Math.round(n * 1e4) / 1e4;
const grid = 1.27;
const longWire = 38.1;
const offGrid = (n: number) => Math.abs(n - Math.round(n / grid) * grid) > 0.0001;

/** Use the undo records, issued only after commit. A script can publish a sheet many times
 *  and can roll back all its edits. Empty inverses include items added and then removed. */
export function changedSheets(docs: DocEntry[], reply: { record?: unknown; records?: unknown[] }): DocEntry[] {
  const ids = new Set<string>();
  for (const raw of reply.records || [reply.record]) {
    const r = raw as { docId: string; undo?: { inverse?: unknown[] } } | undefined;
    if (r?.undo?.inverse?.length) ids.add(r.docId);
  }
  return docs.filter(d => d.docType === "kicad_sch" && ids.has(d.docId));
}

// Use local pin density rather than the number of parts alone. A large IC surrounded by a
// few small passives needs the close-up more than a row of resistors. Each score looks up
// a fixed set of neighboring cells, even on a sheet with thousands of components.
type Anchor = { x: number; y: number; ref?: string; pins: number; box?: Box };
function detailAreas(anchors: Anchor[], extent: Box | null): Detail[] {
  if (!anchors.length && extent) anchors.push({ x: (extent[0] + extent[2]) / 2, y: (extent[1] + extent[3]) / 2, pins: 0 });
  const cells = new Map<string, number>();
  const cell = (x: number, y: number) => Math.floor(x / 15) + "," + Math.floor(y / 15);
  for (const a of anchors) {
    const key = cell(a.x, a.y);
    cells.set(key, (cells.get(key) || 0) + Math.max(1, a.pins));
  }
  const ranked = anchors.map(a => {
    let score = a.pins;
    for (const dx of [-15, 0, 15]) for (const dy of [-15, 0, 15])
      score += cells.get(cell(a.x + dx, a.y + dy)) || 0;
    return { ...a, score };
  }).sort((a, b) => b.score - a.score || b.pins - a.pins || a.y - b.y || a.x - b.x);
  const details: Detail[] = [];
  for (const { x, y, box, ref } of ranked) {
    const w = box ? Math.max(22, Math.max(x - box[0], box[2] - x) + 8) : 22;
    const h = box ? Math.max(17, Math.max(y - box[1], box[3] - y) + 8) : 17;
    const area: Box = [mm(x - w), mm(y - h), mm(x + w), mm(y + h)];
    if (details.some(({ area: b }) => {
      const overlap = Math.max(0, Math.min(area[2], b[2]) - Math.max(area[0], b[0])) *
        Math.max(0, Math.min(area[3], b[3]) - Math.max(area[1], b[1]));
      return overlap > 0.25 * Math.min(4 * w * h, (b[2] - b[0]) * (b[3] - b[1]));
    })) continue;
    details.push({ ref, area });
    if (details.length === 3) break;
  }
  return details;
}

/** Send a page overview plus up to three zooms, within MCP's four-picture transport.
 *  Section order and numbering come from checkLayout and never depend on the findings limit. */
function inspectionViews(layout: Layout, details: Detail[], page: number) {
  const document = layout.document;
  const views: InspectionView[] = [];
  for (const [i, { title, box: [l, t, r, b] }] of layout.sections.entries()) {
    views.push({ document, kind: "section", section: i + 1, title,
      area: [mm(l - 2 * grid), mm(t - 2 * grid), mm(r + 2 * grid), mm(b + 2 * grid)] });
  }
  // A small section view already covers its IC at a useful scale. Retain a closer
  // zoom when the whole cell is substantially larger, or the part lies outside a cell.
  for (const { ref, area } of details) {
    const x = (area[0] + area[2]) / 2, y = (area[1] + area[3]) / 2;
    const span = Math.max(area[2] - area[0], area[3] - area[1]);
    if (layout.sections.some(({ box: [l, t, r, b] }) =>
      x >= l && x <= r && y >= t && y <= b && Math.max(r - l, b - t) < 1.5 * span)) continue;
    views.push({ document, kind: "detail", ref, area });
  }
  const pages = Math.max(1, Math.ceil(views.length / 3));
  if (!Number.isInteger(page) || page < 1 || page > pages)
    throw new ToolError(`verification_page must be a whole number from 1 to ${pages} for ${document}.`);
  const render_views: InspectionView[] = [{ document, kind: "sheet" }, ...views.slice((page - 1) * 3, page * 3)];
  return { verification_page: page, verification_pages: pages, render_views };
}

function formatting(doc: any, layout: Layout, limit: number) {
  const k = K(), s = (globalThis as any).CollabTools.sch._;
  const power: (Finding & { expected: Point; value: string })[] = [];
  const direction: (Finding & { value: string; expected: string })[] = [];
  const oversized: (Finding & { width_mm: number; height_mm: number; pins: number })[] = [];
  const notes: { at: Point; text: string; issue: string }[] = [];
  const passives = new Set<string>(), values = new Set<string>();
  const wires: (Finding & { end: Point; mm: number })[] = [];
  const stray: Finding[] = [], vertical: Finding[] = [], dividers: Finding[] = [];
  const headings: { title: string; box: Box; issues: string[] }[] = [];
  const review: { issue: string; box?: Box; ref?: string; title?: string }[] = [];
  const anchors: Anchor[] = [], texts = new Map<string, any[]>();
  const color = (node: any, r: number, g: number, b: number) => {
    const c = k.kid(node, "color");
    return c && +c[1] === r && +c[2] === g && +c[3] === b && +c[4] === 1;
  };
  const checkGrid = (id: string, x: number, y: number, ref?: string) => {
    if (offGrid(x) || offGrid(y)) stray.push({ id, ref, at: [x, y] });
  };
  for (const it of doc.items.values()) {
    const { id, ref, node } = it;
    if (it.kind === "wire") {
      const pts: Point[] = k.ptsOf(node);
      let length = 0;
      for (let i = 0; i < pts.length; i++) {
        const [x, y] = pts[i];
        checkGrid(id, x, y);
        if (i) length += Math.hypot(x - pts[i - 1][0], y - pts[i - 1][1]);
      }
      if (mm(length) > longWire) wires.push({ id, at: pts[0], end: pts[pts.length - 1], mm: mm(length) });
    } else if (it.kind === "symbol") {
      const [x, y] = k.atOf(node);
      const pins = s.symbolPins(doc, it);
      const strayPin = pins.find((p: any) => offGrid(p.x) || offGrid(p.y));
      if (strayPin) checkGrid(id, strayPin.x, strayPin.y, ref);
      if (!/^#/.test(ref || "")) {
        anchors.push({ ref, x, y, pins: pins.length, box: it.bbox });
        if (/^[RCL](?:\d|\?)/i.test(ref || "") && pins.length === 2) passives.add(id);
        if (it.value) values.add(it.value.trim().toLowerCase());
        // Flag generous bodies only when pin count also suggests unused space on that
        // axis. Large, densely pinned devices often need their full size.
        const b = s.bodyBox(doc, it), width = b[2] - b[0], height = b[3] - b[1];
        const edgePins = (side: string) => pins.filter((p: any) => p.side === side).length;
        const sparse = (span: number, n: number) => span > Math.max(32 * grid, (n + 4) * 2 * grid);
        if (sparse(width, Math.max(edgePins("top"), edgePins("bottom"))) ||
            sparse(height, Math.max(edgePins("left"), edgePins("right"))))
          oversized.push({ id, ref, at: [x, y], width_mm: mm(width), height_mm: mm(height), pins: pins.length });
      }
      const libId = it.lib || k.str(k.kid(node, "lib_id")?.[1]);
      if (pins.length === 1 && pins[0].type === "power_in" && !/(?:^|:)PWR_FLAG$/i.test(libId) && s.isPowerSymbol(doc, libId)) {
        // side is the connection side after rotation and mirroring. The artwork
        // extends in the opposite direction. Ground and negative rails face down.
        const pin = pins[0], down = pin.libRot === 270 || /^(?:[ADP]?GND|VSS|EARTH|0V$|-\d|VEE|V-|VNEG)/i.test(it.value || "");
        if (pin.side !== (down ? "top" : "bottom"))
          direction.push({ id, ref, value: it.value, at: [pin.x, pin.y], expected: down ? "down" : "up" });
      }
      // The placement tool is authoritative for the glyph, rotation, field visibility,
      // locked/manual exceptions and custom text sizes. This read never moves a field.
      const expected: Point | null = s.expectedPowerValue(doc, it);
      if (expected) {
        const value = k.kids(node, "property").find((p: any) => k.str(p[1]) === "Value");
        const [vx, vy, angle] = k.atOf(value);
        const justify = k.kid(k.kid(value, "effects") || [], "justify") || [];
        if (mm(vx) !== expected[0] || mm(vy) !== expected[1] || angle % 180 ||
            justify.some((v: string) => ["left", "right", "top", "bottom"].includes(v)))
          power.push({ id, ref, value: k.str(value[2]), at: [vx, vy], expected });
      }
    } else if (["label", "global_label", "hierarchical_label"].includes(it.kind)) {
      const [x, y, rot] = k.atOf(node);
      checkGrid(id, x, y);
      if (rot % 180) vertical.push({ id, at: [x, y] });
    } else if (isDivider(it)) {
      const stroke = k.kid(node, "stroke");
      if (k.num(k.kid(stroke, "width")?.[1]) !== 0.13 || !color(stroke, 159, 58, 51))
        dividers.push({ id, at: k.ptsOf(node)[0] });
    } else if (it.kind === "text") {
      const title = k.str(node[1]);
      if (!texts.has(title)) texts.set(title, []);
      texts.get(title)!.push(node);
    }
  }
  for (const { title, box, parts } of layout.sections) {
    if (!title && !parts.length) continue;
    const [l, t, r, b] = box;
    // sectionBoxes also finds ordinary rectangles. Treat the first note as a heading
    // only if it is prominent or centered in the strip above the section's parts.
    const heading = (texts.get(title) || []).find(node => {
      const [x, y] = k.atOf(node);
      if (x < l || x > r || y < t || y > b || y - t > 10.16) return false;
      const effects = k.kid(node, "effects"), font = effects && k.kid(effects, "font");
      return Math.abs(x - (l + r) / 2) <= 0.1 || (font && k.num(k.kid(font, "size")?.[2]) >= 2.54);
    });
    if (!heading) {
      review.push({ issue: "No clear heading above the parts", title, box });
      continue;
    }
    const effects = k.kid(heading, "effects"), font = effects && k.kid(effects, "font");
    const [x, , rotation] = k.atOf(heading), issues: string[] = [];
    const height = font && k.num(k.kid(font, "size")?.[2]);
    if (!(height >= 3 && height <= 4)) issues.push("Use 3 to 4 mm text");
    if (!font || k.str(k.kid(font, "bold")?.[1]) !== "yes") issues.push("Use bold text");
    if (!font || !color(font, 0, 0, 0)) issues.push("Use black text");
    if (rotation % 180 || Math.abs(x - (l + r) / 2) > 0.1 || (effects && k.kid(effects, "justify")))
      issues.push("Center the horizontal heading");
    if (issues.length) headings.push({ title, box, issues });
  }
  const grouped = new Set(layout.sections.flatMap(section => section.parts));
  for (const { ref } of anchors) {
    if (ref && !grouped.has(ref)) review.push({ ref, issue: "No section identified for this part" });
  }
  // Ask the same collision-aware placer used by cleanup. It returns moves on a local
  // copy of the boxes, never writes to the sheet and skips locked or fixed fields.
  const shifts = passives.size ? passiveFieldShifts(doc, { ids: passives }) : [];
  const passiveFields = shifts.filter(m => Math.max(Math.abs(m.dx), Math.abs(m.dy)) > 0.2)
    .map(m => ({ ref: doc.items.get(m.id)?.ref, ...m }));
  const titles = new Set(layout.sections.map(section => section.title));
  for (const [text, nodes] of texts) {
    const normalized = text.trim().toLowerCase();
    const issue = /^dc[\s\-/]*dc$/.test(normalized) ? "Generic topology label"
      : values.has(normalized) ? "Repeats a component value"
      : nodes.length > 1 && !titles.has(text) ? "Repeated note" : "";
    if (!issue) continue;
    const [x, y] = k.atOf(nodes[0]);
    notes.push({ at: [x, y], text: text.slice(0, 100), issue });
  }
  const rows = <T>(items: T[]) => ({ count: items.length, items: items.slice(0, limit) });
  const local = localLabelIssues(doc).map(({ run, ...finding }) => finding);
  return {
    ready: !local.length && !power.length && !direction.length && !passiveFields.length && !headings.length && !dividers.length,
    local_labels: { severity: "error", ...rows(local) },
    power_labels: { severity: "error", ...rows(power) },
    power_direction: { severity: "error", ...rows(direction) },
    passive_fields: { severity: "error", ...rows(passiveFields) },
    oversized_symbols: { severity: "warning", ...rows(oversized) },
    redundant_annotations: { severity: "warning", ...rows(notes) },
    divider_style: { severity: "error", expected: { width_mm: 0.13, rgb: [159, 58, 51] }, ...rows(dividers) },
    heading_style: { severity: "error", ...rows(headings) },
    section_review: { severity: "warning", ...rows(review) },
    long_wires: { severity: "warning", over_mm: longWire, ...rows(wires.sort((a, b) => b.mm - a.mm)) },
    off_grid: { severity: "warning", grid_mm: grid, ...rows(stray) },
    vertical_labels: { severity: "warning", ...rows(vertical) },
    dense_regions: detailAreas(anchors, layout.sections.length ? null : layout.extent)
  };
}

/** Run against the live sheet selected by withDocument. Verification includes ERC over
 *  the current hierarchy. Standalone check_layout keeps its original fields and options. */
export async function sheetReport(doc: any, input: LayoutInput, verify: boolean, page = 1) {
  const layout = await checkLayout(input) as Layout;
  const limit = Math.max(1, Math.min(200, input.limit || 40));
  const format = formatting(doc, layout, limit);
  const report = { ...layout, formatting: format, ...inspectionViews(layout, format.dense_regions, page) };
  if (!verify) return { ...report, erc: undefined, ready: undefined };
  const checks = await runChecks({}) as { errors: number; warnings: number; by_kind: unknown; warnings_by_kind: unknown; violations: { severity: string }[] };
  const { errors, warnings, by_kind, warnings_by_kind } = checks;
  // Keep warning samples even if there are enough errors to fill the first page.
  const violations = ["error", "warning"].flatMap(severity => checks.violations.filter(v => v.severity === severity).slice(0, limit));
  const erc = { errors, warnings, by_kind, warnings_by_kind, violations };
  return { ...report, erc, ready: errors === 0 && layout.count === 0 && format.ready && layout.section_checks.ready };
}

export function sheetPictures(doc: any, views: { area?: Box; document: string }[]): string[] {
  // The sheet frame can serve as an outer section border. Include it in a close-up
  // that reaches the edge, so all four sides are visible during inspection.
  const { area: page } = pageAreas(doc.page || [297, 210]);
  return views.map(({ area }) => {
    if (!area) return renderPicture(doc, {});
    const frame = area[0] <= page[0] || area[1] <= page[1] || area[2] >= page[2] || area[3] >= page[3];
    return renderPicture(doc, { bbox: area, margin: 0, frame });
  });
}
