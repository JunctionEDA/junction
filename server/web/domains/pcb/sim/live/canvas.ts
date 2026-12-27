// sim/live/canvas.ts — the schematic while Simulate is on: what the pointer is over (a wire, a pin, a part's body),
// the readout beside it (the net's voltage and the hovered segment's current at the plot cursor), the current
// arrows along every segment of the hovered net (the engine's wire currents, stroke width following |I|), the dashed
// outline of the parts whose model was estimated, and the clicks that add probes.  Drawn as an overlay hook
// (editor/overlays.ts) in KiCad's schematic colours, as op-overlay.ts draws the operating point.
import { E, isSch, requestRender } from "../../dialogs/editor";
import { overlayHooks, backgroundDark } from "../../editor/overlays";
import { currentInstance, netNamesOf, netsOfItems } from "../../editor/schnets";
import { pxPerMm, worldMm } from "../../editor/view";
import { schExtraColors } from "../../dialogs/color-themes";
import { convertToSpiceMarkup } from "../spice-netlist";
import { TRACE_COLORS } from "../plot";
import { addProbe, arrowWidth, distToSegment, estimateNote, flowDirection, formatReading, nextColor, pinSignal, stateLines, type Probe, type Reading, type StateLine } from "./live-logic";
import { statesOf } from "./states";
import { L, changed, type Hover } from "./state";
import { readSignal, refreshSegmentProbes } from "./run";
import type { WireSegment } from "./engine-api";

type SNode = unknown[];
interface KItem { id: string; kind: string; node: SNode; bbox?: [number, number, number, number] | null }
interface KApi { kids(n: unknown, k: string): SNode[]; str(v: unknown): string; ptsOf(n: unknown): number[][]; hitTest(d: unknown, x: number, y: number, tol: number): string | null; SCH: Record<string, string>; schTheme?: () => string; textWidth?(t: string, size: number, pen: number): number; drawStrokeText(ctx: CanvasRenderingContext2D, base: number[], spec: { x: number; y: number; text: string; size: number; rot?: number; h: string; v: string; pen: number }, color: string, minPen: number): void }
interface PinGeom { x: number; y: number; root: number[]; number: string; hidden?: boolean }
interface SchApi { _: { symbolPins(doc: unknown, it: KItem): PinGeom[]; bodyBox?(doc: unknown, it: KItem): [number, number, number, number] } }
const K = (): KApi | null => (window as unknown as { KiCadCanvas?: KApi }).KiCadCanvas || null;
const SCH = (): SchApi | null => { const s = (window as unknown as { CollabTools?: { sch?: SchApi } }).CollabTools?.sch; return s && s._ ? s : null; };
const doc = (): { items: Map<string, KItem> } | null => (E.kdoc as unknown as { items: Map<string, KItem> } | null);
const refOf = (k: KApi, it: KItem): string => { const p = k.kids(it.node, "property").find((q) => k.str(q[1]) === "Reference"); return p ? k.str(p[2]) : ""; };
const spiceNet = (name: string): string => convertToSpiceMarkup(name);
const isGround = (n: string): boolean => { const s = spiceNet(n).toLowerCase(); return s === "0" || s === "gnd"; };
const itemOf = (ref: string) => L.items.find((x) => x.ref === ref);

