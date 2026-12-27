// AssemblyView.tsx — the assembly's frame, the part studio's and the board editor's (mechanical ui/DESIGN.md §1):
//
//   top toolbar (undo redo, view … search tools; Cancel / Accept while a mate is edited)              Toolbar.tsx
//   left bar (the panels: BOM, interference, mass, measure, section, animate, explode, history) │ left dock
//   (instances over mate features) │ viewport (dialogs, the view cube) │ right dock (the panels the tools open,
//   as tabs) │ right bar (insert, mates, connect, relations, pattern)
//   the bottom dock (a table: the bill of materials) │ message panel │ status bar
//
// The menus go to the menu bar (commands.ts assemblyMenus → shared/docmenus.ts).
import { useEffect, useRef, useState } from "react";
import { setDocMenus, type DocMenuProvider } from "../../../shared/docmenus";
import { Select } from "../../../shared/components/Select";
import { cx } from "../../../shared/util";
import { listView, type AssemblyEditor, type FormDefinition, type PanelDefinition } from "./assembly";
import { ExplodeBar, SectionBar } from "./Bars";
import { assemblyMenus, bindKeys } from "./commands";
import { InsertDialog } from "./InsertDialog";
import { InstanceList } from "./InstanceList";
import { MateDialog } from "./MateDialog";
import { MateList } from "./MateList";
import { CommandPalette, ContextMenu, Shortcuts } from "./Overlays";
import { useAssembly } from "./parts";
import { LeftToolbar, RightToolbar, TopToolbar } from "./Toolbar";
import { CadDock, MsgPanel, STATUS_CELL, TipHost, ViewCubeControl, type DockSlot, type MsgItem } from "../../mechanical/api-ui";
import { DialogShell, GRID_LABEL, GRID_ROW, PaneBox } from "../../mechanical/ui/DialogShell";

/** A tool's small form ("how many copies?"), in the Properties pane at the top of the right dock: never over the model. */
function FormPane({ assembly, form }: { assembly: AssemblyEditor; form: FormDefinition }) {
  const [values, setValues] = useState<{ [key: string]: string | boolean }>(() => Object.fromEntries(form.fields.map((f) => [f.key, f.kind === "boolean" ? !!f.value : String(f.value)])));
  const bad = form.fields.some((f) => f.kind === "number" && (String(values[f.key]).trim() === "" || !Number.isFinite(Number(values[f.key]))));
  const set = (key: string, v: string | boolean) => setValues({ ...values, [key]: v });
  const accept = () => { if (bad) return; assembly.ask(null); form.accept(Object.fromEntries(form.fields.map((f) => [f.key, f.kind === "number" ? Number(values[f.key]) : values[f.key]]))); };
  return (
    <DialogShell className="cad-dialog" iconId={form.iconId} name={form.title} attrs={{ "data-form": form.title }} onAccept={accept} onCancel={() => assembly.ask(null)}
      acceptLabel={form.acceptLabel || "Done"} acceptAttrs={{ "data-accept": true }} cancelAttrs={{ "data-cancel": true }}
      acceptTip={{ title: form.acceptLabel || "Done", shortcut: "Enter", why: bad ? "Type a number in every number field" : null }} cancelTip={{ title: "Cancel", shortcut: "Esc", hint: "Close and change nothing." }}>
      <PaneBox title="">
        {form.fields.map((f, i) => (
          f.kind === "boolean" ? (
            <label key={f.key} className={cx(GRID_ROW, "cursor-pointer")} title={f.hint}>
              <span />
              <span className="flex items-center gap-1.5 h-6 min-w-0"><input type="checkbox" className="m-0" checked={!!values[f.key]} data-param={f.key} aria-label={f.label} onChange={(ev) => set(f.key, ev.target.checked)} /><span className="truncate">{f.label}</span></span>
            </label>
          ) : (
            <label key={f.key} className={cx(GRID_ROW, "items-center")} title={f.hint}>
              <span className={GRID_LABEL}>{f.label}</span>
              {f.kind === "choice" ? <Select className="input h-6 min-h-0 py-0 px-1.5 text-sm w-full" value={String(values[f.key])} label={f.label} data={{ param: f.key }} options={f.options || []} onChange={(v) => set(f.key, v)} />
                : (
                  <span className="flex items-center gap-1.5 min-w-0">
                    <input autoFocus={i === 0} className={cx("input h-6 min-h-0 py-0 px-1.5 text-sm w-full", f.kind === "number" && "mono")} inputMode={f.kind === "number" ? "decimal" : undefined} value={String(values[f.key])} data-param={f.key} aria-label={f.label} onChange={(ev) => set(f.key, ev.target.value)} />
                    {f.unit ? <span className="text-ink-3 font-mono text-xs w-5 flex-none">{f.unit === "deg" ? "°" : f.unit}</span> : null}
                  </span>
                )}
            </label>
          )
        ))}
      </PaneBox>
      {form.note ? <p className="note m-0 text-xs">{form.note}</p> : null}
    </DialogShell>
  );
}

