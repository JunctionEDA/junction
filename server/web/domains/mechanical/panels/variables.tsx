// The Variables panel: the part studio's variables (name = expression) and their values.  Any number field of
// a feature dialog takes an expression that uses them (document/variables.ts).  An edit is committed when the
// field is left or Enter is pressed, as one undoable change that also brings the features' numbers and the
// sketches' dimensions up to date.
//
// Under them, the PROJECT's variables (document/project-variables.ts): defined once in the project's own
// document and usable in every part studio of it.  A variable of this part studio with the same name hides the
// project's here: its row is marked (data-hides-project, "local" and a tooltip), and the project's row is dimmed
// with its name struck through.  Editing one changes it for everybody and rebuilds every open part studio.
import { useState, useSyncExternalStore } from "react";
import { cx } from "../../../shared/util";
import { definePanel } from "../core/tool";
import { subscribeViewConfiguration } from "../document/live";
import { commitProject, deleteProjectVariable, projectAvailable, projectItems, setProjectVariable } from "../document/project-variables";
import { addVariable, deleteVariable, freeName, localVariablesOf, nameProblem, usersOf, variableValues, variablesOf, type VariableItem } from "../document/variables";
import { useStudio } from "../ui/hooks";
import { tipHandlers } from "../ui/Tip";
import { changeVariable } from "../ui/ParametersTable";
import type { PartStudio } from "../ui/studio";
import { CloseMark } from "../../../shared/components/Icon";
import { CELL_INPUT, EmptyLine, PaneActions, PaneBody, PropGroup } from "./_grid";

const fmt = (v: number) => String(Math.round(v * 1e6) / 1e6);

const DEL_BTN = "appearance-none bg-transparent border border-transparent m-0 p-0 ml-0.5 flex-none grid place-items-center w-[18px] h-[18px] text-ink-3 cursor-pointer opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:border-accent hover:bg-tb-hover hover:text-ink disabled:hidden";
const HIDES_TIP = (name: string) => `Hides the project variable ${name}: this part studio uses its own value, and the project's is unused here.`;

/**
 * A project variable, in the same grid as this part studio's own: its name and expression are the project's,
 * and committing writes to the project's own document.  One that a variable of this part studio hides
 * (`shadowed`) is dimmed with its name struck through, and says so.
 */
function ProjectRow({ studio, v, value, error, canEdit }: { studio: PartStudio; v: VariableItem; value: number | undefined; error: string | undefined; canEdit: boolean }) {
  const [name, setName] = useState<string | null>(null);
  const [expr, setExpr] = useState<string | null>(null);
  const commit = () => {
    const rename = name !== null && name.trim() && name.trim() !== v.name ? name.trim() : undefined, text = expr !== null && expr.trim() && expr !== v.expr ? expr.trim() : undefined;
    setName(null); setExpr(null);
    if (rename === undefined && text === undefined) return;
    const r = setProjectVariable(projectItems(), v.name, { expr: text, rename });
    if (!r.ok) { studio.host.toast(r.error, 5000); return; }
    commitProject(r.changes);
  };
  const keys = (ev: React.KeyboardEvent<HTMLInputElement>) => { if (ev.key === "Enter") { ev.preventDefault(); (ev.target as HTMLInputElement).blur(); } else if (ev.key === "Escape") { setName(null); setExpr(null); (ev.target as HTMLInputElement).blur(); } };
  const hidden = !!v.shadowed;
  const tip = error || (hidden ? `Hidden here by this part studio’s own ${v.name}: features here use that one. Other part studios of the project use this one.` : undefined);
  return (
    <div role="listitem" data-project-variable={v.name} data-shadowed={hidden ? "1" : undefined} className={cx("group grid grid-cols-[minmax(0,42%)_minmax(0,1fr)] h-[21px] border-b border-line-soft", hidden && "text-ink-3")} title={tip}>
      <span className="flex items-center min-w-0 pl-[14px] border-r border-line-soft">
        <input className={cx(CELL_INPUT, hidden && "line-through text-ink-3 decoration-ink-3")} value={name ?? v.name} disabled={!canEdit} aria-label="Project variable name" onChange={(ev) => setName(ev.target.value)} onBlur={commit} onKeyDown={keys} />
      </span>
      <span className="flex items-center min-w-0 pr-0.5">
        <input className={cx(CELL_INPUT, "flex-1", error && "text-err", hidden && "text-ink-3")} value={expr ?? v.expr} disabled={!canEdit} aria-label={`Value of project variable ${v.name}`} title={tip} onChange={(ev) => setExpr(ev.target.value)} onBlur={commit} onKeyDown={keys} />
        <span className={cx("flex-none max-w-[55%] truncate mono text-xs pl-1", error ? "text-err" : "text-ink-3")} data-value={value ?? ""} data-shadow-note={hidden ? "1" : undefined}>
          {error ? "error" : hidden ? "hidden here" : value !== undefined && fmt(value) !== (expr ?? v.expr).trim() ? `= ${fmt(value)}` : ""}
        </span>
        <button type="button" className={DEL_BTN} disabled={!canEdit} title="Delete from the project (features that use it keep their last value)" aria-label={`Delete project variable ${v.name}`}
          onClick={() => commitProject(deleteProjectVariable(projectItems(), v.name))}><CloseMark /></button>
      </span>
    </div>
  );
}