// ---------------------------------------------------------------- what is under the pointer
function hit(mm: [number, number], client: [number, number]): Hover | null {
  const k = K(), d = doc(), sch = SCH(); if (!k || !d) return null;
  const tol = Math.max(0.3, 5 / pxPerMm());
  // a pin: its line from the body to its connection point
  if (sch) {
    let best: Hover | null = null, bd = tol;
    for (const it of d.items.values()) {
      if (it.kind !== "symbol") continue;
      const ref = refOf(k, it); if (!ref || ref.startsWith("#")) continue;
      let pins: PinGeom[] = []; try { pins = sch._.symbolPins(E.kdoc, it); } catch { continue; }
      for (const p of pins) {
        if (p.hidden) continue;
        const dd = distToSegment(mm, [p.root[0], p.root[1]], [p.x, p.y]);
        if (dd < bd) { bd = dd; best = { kind: "pin", ref, pin: p.number, net: "", at: [p.x, p.y], client }; }
      }
    }
    if (best && best.kind === "pin") {
      const sym = Array.from(d.items.values()).find((it) => it.kind === "symbol" && refOf(k, it) === best!.ref);
      const e = sym ? netsOfItemPin(sym.id, best.pin) : ""; best.net = e;
      return best;
    }
  }
  // a wire segment
  let wire: KItem | null = null, wd = tol;
  for (const it of d.items.values()) {
    if (it.kind !== "wire") continue;
    const p = k.ptsOf(it.node); if (p.length < 2) continue;
    const dd = distToSegment(mm, [p[0][0], p[0][1]], [p[1][0], p[1][1]]); if (dd < wd) { wd = dd; wire = it; }
  }
  if (wire) { const e = netsOfItems([wire.id])[0]; if (e && !e.bus) return { kind: "wire", id: wire.id, net: e.name, at: mm, client }; }
  // a part's body
  const id = k.hitTest(E.kdoc, mm[0], mm[1], tol); const it = id ? d.items.get(id) : null;
  if (it && it.kind === "symbol") { const ref = refOf(k, it); if (ref && !ref.startsWith("#")) return { kind: "body", ref, id: it.id, at: mm, client }; }
  return null;
}
/** The net of a symbol pin on this sheet. */
function netsOfItemPin(id: string, pin: string): string { return netNamesOf(id, pin)[0] || ""; }

// ---------------------------------------------------------------- readings
export function netVoltage(net: string): Reading | null {
  if (!net) return null;
  if (isGround(net)) return { value: 0 };
  const sn = spiceNet(net), n = L.circuit.nets.find((x) => x.toLowerCase() === sn.toLowerCase()) || sn;
  return readSignal(`V(${n})`);
}
export function pinCurrent(ref: string, pin: string): Reading | null {
  const ps = pinSignal(itemOf(ref), pin); if (!ps) return null;
  const r = readSignal(ps.signal); return r ? { ...r, value: r.value * ps.sign } : null;
}
export function partPower(ref: string): Reading | null { const it = itemOf(ref); return it ? readSignal(`P(${it.name})`) : null; }
const segNetMatch = (s: WireSegment, net: string): boolean => s.net === net || spiceNet(s.net).toLowerCase() === spiceNet(net).toLowerCase();
/** The hovered net's segments: by the engine's net name, or by the wires of this sheet on that net. */
function segmentsOf(net: string): WireSegment[] {
  if (!L.segments) return [];
  const d = doc(); const wires = d ? Array.from(d.items.values()).filter((it) => it.kind === "wire").map((it) => it.id) : [];
  const nets = netsOfItems(wires), mine = new Set(wires.filter((_, i) => nets[i] && nets[i]!.name === net));
  return L.segments.filter((s) => mine.has(s.uuid) || (!!s.net && segNetMatch(s, net)));
}

/** The run's voltage of a net at the cursor, for the engine to mark the state the circuit is in (DC-like runs only). */
function measuredOf(net: string): number | null {
  if (!L.plot || L.ranType === "AC" || L.ranType === "NOISE" || L.ranType === "FFT") return null;
  const r = netVoltage(net); return r && Number.isFinite(r.value) ? r.value : null;
}
/** The states of a net for a readout or a probe row: lines, how many more, or why there are none. */
export function netStateLines(net: string, max = 6): { lines: StateLine[]; more: number; wait?: boolean; error?: string } | null {
  const inst = currentInstance();
  const e = statesOf(net, /:/.test(net) && !net.startsWith("/") ? null : measuredOf(net), inst ? inst.human : "/");
  if (!e) return null;
  if ("pending" in e) return { lines: [], more: 0, wait: true };
  if ("error" in e) return { lines: [], more: 0, error: e.error };
  return stateLines(e.answer.states, max);
}