/** The tab in front of the right dock: the panel opened last, unless another tab was clicked since. */
let rightFront: string | null = null;

function useSlots(assembly: AssemblyEditor, panels: PanelDefinition[]): { right: DockSlot[]; bottom: DockSlot[] } {
  const [, redraw] = useState(0);
  const last = useRef<string[]>([]);
  const ids = panels.map((p) => p.id);
  const added = ids.find((id) => !last.current.includes(id));
  if (added) rightFront = added;
  last.current = ids;
  const pane = (p: PanelDefinition) => ({ id: p.id, title: p.title, shown: true, body: p.render(assembly), onClose: () => assembly.closePanel(p.id) });
  const right = panels.filter((p) => p.side !== "left" && p.side !== "bottom");
  const front = right.find((p) => p.id === rightFront) || right[right.length - 1];
  return {
    right: [...panels.filter((p) => p.side === "left").map(pane), { group: "right", panes: right.map(pane), front: front ? front.id : null, onFront: (id) => { rightFront = id; redraw((n) => n + 1); } }],
    bottom: panels.filter((p) => p.side === "bottom").map(pane),
  };
}

/** What is selected, in KiCad's message panel; with nothing selected, the assembly. */
function AssemblyMsgPanel({ assembly }: { assembly: AssemblyEditor }) {
  // an earlier version on screen: what is selected in its lists
  const s = useAssembly(assembly, listView);
  let items: MsgItem[];
  const name = (id: string) => s.instances.find((i) => i.id === id)?.name || s.mates.find((m) => m.id === id)?.name || "";
  if (s.mating) items = [{ title: s.mating.isNew ? "New mate" : "Editing", value: s.mating.name }, { title: "Type", value: s.mating.mateType }];
  else if (s.selection.length === 1) {
    const inst = s.instances.find((i) => i.id === s.selection[0]), mate = s.mates.find((m) => m.id === s.selection[0]);
    items = inst ? [{ title: "Instance", value: inst.name }, { title: "Type", value: String((inst.source as { kind?: string }).kind || "part") }, { title: "State", value: inst.suppressed ? "Suppressed" : inst.fixed ? "Fixed" : inst.hidden ? "Hidden" : "Free" }]
      : mate ? [{ title: "Mate", value: mate.name }, { title: "Type", value: String((mate as { mateType?: string }).mateType || "") }] : [{ title: "Selected", value: name(s.selection[0]) }];
  } else if (s.selection.length > 1) items = [{ title: "Selected", value: String(s.selection.length) }];
  else if (s.past) items = [{ title: "Version", value: s.past.label }, { title: "Instances", value: String(s.instances.length) }, { title: "Mates", value: String(s.mates.length) }, { title: "State", value: "Read-only" }];
  else items = [{ title: "Assembly", value: (assembly.host.doc.path.split("/").pop() || "").replace(/\.jasm$/, "") }, { title: "Instances", value: String(s.instances.length) }, { title: "Mates", value: String(s.mates.length) }, { title: "Freedoms", value: s.dof === null ? "" : String(s.dof) }];
  return <MsgPanel items={items} />;
}

