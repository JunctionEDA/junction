// The Variables panel: the part studio's variables (name = expression) and their values.  Any number field of
// a feature dialog takes an expression that uses them (document/variables.ts).  An edit is committed when the
// field is left or Enter is pressed, as one undoable change that also brings the features' numbers and the
// sketches' dimensions up to date.
//
// Under them, the PROJECT's variables (document/project-variables.ts): defined once in the project's own
// document and usable in every part studio of it.  A variable of this part studio with the same name hides the
// project's here, and its row says so.  Editing one changes it for everybody and rebuilds every open part studio.
import { useState, useSyncExternalStore } from "react";
import { cx } from "../../../shared/util";
import { definePanel } from "../core/tool";
import { subscribeViewConfiguration } from "../document/live";
import { commitProject, deleteProjectVariable, projectAvailable, projectItems, setProjectVariable } from "../document/project-variables";
import { addVariable, deleteVariable, freeName, localVariablesOf, nameProblem, usersOf, variableValues, variablesOf, type VariableItem } from "../document/variables";
import { useStudio } from "../ui/hooks";
import { changeVariable } from "../ui/ParametersTable";
import type { PartStudio } from "../ui/studio";

const fmt = (v: number) => String(Math.round(v * 1e6) / 1e6);

/** A project variable: its name and expression are the project's; committing writes to the project's own document. */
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
  return (
    <div role="listitem" data-project-variable={v.name} className="grid grid-cols-[minmax(0,5fr)_auto_minmax(0,7fr)_auto] items-center gap-1 px-1.5 py-0.5">
      <input className="input mono h-6 min-w-0" value={name ?? v.name} disabled={!canEdit} aria-label="Project variable name" onChange={(ev) => setName(ev.target.value)} onBlur={commit} onKeyDown={keys} />
      <span className="text-ink-3">=</span>
      <input className={cx("input mono h-6 min-w-0", error && "bad")} value={expr ?? v.expr} disabled={!canEdit} aria-label={`Value of project variable ${v.name}`} title={error || undefined} onChange={(ev) => setExpr(ev.target.value)} onBlur={commit} onKeyDown={keys} />
      <button type="button" className="btn sm ghost px-1" disabled={!canEdit} title="Delete from the project (features that use it keep their last value)" aria-label={`Delete project variable ${v.name}`}
        onClick={() => commitProject(deleteProjectVariable(projectItems(), v.name))}>×</button>
      <span className={cx("col-start-3 col-span-2 font-mono text-xs truncate", error ? "text-err" : "text-ink-3")} data-value={value ?? ""}>
        {error ? error : v.shadowed ? "hidden here by this part studio’s own" : value !== undefined ? `= ${fmt(value)}` : ""}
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
    <div role="listitem" data-variable={v.name} className="grid grid-cols-[minmax(0,5fr)_auto_minmax(0,7fr)_auto] items-center gap-1 px-1.5 py-0.5">
      <input className={cx("input mono h-6 min-w-0", nameBad && "bad")} value={name ?? v.name} disabled={!canEdit} aria-label="Variable name" title={nameBad || undefined}
        onChange={(ev) => setName(ev.target.value)} onBlur={commit} onKeyDown={keys} />
      <span className="text-ink-3">=</span>
      <input className={cx("input mono h-6 min-w-0", error && "bad")} value={expr ?? v.expr} disabled={!canEdit} aria-label={`Value of ${v.name}`} title={error || undefined}
        onChange={(ev) => setExpr(ev.target.value)} onBlur={commit} onKeyDown={keys} />
      <button type="button" className="btn sm ghost px-1" disabled={!canEdit} title={used ? `Delete (used by ${used} feature${used === 1 ? "" : "s"}, which keep their last value)` : "Delete"} aria-label={`Delete ${v.name}`}
        onClick={() => { const doc = studio.doc; if (doc) studio.commit(deleteVariable(doc, v.id)); }}>×</button>
      <span className={cx("col-start-3 col-span-2 font-mono text-xs truncate", error ? "text-err" : "text-ink-3")} data-value={value ?? ""} data-hides-project={hides || undefined} title={hides ? "The project has a variable of this name; in this part studio this one is used." : undefined}>{error ? error : value !== undefined ? `= ${fmt(value)}${hides ? " · hides the project’s" : ""}` : ""}</span>
    </div>
  );
}

let projectTick = 0;
const subscribeProject = (fn: () => void): (() => void) => subscribeViewConfiguration(() => { projectTick++; fn(); });

function Variables({ studio }: { studio: PartStudio }) {
  useStudio(studio, (s) => s.features);   // a new list on every change of the document: re-read the variables
  const canEdit = useStudio(studio, (s) => s.canEdit);
  const doc = studio.doc;
  if (!doc) return null;
  useSyncExternalStore(subscribeProject, () => projectTick);   // the project's variables, and the configuration in view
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
  return (
    <div className="flex flex-col py-1 text-sm" role="list" aria-label="Variables">
      {vars.map((v) => <Row key={v.id} studio={studio} v={v} value={values.get(v.name)} error={errors.get(v.id)} names={names} canEdit={canEdit} hides={project.some((x) => x.name === v.name)} />)}
      {!vars.length ? <p className="note px-2 m-0">No variables. Add one, then type its name in any number of a feature, as in “width / 2”.</p> : null}
      <div className="px-1.5 pt-1">
        <button type="button" className="btn sm" disabled={!canEdit} data-add-variable onClick={() => { const { changes } = addVariable(doc, freeName(doc), "10"); studio.commit(changes); }}>Add variable</button>
      </div>
      {projectAvailable() ? (
        <div role="group" aria-label="Project variables" data-project-variables className="mt-2 border-t border-line pt-1">
          <div className="px-2 pb-0.5 text-xs text-ink-3" title="Defined once for the project; every part studio of it can use them.">Project</div>
          {project.map((v) => <ProjectRow key={v.id} studio={studio} v={v} value={own.values.get(v.name)} error={own.errors.get(v.id)} canEdit={canEdit} />)}
          {!project.length ? <p className="note px-2 m-0">No project variables. One defined here can be used in every part studio of the project.</p> : null}
          <div className="px-1.5 pt-1"><button type="button" className="btn sm" disabled={!canEdit} data-add-project-variable onClick={addProject}>Add project variable</button></div>
        </div>
      ) : null}
    </div>
  );
}

export default definePanel({ id: "variables", title: "Variables", side: "right", order: 10, render: (studio) => <Variables studio={studio} /> });
