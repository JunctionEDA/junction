import { type PartFilters, defaultPartFilters } from "./part-filters";
import { hiddenSourcesNow, setSourceShown } from "./shown-sources";

// Source preferences are account-wide. Applying a second click against an
// earlier snapshot would undo the first, even if the chooser has been reopened.
let saving = Promise.resolve();

/** Two stable rows under the search field, shared by both library choosers. */
export function chooserFilters(filters: PartFilters, changed: () => void, error: (message: string) => void,
  collapsed: boolean, saveCollapsed: (value: boolean) => void) {
  const el = document.createElement("div");
  el.className = "klib-source-filters";
  const toggle = document.createElement("button"), summary = document.createElement("span");
  toggle.type = "button";
  toggle.textContent = "Filters";
  summary.className = "klib-source-summary";
  const controls = (caption: HTMLElement, description: string, names: string[]) => {
    const row = document.createElement("div");
    row.setAttribute("role", "group");
    row.setAttribute("aria-label", description);
    el.append(caption, row);
    return names.map(name => {
      const label = document.createElement("label"), input = document.createElement("input");
      input.type = "checkbox";
      input.value = name.toLowerCase();
      label.append(input, name);
      row.append(label);
      return input;
    });
  };
  const [kicad, ...vendors] = controls(toggle, "Search sources", ["KiCad", "LCSC", "DigiKey", "Mouser", "Farnell"]);
  const caption = document.createElement("span");
  caption.textContent = "LCSC";
  const classes = controls(caption, "LCSC assembly", defaultPartFilters().assembly.map(id => id[0].toUpperCase() + id.slice(1)));
  el.append(summary);
  function showRows() {
    toggle.setAttribute("aria-expanded", String(!collapsed));
    toggle.title = collapsed ? "Show filters" : "Hide filters";
    el.classList.toggle("collapsed", collapsed);
  }
  toggle.onclick = () => {
    collapsed = !collapsed;
    showRows();
    saveCollapsed(collapsed);
  };
  showRows();
  const pending = new Map<string, boolean>();
  let configured: readonly string[] | undefined;
  let requested = false;

  function sync() {
    const hidden = hiddenSourcesNow();
    for (const box of [kicad, ...vendors]) {
      const available = box === kicad || !configured || configured.includes(box.value);
      box.checked = available && (pending.get(box.value) ?? !hidden?.has(box.value));
      box.disabled = !available;
      box.parentElement!.title = available ? "" : "Not configured";
    }
    filters.kicad = kicad.checked;
    filters.vendors = vendors.filter(box => box.checked).map(box => box.value);
    const lastVendor = filters.vendors.length === 1;
    for (const box of vendors) {
      if (lastVendor && box.checked) {
        box.disabled = true;
        box.parentElement!.title = "Keep one vendor selected";
      }
    }
    for (const box of classes) {
      box.checked = filters.assembly.includes(box.value);
      box.disabled = !filters.vendors.includes("lcsc") || (box.checked && filters.assembly.length === 1);
    }
    const names = (boxes: HTMLInputElement[]) => boxes.filter(b => b.checked).map(b => b.parentElement!.textContent).join(", ");
    const limited = filters.vendors.includes("lcsc") && filters.assembly.length < classes.length;
    summary.textContent = names([kicad, ...vendors]) + (limited ? " · " + names(classes) : "");
    summary.title = summary.textContent;
  }
  for (const box of [kicad, ...vendors]) {
    box.onchange = () => {
      const id = box.value, checked = box.checked;
      pending.set(id, checked);
      sync();
      changed();
      saving = saving.then(async () => {
        let failure = "";
        try { await setSourceShown(id, checked); }
        catch (e) { failure = (e as Error).message || "Could not save search preferences."; }
        if (pending.get(id) === checked) pending.delete(id);
        if (!el.isConnected) return;
        sync();
        if (failure) { changed(); error(failure); }
      });
    };
  }
  for (const box of classes) {
    box.onchange = () => {
      filters.assembly = classes.filter(c => c.checked).map(c => c.value);
      sync();
      changed();
    };
  }
  sync();
  return {
    el, sync,
    configure(load?: () => Promise<string[]>) {
      if (requested || !load) return;
      requested = true;
      void load().then(ids => {
        if (!el.isConnected) return;
        configured = ids;
        sync();
        if (ids.length !== vendors.length) changed();
      }, () => { /* Search can still report a supplier error. */ });
    },
  };
}