/** The readout's lines for what the pointer is over (null: nothing to say). */
export function readoutLines(h: Hover): { lines: string[]; note: string } {
  const est = h.kind !== "wire" ? L.estimates.get(h.ref) : undefined, e = !!est;
  const lines: string[] = []; let note = est ? estimateNote(est.source) : "";
  if (!L.plot) return { lines: [h.kind === "wire" ? h.net : h.kind === "pin" ? `${h.ref}:${h.pin}` : h.ref], note: "Run an analysis to see values here" };
  if (h.kind === "wire") {
    lines.push(`V(${h.net}) ${formatReading(netVoltage(h.net), "V")}`);
    const seg = L.segments ? L.segments.find((s) => s.uuid === h.id) : undefined;
    if (seg) { const f = flowDirection(seg); lines.push(`I ${formatReading({ value: Math.abs(seg.current) }, "A")} ${f ? arrowGlyph(f) : ""}`.trim()); }
    else if (L.engine === false) note = "Wire currents need the schematic engine";
  } else if (h.kind === "pin") {
    lines.push(`I(${h.ref}:${h.pin}) ${formatReading(pinCurrent(h.ref, h.pin), "A", e)} into the pin`);
    if (h.net) lines.push(`V(${h.net}) ${formatReading(netVoltage(h.net), "V")}`);
  } else {
    lines.push(`P(${h.ref}) ${formatReading(partPower(h.ref), "W", e)}`);
  }
  return { lines, note };
}
/** An arrow character for a direction on screen (Y down). */
function arrowGlyph(d: [number, number]): string {
  const a = Math.atan2(d[1], d[0]) * 180 / Math.PI;
  const g = ["→", "↘", "↓", "↙", "←", "↖", "↑", "↗"]; return g[((Math.round(a / 45) % 8) + 8) % 8];
}

// ---------------------------------------------------------------- the readout
let tip: HTMLDivElement | null = null;
function showTip(h: Hover | null): void {
  if (!h) { if (tip) tip.hidden = true; return; }
  if (!tip) { tip = document.createElement("div"); tip.className = "simlive-tip"; tip.id = "simLiveTip"; document.body.appendChild(tip); }
  const { lines, note } = readoutLines(h);
  tip.replaceChildren();
  for (const l of lines) { const r = document.createElement("div"); r.className = "v"; r.textContent = l; tip.appendChild(r); }
  if (note) { const r = document.createElement("div"); r.className = "n"; r.textContent = note; tip.appendChild(r); }
  // the states the net can be in (the engine's net_states), under the values
  const net = h.kind === "wire" ? h.net : h.kind === "pin" ? (h.net || `${h.ref}:${h.pin}`) : "";
  const st = net ? netStateLines(net) : null;
  if (st && (st.lines.length || st.wait || st.error)) {
    const box = document.createElement("div"); box.className = "st";
    const head = document.createElement("div"); head.className = "n"; head.textContent = st.wait ? "Possible states..." : st.error ? st.error : "Possible states"; box.appendChild(head);
    for (const l of st.lines) {
      const row = document.createElement("div"); row.className = "sr" + (l.now ? " now" : "");
      const a = document.createElement("span"); a.className = "sn"; a.textContent = l.name + (l.now ? " (now)" : "");
      const b = document.createElement("span"); b.className = "sv"; b.textContent = l.value;
      const c = document.createElement("span"); c.className = "sx"; c.textContent = l.reads;
      row.append(a, b, c); box.appendChild(row);
    }
    if (st.more) { const m = document.createElement("div"); m.className = "n"; m.textContent = `${st.more} more: click the net and open it in the probe list`; box.appendChild(m); }
    tip.appendChild(box);
  }
  tip.hidden = false;
  const x = Math.min(h.client[0] + 16, window.innerWidth - tip.offsetWidth - 8), y = Math.min(h.client[1] + 18, window.innerHeight - tip.offsetHeight - 8);
  tip.style.left = x + "px"; tip.style.top = y + "px";
}
export function refreshTip(): void { showTip(L.on ? L.hover : null); }