function StatusNote({ assembly }: { assembly: AssemblyEditor }) {
  const s = useAssembly(assembly, (x) => x);
  let text: string, tone = "";
  if (!s.loaded) text = s.status.state === "error" ? s.status.text : "Opening the assembly…";
  else if (s.kernelFailure) { text = s.kernelFailure; tone = "err"; }
  else if (s.readout) text = s.readout;
  else if (s.picking) text = s.picking.prompt;
  else if (s.connecting) text = "Click a face, an edge or a point to put a mate connector there. Esc to stop.";
  else if (s.building) text = s.building === 1 ? "Building a part…" : `Building ${s.building} parts…`;
  else if (!s.instances.length) text = "An empty assembly. Insert parts to begin; right-drag turns the view, the wheel zooms.";
  else if (s.exploding) text = "An exploded view: select a part and drag an arrow to pull it further. The assembly itself does not move.";
  else {
    const trouble = (i: { state: string } | undefined) => !!i && (i.state === "conflict" || i.state === "error");
    const bad = s.mates.filter((m) => trouble(s.mateInfo[m.id])).length + s.relations.filter((r) => trouble(s.relationInfo[r.id])).length;
    if (bad) { text = `${bad} mate feature${bad === 1 ? " has" : "s have"} a problem: see the list`; tone = "err"; }
    else if (s.dof === null) text = `${s.instances.length} instances`;
    else if (s.dof === 0) text = "Fully held: nothing can move";
    else text = `${s.dof} freedom${s.dof === 1 ? "" : "s"} left: drag a part to move it`;
  }
  return (
    // KiCad's status bar (shared/components/StatusBar.tsx): the message, then mono cells
    <footer className="cad-status flex items-stretch h-6 min-w-0 overflow-hidden bg-bench border-t border-line text-xs font-mono font-normal leading-[normal] text-ink-2 tabular-nums select-none" aria-label="Assembly status">
      <span className={cx("cad-note sbmsg flex flex-1 items-center gap-1.5 px-2.5 min-w-0 overflow-hidden whitespace-nowrap font-sans", tone === "err" && "text-err")} role="status" data-status-note data-dof={s.dof ?? ""} data-building={s.building}>
        {s.building ? <span className="spinner flex-none" style={{ width: 10, height: 10 }} aria-hidden="true" /> : null}<span className="truncate">{text}</span>
      </span>
      <span className={STATUS_CELL}>{`${s.instances.length} instance${s.instances.length === 1 ? "" : "s"}`}</span>
      <span className={STATUS_CELL}>{`${s.mates.length} mate${s.mates.length === 1 ? "" : "s"}`}</span>
      <span className={cx(STATUS_CELL, "max-[900px]:hidden")} data-selected-count={s.selection.length}>{s.selection.length ? `${s.selection.length} selected` : "nothing selected"}</span>
      <span className={STATUS_CELL}>mm · deg</span>
      <span className={cx(STATUS_CELL, "font-sans min-w-[13ch]")}>{s.mating ? "Mate" : s.connecting ? "Mate connector" : s.exploding ? "Exploded view" : "Select item(s)"}</span>
      <span className={cx(STATUS_CELL, "px-0")}><button type="button" className="appearance-none m-0 border-0 bg-transparent h-full w-6 mono text-xs text-ink-2 cursor-default hover:bg-paper hover:text-ink" aria-label="Keyboard shortcuts" onClick={() => assembly.setUi({ help: true })}>?</button></span>
    </footer>
  );
}

export function AssemblyView({ assembly, canvasHost }: { assembly: AssemblyEditor; canvasHost: HTMLElement }) {
  const stage = useRef<HTMLDivElement>(null);
  useEffect(() => { stage.current?.prepend(canvasHost); return () => canvasHost.remove(); }, [canvasHost]);
  useEffect(() => { bindKeys(assembly); }, [assembly]);
  useEffect(() => {
    const provider: DocMenuProvider = { editorName: "assembly", menus: () => assemblyMenus(assembly) };
    setDocMenus(provider);
    return () => setDocMenus(null, provider);
  }, [assembly]);
  const panels = useAssembly(assembly, (s) => s.panels);
  const form = useAssembly(assembly, (s) => s.form);
  const { right, bottom } = useSlots(assembly, panels);
  const mating = useAssembly(assembly, (s) => !!s.mating);
  const pane = useAssembly(assembly, (s) => s.pane);
  // a mate's form, a tool's form (Fasten) and a tool's small question are the Properties pane at the top of the right
  // dock, as a feature's is in the part studio: never over the model
  const body = mating ? <MateDialog assembly={assembly} /> : pane ? <div className="contents" key={pane.id} data-tool-pane={pane.id}>{pane.render(assembly)}</div> : form ? <FormPane key={form.title} assembly={assembly} form={form} /> : null;
  const properties: DockSlot = { id: "properties", title: "Properties", shown: !!body, weight: 2, body };
  return (
    <div className="cad-root grid h-full min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)_auto_auto] text-ink" data-doc-kind="assembly"
      onKeyDown={(ev) => { const t = ev.target as HTMLElement; if (t === assembly.viewport.canvas || /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName) || t.isContentEditable) return; assembly.handleKey(ev.nativeEvent); }}>
      <TopToolbar assembly={assembly} />
      <div className="flex min-h-0 min-w-0">
        <LeftToolbar assembly={assembly} />
        <CadDock side="left" k="assembly" width={264} slots={[{ id: "tree", title: "Instances", shown: true, bare: true, body: <div className="flex flex-col flex-1 min-h-0 bg-bench"><InstanceList assembly={assembly} /><MateList assembly={assembly} /></div> }]} />
        <div className="flex flex-col flex-1 min-w-0 min-h-0">
          <div ref={stage} className="cad-stage relative flex-1 min-w-0 min-h-0 overflow-hidden">
            <InsertDialog assembly={assembly} />
            <ExplodeBar assembly={assembly} />
            <SectionBar assembly={assembly} />
            <ViewCubeControl viewport={assembly.viewport} fit={() => assembly.fit()} />
          </div>
          <CadDock side="bottom" k="assembly" slots={bottom} />
        </div>
        <CadDock side="right" k="assembly" width={300} slots={[properties, ...right]} />
        <RightToolbar assembly={assembly} />
      </div>
      <AssemblyMsgPanel assembly={assembly} />
      <StatusNote assembly={assembly} />
      <CommandPalette assembly={assembly} />
      <ContextMenu assembly={assembly} />
      <Shortcuts assembly={assembly} />
      <TipHost />
    </div>
  );
}