function Row({ studio, v, value, error, names, canEdit, hides }: { studio: PartStudio; v: VariableItem; value: number | undefined; error: string | undefined; names: string[]; canEdit: boolean; hides?: boolean }) {
  const [name, setName] = useState<string | null>(null);
  const [expr, setExpr] = useState<string | null>(null);
  const nameBad = name !== null && name !== v.name ? nameProblem(name.trim(), names.filter((n) => n !== v.name)) : null;
  const commit = () => {
    if (!studio.doc) return;
    const patch: { name?: string; expr?: string } = {};
    if (name !== null && name.trim() !== v.name && !nameBad) patch.name = name.trim();
    if (expr !== null && expr !== v.expr && expr.trim()) patch.expr = expr.trim();
    setName(null); setExpr(null);
    // the sketches whose dimensions use the variable are solved with it, in the same change
    if (patch.name !== undefined || patch.expr !== undefined) void changeVariable(studio, v.id, patch);
  };
  const keys = (ev: React.KeyboardEvent<HTMLInputElement>) => { if (ev.key === "Enter") { ev.preventDefault(); (ev.target as HTMLInputElement).blur(); } else if (ev.key === "Escape") { setName(null); setExpr(null); (ev.target as HTMLInputElement).blur(); } };
  const used = studio.doc ? usersOf(studio.doc, v.name).length : 0;
  return (
    <div role="listitem" data-variable={v.name} data-hides={hides ? "1" : undefined} className="group grid grid-cols-[minmax(0,42%)_minmax(0,1fr)] h-[21px] border-b border-line-soft" title={error || nameBad || undefined}>
      <span className="flex items-center min-w-0 pl-[14px] border-r border-line-soft">
        <input className={cx(CELL_INPUT, nameBad && "text-err")} value={name ?? v.name} disabled={!canEdit} aria-label="Variable name" title={nameBad || undefined}
          onChange={(ev) => setName(ev.target.value)} onBlur={commit} onKeyDown={keys} />
      </span>
      <span className="flex items-center min-w-0 pr-0.5" data-hides-project={hides ? v.name : undefined} title={hides && !error ? HIDES_TIP(v.name) : undefined}>
        <input className={cx(CELL_INPUT, "flex-1", error && "text-err")} value={expr ?? v.expr} disabled={!canEdit} aria-label={`Value of ${v.name}`} title={error || (hides ? HIDES_TIP(v.name) : undefined)}
          onChange={(ev) => setExpr(ev.target.value)} onBlur={commit} onKeyDown={keys} />
        <span className={cx("flex-none max-w-[45%] truncate mono text-xs pl-1", error ? "text-err" : "text-ink-3")} data-value={value ?? ""} title={used ? `Used by ${used} feature${used === 1 ? "" : "s"}` : "Not used yet"}>{error ? "error" : value !== undefined && String(fmt(value)) !== (expr ?? v.expr).trim() ? `= ${fmt(value)}` : ""}</span>
        {hides ? <span className="pill info flex-none ml-1" data-hides-mark aria-label={HIDES_TIP(v.name)} {...tipHandlers({ title: "Hides a project variable", hint: HIDES_TIP(v.name) })}>local</span> : null}
        {used ? <span className="flex-none mono text-2xs text-ink-3 pl-1" data-used={used} title={`Used by ${used} feature${used === 1 ? "" : "s"}`}>×{used}</span> : null}
        <button type="button" className={DEL_BTN} disabled={!canEdit} title={used ? `Delete (used by ${used} feature${used === 1 ? "" : "s"}, which keep their last value)` : "Delete"} aria-label={`Delete ${v.name}`}
          onClick={() => { const doc = studio.doc; if (doc) studio.commit(deleteVariable(doc, v.id)); }}><CloseMark /></button>
      </span>
    </div>
  );
}