// ---------------------------------------------------------------- the overlay
function draw(ctx: CanvasRenderingContext2D): void {
  if (!L.on || !isSch()) return;
  const k = K(), d = doc(); if (!k || !d) return;
  const m = ctx.getTransform(), s = Math.abs(m.a) || 1, px = 1 / s;   // one device pixel in mm
  const dark = backgroundDark(k.SCH.bg || "#FFFFFF");
  const ex = schExtraColors(k.schTheme ? k.schTheme() : "default");
  const colI = dark ? "#FF6060" : ex.opCurrent || "#C00000";
  ctx.save();
  // the parts whose model was estimated: a small dashed outline
  const sch = SCH();
  if (L.estimates.size) {
    ctx.strokeStyle = k.SCH.notes || "#0000C2"; ctx.lineWidth = px; ctx.setLineDash([4 * px, 3 * px]);
    for (const it of d.items.values()) {
      if (it.kind !== "symbol" || !L.estimates.has(refOf(k, it))) continue;
      let b: [number, number, number, number] | null = null;
      try { b = sch && sch._.bodyBox ? sch._.bodyBox(E.kdoc, it) : null; } catch { b = null; }
      b = b || it.bbox || null; if (!b) continue;
      const pad = 0.6; ctx.strokeRect(b[0] - pad, b[1] - pad, b[2] - b[0] + 2 * pad, b[3] - b[1] + 2 * pad);
    }
    ctx.setLineDash([]);
  }
  // the hovered net's wire currents: each segment's arrow, its stroke following |I|
  const h = L.hover, net = h && h.kind !== "body" ? h.net : "";
  if (net && L.segments && L.plot) {
    const segs = segmentsOf(net), max = Math.max(0, ...segs.map((q) => Math.abs(q.current)));
    const size = Math.max(0.9, 11 * px), pen = size / 6;
    for (const sg of segs) {
      const w = (arrowWidth(sg.current, max) / 1.5) * px * (window.devicePixelRatio || 1);   // 0.5 to 2 screen pixels
      ctx.strokeStyle = colI; ctx.fillStyle = colI; ctx.lineWidth = w;
      ctx.beginPath(); ctx.moveTo(sg.start[0], sg.start[1]); ctx.lineTo(sg.end[0], sg.end[1]); ctx.stroke();
      const f = flowDirection(sg); if (!f) continue;
      const mx = (sg.start[0] + sg.end[0]) / 2, my = (sg.start[1] + sg.end[1]) / 2, a = Math.max(0.5, 7 * px * (window.devicePixelRatio || 1));
      const nx = -f[1], ny = f[0];
      ctx.beginPath(); ctx.moveTo(mx + f[0] * a, my + f[1] * a); ctx.lineTo(mx - f[0] * a * 0.6 + nx * a * 0.6, my - f[1] * a * 0.6 + ny * a * 0.6);
      ctx.lineTo(mx - f[0] * a * 0.6 - nx * a * 0.6, my - f[1] * a * 0.6 - ny * a * 0.6); ctx.closePath(); ctx.fill();
      const text = formatReading({ value: Math.abs(sg.current) }, "A");
      const vertical = Math.abs(sg.end[0] - sg.start[0]) < 1e-6, off = size * 0.9;
      try {
        k.drawStrokeText(ctx, [m.a, 0, 0, m.d, m.e, m.f], vertical ? { x: mx + off, y: my, text, size, rot: 0, h: "left", v: "center", pen }
          : { x: mx, y: my - off, text, size, rot: 0, h: "center", v: "bottom", pen }, colI, px);
      } catch { /* no stroke font yet */ }
    }
  }
  ctx.restore();
}

