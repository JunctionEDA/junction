// configurations.tsx — the assembly's own Configurations panel: its configuration inputs (lists and checkboxes,
// as in a part studio: mechanical document/configurations.ts), each input's table, and the configuration in
// view.  A table's columns drive what an assembly has: whether an instance is suppressed, which configuration of
// its part an instance uses ("Size=Large"), and a number of a mate (an offset, a limit).  format.ts
// configuredAssembly applies them; the editor shows the configuration in view (AssemblyEditor.setConfiguration),
// kept in this browser only.  The tables are the part studio's (mechanical panels/configurations.tsx ConfigTables).
import type { Json } from "../../../shared/itemdoc/itemdoc";
import { choiceLabel, configInputsOf, parseChoice, type ConfigChoice, type ConfigColumn } from "../../mechanical/api";
import { ConfigTables, type ListOption } from "../../mechanical/api-ui";
import { instancesOf, matesOf } from "../document/format";
import { mateDef, type AssemblyEditor } from "../ui/assembly";
import { useAssembly } from "../ui/parts";

function Configurations({ a }: { a: AssemblyEditor }) {
  useAssembly(a, (s) => s.instances);
  useAssembly(a, (s) => s.mates);
  const choice = useAssembly(a, (s) => s.configuration);
  const canEdit = useAssembly(a, (s) => s.canEdit);
  const doc = a.doc;
  if (!doc) return null;
  const instances = instancesOf(doc), mates = matesOf(doc);
  const studioOf = (instance: string) => { const i = instances.find((x) => x.id === instance); return i && i.source.kind !== "board" && i.source.kind !== "file" ? (a.sources.handle(i.source.kind, i.source.docId) as { doc?: () => import("../../../shared/itemdoc/itemdoc").ItemDoc | null } | null)?.doc?.() || null : null; };
  const label = (c: ConfigColumn): string => {
    if (c.target === "suppress") return `${instances.find((i) => i.id === c.instance)?.name || "?"} suppressed`;
    if (c.target === "configuration") return `${instances.find((i) => i.id === c.instance)?.name || "?"} configuration`;
    if (c.target === "mate") { const m = mates.find((x) => x.id === c.mate); return `${m ? m.name : "?"} · ${(m && mateDef(m.mateType)?.schema.find((f) => f.key === c.key)?.label) || c.key}`; }
    return c.target;
  };
  const targets = (taken: readonly ConfigColumn[]): ListOption[] => {
    const out: ListOption[] = [];
    const has = (t: ConfigColumn) => taken.some((c) => c.target === t.target && (c as { instance?: string }).instance === (t as { instance?: string }).instance && (c as { mate?: string }).mate === (t as { mate?: string }).mate && (c as { key?: string }).key === (t as { key?: string }).key);
    const add = (group: string, text: string, t: ConfigColumn, hint: string) => out.push({ value: JSON.stringify(t), label: text, group, hint: has(t) ? "Already a column of this table" : hint, disabled: has(t) });
    for (const i of instances) {
      add(i.name, "Suppressed", { target: "suppress", instance: i.id }, "true or false");
      if (i.source.kind === "part" || i.source.kind === "assembly") add(i.name, "Configuration", { target: "configuration", instance: i.id }, "a configuration of its source, as Size=Large");
    }
    for (const m of mates) for (const f of mateDef(m.mateType)?.schema || []) if (f.kind === "number") add(m.name, f.label, { target: "mate", mate: m.id, key: f.key }, f.unit === "deg" ? "degrees" : "millimetres");
    return out;
  };
  const cellText = (c: ConfigColumn, v: Json | undefined): string => {
    if (c.target !== "configuration") return v === undefined || v === null ? "" : String(v);
    if (!v || typeof v !== "object" || Array.isArray(v)) return "";
    const src = studioOf((c as { instance: string }).instance);
    return src ? choiceLabel(src, v) || "default" : Object.entries(v).map(([k, x]) => `${k}=${String(x)}`).join(", ");
  };
  const parseCell = (c: ConfigColumn, text: string): { value: Json | undefined } | { error: string } => {
    const t = text.trim();
    if (c.target === "configuration") {
      if (!t || /^default$/i.test(t)) return { value: undefined };
      const src = studioOf((c as { instance: string }).instance);
      if (!src) return { error: "That part has not been read yet. Try again in a moment." };
      if (!configInputsOf(src).length) return { error: "That part has no configurations." };
      const r = parseChoice(src, t);
      return r.errors.length ? { error: r.errors.join(" ") } : { value: r.choice as Json };
    }
    if (!t) return { value: undefined };
    if (t === "true" || t === "false") return { value: t === "true" };
    const n = Number(t);
    return Number.isFinite(n) ? { value: n } : { error: `“${t}” is not a number.` };
  };
  return <ConfigTables host={{
    doc, canEdit, commit: (c) => { a.commit(c); }, toast: (t) => a.host.toast(t, 5000), choice, setChoice: (c: ConfigChoice | null) => a.setConfiguration(c),
    targets, label, cellText, parseCell, numbers: false,
    empty: "No configurations. Add a list or a checkbox to make variants of this assembly: parts suppressed, parts in another size, mates at another offset.",
  }} />;
}

export function openConfigurations(a: AssemblyEditor): void { a.showPanel({ id: "configurations", title: "Configurations", side: "right", render: (x) => <Configurations a={x} /> }); }