let projectTick = 0;
const subscribeProject = (fn: () => void): (() => void) => subscribeViewConfiguration(() => { projectTick++; fn(); });

function Variables({ studio }: { studio: PartStudio }) {
  useStudio(studio, (s) => s.features);   // a new list on every change of the document: re-read the variables
  const canEdit = useStudio(studio, (s) => s.canEdit);
  useSyncExternalStore(subscribeProject, () => projectTick);   // the project's variables, and the configuration in view
  const doc = studio.doc;
  if (!doc) return null;
  const vars = localVariablesOf(doc);
  // values in the whole scope: the project's variables, then this part studio's as the configuration in view leaves them
  const scope = variablesOf(doc), project = scope.filter((v) => v.project);
  const { values, errors } = variableValues(scope);
  const own = variableValues(project);   // a project variable's own value, also when one of this studio's hides it
  const names = vars.map((v) => v.name);
  const addProject = () => {
    const taken = new Set(project.map((v) => v.name));
    let n = 1; while (taken.has(`p${n}`)) n++;
    const r = setProjectVariable(projectItems(), `p${n}`, { expr: "10 mm" });
    if (r.ok) commitProject(r.changes); else studio.host.toast(r.error, 5000);
  };
  const add = () => { const { changes } = addVariable(doc, freeName(doc), "10"); studio.commit(changes); };
  return (
    <PaneBody attrs={{ role: "list", "aria-label": "Variables" }}>
      {vars.length ? (
        <div className="grid grid-cols-[minmax(0,42%)_minmax(0,1fr)] h-[20px] bg-bench border-b border-line font-semibold select-none" aria-hidden="true">
          <span className="pl-[18px] leading-[20px] border-r border-line-soft">Name</span><span className="px-1 leading-[20px]">Expression</span>
        </div>
      ) : null}
      {vars.map((v) => <Row key={v.id} studio={studio} v={v} value={values.get(v.name)} error={errors.get(v.id)} names={names} canEdit={canEdit} hides={project.some((x) => x.name === v.name)} />)}
      {!vars.length ? <EmptyLine>No variables. <button type="button" className="btn sm ml-1" disabled={!canEdit} data-add-variable onClick={add}>Add variable</button></EmptyLine> : (
        <PaneActions>
          <button type="button" className="btn sm" disabled={!canEdit} data-add-variable title="Then use its name in any number of a feature, as in width / 2" onClick={add}>Add variable</button>
        </PaneActions>
      )}
      {projectAvailable() ? (
        <PropGroup id="variables-project" title={<span title="Defined once for the project; every part studio of it can use them.">Project</span>} right={project.length ? <span className="mono text-ink-3">{project.length}</span> : undefined}
          attrs={{ role: "group", "aria-label": "Project variables", "data-project-variables": "" }}>
          {project.map((v) => <ProjectRow key={v.id} studio={studio} v={v} value={own.values.get(v.name)} error={own.errors.get(v.id)} canEdit={canEdit} />)}
          {!project.length ? <EmptyLine>No project variables. One defined here can be used in every part studio of the project.</EmptyLine> : null}
          <PaneActions><button type="button" className="btn sm" disabled={!canEdit} data-add-project-variable onClick={addProject}>Add project variable</button></PaneActions>
        </PropGroup>
      ) : null}
    </PaneBody>
  );
}

export default definePanel({ id: "variables", title: "Variables", side: "right", order: 10, render: (studio) => <Variables studio={studio} /> });
