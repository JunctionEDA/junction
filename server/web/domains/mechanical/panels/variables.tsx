// The Variables panel: the part studio's variables (name = expression) and their values.  Any number field of
// a feature dialog takes an expression that uses them (document/variables.ts).  An edit is committed when the
// field is left or Enter is pressed, as one undoable change that also brings the features' numbers and the
// sketches' dimensions up to date.
import { useState } from "react";
import { cx } from "../../../shared/util";
import { definePanel } from "../core/tool";
import { addVariable, deleteVariable, freeName, nameProblem, usersOf, variableValues, variablesOf, type VariableItem } from "../document/variables";
import { useStudio } from "../ui/hooks";
import { changeVariable } from "../ui/ParametersTable";
import type { PartStudio } from "../ui/studio";
import { CloseMark } from "../../../shared/components/Icon";
import { CELL_INPUT, EmptyLine, PaneActions, PaneBody } from "./_grid";

const fmt = (v: number) => String(Math.round(v * 1e6) / 1e6);

function Row({ studio, v, value, error, names, canEdit }: { studio: PartStudio; v: VariableItem; value: number | undefined; error: string | undefined; names: string[]; canEdit: boolean }) {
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
    <div role="listitem" data-variable={v.name} className="group grid grid-cols-[minmax(0,42%)_minmax(0,1fr)] h-[21px] border-b border-line-soft" title={error || nameBad || undefined}>
      <span className="flex items-center min-w-0 pl-[14px] border-r border-line-soft">
                <input className={cx(CELL_INPUT, nameBad && "text-err")} value={name ?? v.name} disabled={!canEdit} aria-label="Variable name" title={nameBad || undefined}
          onChange={(ev) => setName(ev.target.value)} onBlur={commit} onKeyDown={keys} />
      </span>
      <span className="flex items-center min-w-0 pr-0.5">
        <input className={cx(CELL_INPUT, "flex-1", error && "text-err")} value={expr ?? v.expr} disabled={!canEdit} aria-label={`Value of ${v.name}`} title={error || undefined}
          onChange={(ev) => setExpr(ev.target.value)} onBlur={commit} onKeyDown={keys} />
        <span className={cx("flex-none max-w-[45%] truncate mono text-xs pl-1", error ? "text-err" : "text-ink-3")} data-value={value ?? ""} title={used ? `Used by ${used} feature${used === 1 ? "" : "s"}` : "Not used yet"}>{error ? "error" : value !== undefined && String(fmt(value)) !== (expr ?? v.expr).trim() ? `= ${fmt(value)}` : ""}</span>
        {used ? <span className="flex-none mono text-2xs text-ink-3 pl-1" data-used={used} title={`Used by ${used} feature${used === 1 ? "" : "s"}`}>×{used}</span> : null}
        <button type="button" className="appearance-none bg-transparent border border-transparent m-0 p-0 ml-0.5 flex-none grid place-items-center w-[18px] h-[18px] text-ink-3 cursor-pointer opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:border-accent hover:bg-tb-hover hover:text-ink disabled:hidden" disabled={!canEdit} title={used ? `Delete (used by ${used} feature${used === 1 ? "" : "s"}, which keep their last value)` : "Delete"} aria-label={`Delete ${v.name}`}
          onClick={() => { const doc = studio.doc; if (doc) studio.commit(deleteVariable(doc, v.id)); }}><CloseMark /></button>
      </span>
    </div>
  );
}

function Variables({ studio }: { studio: PartStudio }) {
  useStudio(studio, (s) => s.features);   // a new list on every change of the document: re-read the variables
  const canEdit = useStudio(studio, (s) => s.canEdit);
  const doc = studio.doc;
  if (!doc) return null;
  const vars = variablesOf(doc);
  const { values, errors } = variableValues(vars);
  const names = vars.map((v) => v.name);
  const add = () => { const { changes } = addVariable(doc, freeName(doc), "10"); studio.commit(changes); };
  return (
    <PaneBody attrs={{ role: "list", "aria-label": "Variables" }}>
      {vars.length ? (
        <div className="grid grid-cols-[minmax(0,42%)_minmax(0,1fr)] h-[20px] bg-bench border-b border-line font-semibold select-none" aria-hidden="true">
          <span className="pl-[18px] leading-[20px] border-r border-line-soft">Name</span><span className="px-1 leading-[20px]">Expression</span>
        </div>
      ) : null}
      {vars.map((v) => <Row key={v.id} studio={studio} v={v} value={values.get(v.name)} error={errors.get(v.id)} names={names} canEdit={canEdit} />)}
      {!vars.length ? <EmptyLine>No variables. <button type="button" className="btn sm ml-1" disabled={!canEdit} data-add-variable onClick={add}>Add variable</button></EmptyLine> : (
        <PaneActions>
          <button type="button" className="btn sm" disabled={!canEdit} data-add-variable title="Then use its name in any number of a feature, as in width / 2" onClick={add}>Add variable</button>
        </PaneActions>
      )}
    </PaneBody>
  );
}

export default definePanel({ id: "variables", title: "Variables", side: "right", order: 10, render: (studio) => <Variables studio={studio} /> });