// ---------------------------------------------------------------- the pointer
const onStage = (ev: Event): boolean => { const st = document.getElementById("stage"), t = ev.target as Node | null; return !!st && !!t && st.contains(t); };
let swallowUntilUp = false;
const SWALLOW = ["mousedown", "mouseup", "click", "dblclick", "pointerup"];
function swallow(ev: Event): void { if (swallowUntilUp && onStage(ev)) { ev.preventDefault(); ev.stopPropagation(); } }
function mmOf(ev: { clientX: number; clientY: number }): [number, number] | null { try { return worldMm(ev); } catch { return null; } }
let moveRaf = 0, lastMove: PointerEvent | null = null;
function onMove(ev: PointerEvent): void {
  if (!L.on || !isSch()) return;
  if (!onStage(ev) || ev.buttons) { if (L.hover) { L.hover = null; showTip(null); requestRender(); } return; }
  lastMove = ev; if (moveRaf) return;
  moveRaf = requestAnimationFrame(() => {
    moveRaf = 0; const e = lastMove; if (!e) return;
    const mm = mmOf(e); const hv = mm ? hit(mm, [e.clientX, e.clientY]) : null;
    const same = !!hv && !!L.hover && hv.kind === L.hover.kind && (hv.kind === "wire" ? hv.id === (L.hover as { id?: string }).id : hv.kind === "pin" ? hv.ref + hv.pin === (L.hover as { ref: string; pin?: string }).ref + ((L.hover as { pin?: string }).pin || "") : hv.ref === (L.hover as { ref: string }).ref);
    L.hover = hv; showTip(hv);
    if (!same) requestRender();
  });
}
function onDown(ev: PointerEvent): void {
  swallowUntilUp = false;
  if (!L.on || !isSch() || ev.button !== 0 || !onStage(ev)) return;
  const mm = mmOf(ev); const hv = mm ? hit(mm, [ev.clientX, ev.clientY]) : null; if (!hv) return;
  ev.preventDefault(); ev.stopPropagation(); swallowUntilUp = true;
  probeFor(hv, ev.altKey || ev.shiftKey);
}
function onUpLate(): void { setTimeout(() => { swallowUntilUp = false; }, 0); }

/** A click's probe: a wire's net voltage (Alt / Shift: that segment's current), a pin's current, a part's power. */
export function probeFor(h: Hover, segment: boolean): void {
  const used = L.probes.map((p) => p.color);
  let p: Probe | null = null;
  if (h.kind === "wire") {
    if (segment) {
      if (L.engine === false) { L.status = "Wire-segment currents need the schematic engine, which this build lacks."; changed(); return; }
      p = { signal: `W(${h.id})`, label: `I(${h.net} segment)`, kind: "W", color: nextColor(used, TRACE_COLORS) };
    } else {
      if (isGround(h.net)) { L.status = "Ground is 0 V by definition."; changed(); return; }
      const sn = spiceNet(h.net), n = L.circuit.nets.find((x) => x.toLowerCase() === sn.toLowerCase()) || sn;
      p = { signal: `V(${n})`, label: `V(${h.net})`, kind: "V", color: nextColor(used, TRACE_COLORS) };
    }
  } else if (h.kind === "pin") {
    const ps = pinSignal(itemOf(h.ref), h.pin);
    if (!ps) { L.status = `${h.ref} has no current to plot (no SPICE model${L.estimate ? "" : "; try Estimate missing models"}).`; changed(); return; }
    p = { signal: ps.signal, sign: ps.sign, label: `I(${h.ref}:${h.pin})`, kind: "I", color: nextColor(used, TRACE_COLORS), estimated: L.estimates.has(h.ref) };
  } else {
    const it = itemOf(h.ref);
    if (!it) { L.status = `${h.ref} is not in the simulation.`; changed(); return; }
    p = { signal: `P(${it.name})`, label: `P(${h.ref})`, kind: "P", color: nextColor(used, TRACE_COLORS), estimated: L.estimates.has(h.ref) };
  }
  const r = addProbe(L.probes, p); L.probes = r.list;
  if (r.added && p.kind === "W") void refreshSegmentProbes();
  changed();
}

let installed = false;
export function installCanvas(): void {
  if (installed) return; installed = true;
  overlayHooks.push(draw);
  window.addEventListener("pointermove", onMove, true);
  window.addEventListener("pointerdown", onDown, true);
  window.addEventListener("pointerup", onUpLate, true);
  for (const t of SWALLOW) window.addEventListener(t, swallow, true);
  window.addEventListener("pointerleave", () => { L.hover = null; showTip(null); }, true);
}
export function clearHover(): void { L.hover = null; showTip(null); requestRender(); }
