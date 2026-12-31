// Search filters belong to an open dialog. "Show in Search" still sets the defaults shared
// with the desktop and MCP, and takes precedence over these choices.
import { placeMenu } from "../../../shared/menufit";
import { PART_SOURCES, VENDOR_IDS } from "./shown-sources";

const ASSEMBLY = ["basic", "preferred", "extended"];

export interface PartFilters {
  kicad: boolean;
  vendors: string[];
  assembly: string[];
}

export function defaultPartFilters(): PartFilters {
  return { kicad: true, vendors: [...VENDOR_IDS], assembly: [...ASSEMBLY] };
}

export function allAssemblyClasses(selected: readonly string[]): boolean {
  return ASSEMBLY.every((id) => selected.includes(id));
}

/** A bare LCSC number names one part. Hiding LCSC must not start unrelated vendor searches. */
export function selectedVendors(filters: PartFilters, hidden: ReadonlySet<string>, query = ""): string[] {
  const ids = filters.vendors.filter((id) => !hidden.has(id));
  return /^c\d+$/i.test(query.trim()) ? ids.filter((id) => id === "lcsc") : ids;
}

/** Keep unclassified parts only with no assembly restriction. Other suppliers have no JLCPCB class. */
export function matchesPart(filters: PartFilters, part: { vendor: string; assembly?: string }): boolean {
  return filters.vendors.includes(part.vendor) &&
    (part.vendor !== "lcsc" || allAssemblyClasses(filters.assembly) || filters.assembly.includes(part.assembly || ""));
}

interface Options {
  kicad?: boolean;
  hidden?: ReadonlySet<string>;
  configured?: readonly string[];
  loadConfigured?(): Promise<readonly string[]> | undefined;
  onChange(): void;
}

const CSS = `
.part-filters { position:fixed; inset:auto; margin:0; width:252px; max-width:calc(100vw - 8px); padding:10px;
  background:var(--panel); color:var(--ink); border:1px solid var(--line); border-radius:var(--r-3);
  box-shadow:var(--shadow); font:var(--fs-sm)/1.4 var(--font); overflow:auto; }
.part-filters::backdrop { background:transparent; }
.part-filters label { display:flex; align-items:center; gap:6px; min-height:var(--h-sm); cursor:pointer; }
.part-filters input[type=checkbox] { width:auto; flex:none; margin:0; }
.part-filters .unavailable, .part-filters fieldset:disabled label { color:var(--ink-3); cursor:default; }
.part-filters small { margin-left:auto; font-size:var(--fs-xs); }
.part-filters fieldset { padding:6px 0 0; margin:10px 0; min-width:0; border:0; border-top:1px solid var(--line); }
.part-filters legend { color:var(--ink-2); padding:0 6px 0 0; }
.part-filters .classes, .part-filters .actions { display:flex; align-items:center; justify-content:space-between; gap:6px; }
.part-filters .actions { border-top:1px solid var(--line); padding-top:8px; }
.part-filters .actions .ghost { margin-right:auto; }
`;

/** A single Apply starts the search, so changing several checkboxes never fires intermediate requests. */
export function partFilterControl(filters: PartFilters, opts: Options): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "btn sm part-filter-button";
  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-expanded", "false");
  let configured = opts.configured;
  const available = (id: string) => !opts.hidden?.has(id) && (id === "kicad" || !configured || configured.includes(id));
  function describe(): void {
    const sources = PART_SOURCES.filter((s) => (s.id !== "kicad" || opts.kicad) && available(s.id));
    const selected = sources.filter((s) => s.id === "kicad" ? filters.kicad : filters.vendors.includes(s.id));
    const limited = selected.some((s) => s.id === "lcsc") && !allAssemblyClasses(filters.assembly);
    const changed = selected.length !== sources.length || limited;
    button.classList.toggle("on", changed);
    button.textContent = "Filters ▾";
    button.title = selected.map((s) => limited && s.id === "lcsc" ? `LCSC (${filters.assembly.join(", ")})` : s.label).join(", ") || "Choose sources";
    button.setAttribute("aria-label", changed ? "Filters, " + button.title : "Filters");
  }
  describe();
  button.onclick = async () => {
    // The chooser can open without the vendor bundle. Only ask for keys once per dialog,
    // and leave search usable if the server cannot report them.
    if (!configured && opts.loadConfigured) {
      button.disabled = true;
      button.textContent = "Loading…";
      try { configured = await opts.loadConfigured(); } catch { /* search will report an unavailable vendor */ }
      if (!button.isConnected) return;
      button.disabled = false;
      describe();
    }
    const panel = document.createElement("dialog");
    panel.className = "part-filters";
    panel.dataset.popupOpen = "";
    panel.setAttribute("aria-label", "Part filters");
    panel.innerHTML = `<style>${CSS}</style>
      <div class="sources"></div>
      <fieldset><legend>LCSC assembly</legend><div class="classes"></div></fieldset>
      <div class="actions"><button type="button" class="btn sm ghost">Reset</button>
        <button type="button" class="btn sm cancel">Cancel</button><button type="button" class="btn sm primary">Apply</button></div>`;
    const sources = panel.querySelector(".sources")!;
    const field = panel.querySelector("fieldset")!;
    const classes = panel.querySelector(".classes")!;
    const apply = panel.querySelector<HTMLButtonElement>(".primary")!;
    function checkbox(parent: Element, id: string, text: string, checked: boolean, reason = ""): HTMLInputElement {
      const label = document.createElement("label"), input = document.createElement("input");
      input.type = "checkbox"; input.value = id; input.checked = checked && !reason; input.disabled = !!reason;
      label.append(input, text);
      if (reason) {
        const note = document.createElement("small"); note.textContent = reason;
        label.className = "unavailable"; label.append(note);
      }
      parent.append(label);
      return input;
    }
    const kicad = opts.kicad ? checkbox(sources, "kicad", "KiCad libraries", filters.kicad, available("kicad") ? "" : "Hidden") : null;
    const all = checkbox(sources, "all", "All vendors", false);
    const vendors = PART_SOURCES.filter((s) => s.id !== "kicad").map(({ id, label }) =>
      checkbox(sources, id, label, filters.vendors.includes(id), opts.hidden?.has(id) ? "Hidden" : !available(id) ? "Not configured" : ""));
    for (const v of vendors) v.parentElement!.style.paddingLeft = "18px";
    const enabled = vendors.filter((v) => !v.disabled);
    const assembly = ASSEMBLY.map((id) => checkbox(classes, id, id[0].toUpperCase() + id.slice(1), filters.assembly.includes(id)));
    function update(): void {
      all.disabled = !enabled.length;
      all.checked = !!enabled.length && enabled.every((v) => v.checked);
      all.indeterminate = !all.checked && enabled.some((v) => v.checked);
      field.disabled = !enabled.some((v) => v.value === "lcsc" && v.checked);
      apply.disabled = (!kicad?.checked && !enabled.some((v) => v.checked)) || (!field.disabled && !assembly.some((c) => c.checked));
    }
    all.onchange = () => { for (const v of enabled) v.checked = all.checked; };
    panel.onchange = update;
    panel.querySelector<HTMLButtonElement>(".ghost")!.onclick = () => {
      if (kicad && !kicad.disabled) kicad.checked = true;
      for (const c of [...enabled, ...assembly]) c.checked = true;
      update();
    };
    panel.querySelector<HTMLButtonElement>(".cancel")!.onclick = () => panel.close();
    apply.onclick = () => {
      if (kicad) filters.kicad = kicad.checked;
      // A hidden source can be restored later via Show in Search.
      filters.vendors = vendors.filter((v) => opts.hidden?.has(v.value) ? filters.vendors.includes(v.value) : v.checked).map((v) => v.value);
      if (!field.disabled) filters.assembly = assembly.filter((c) => c.checked).map((c) => c.value);
      panel.close();
      describe();
      opts.onChange();
    };
    panel.onclick = (ev) => {
      if (ev.target !== panel) return;
      const r = panel.getBoundingClientRect();
      if (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom) panel.close();
    };
    panel.onclose = () => { button.setAttribute("aria-expanded", "false"); panel.remove(); };
    panel.onkeydown = (ev) => {
      ev.stopPropagation();
      if (ev.key === "Enter" && ev.target instanceof HTMLInputElement) { ev.preventDefault(); apply.click(); }
    };
    update();
    button.setAttribute("aria-expanded", "true");
    (button.closest('[role="dialog"]') || button.parentElement!).append(panel);
    panel.showModal();
    const pos = placeMenu({ w: panel.offsetWidth, h: panel.offsetHeight }, { below: button.getBoundingClientRect() });
    panel.style.left = pos.left + "px"; panel.style.top = pos.top + "px"; panel.style.maxHeight = pos.maxHeight + "px";
  };
  return button;
}
