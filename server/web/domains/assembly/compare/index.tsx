// compare/index.tsx — two versions of an assembly in the Compare window (web/platform/review): the renderer the
// assembly domain registers for its documents.
//
// On the left, what changed item by item (compare/diff.ts): instances added, removed, moved or otherwise
// changed, mates added, removed or changed with their values before and after, and the structure around them
// (relations, groups, patterns, folders, connectors, named positions, exploded views).  On the right, both
// versions in one viewport: what did not change in the body colour, instances the newer version added in the
// "added" colour, instances it removed in the "removed" colour, and instances that moved or changed in the
// "modified" colour.  The slider goes from the older version to the newer: at the left end every instance where
// the older version had it, at the right end where the newer one has it, in between both fade.
//
// The Compare window hands a renderer the two files only, so both sides are drawn with the part studios and
// boards as they are now: the picture shows what changed in the assembly, not in its parts.
import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { docAt } from "../../../platform/history/api";
import { registerCompareRenderer, type CompareContext } from "../../../platform/review/renderers";
import { parseItemDoc, type ItemDoc } from "../../../shared/itemdoc/itemdoc";
import { partColor } from "../../../shared/viewport3d/look";
import { tokenColor } from "../../../shared/viewport3d/viewport3d";
import { ASSEMBLY_KIND } from "../document/format";
import { MATES } from "../generated/mates";
import { Reader, pageEnv, pastAssembly } from "../history/past-sources";
import { countsText, diffAssemblies, instanceMarks, type AssemblyChange, type AssemblyDiff, type Category } from "./diff";
import { PlacedScene } from "./scene";
import { compareSolids } from "./solids";

const CATS: Category[] = ["added", "removed", "modified"];
const CAT_NAME: Record<Category, string> = { added: "Added", removed: "Removed", modified: "Modified" };
const TOKEN: Record<Category, string> = { added: "--wire", removed: "--err", modified: "--warn" };
const cx = (...c: (string | false | null | undefined)[]): string => c.filter(Boolean).join(" ");
const parse = (text: string): ItemDoc | null => { try { return parseItemDoc(text, ASSEMBLY_KIND); } catch (e) { return null; } };

function AssemblyCompare({ ctx }: { ctx: CompareContext }) {
  const a = useMemo(() => parse(ctx.a.text), [ctx.a.text]);
  const b = useMemo(() => parse(ctx.b.text), [ctx.b.text]);
  const diff: AssemblyDiff | null = useMemo(() => (a && b ? diffAssemblies(a, b, MATES) : null), [a, b]);
  const [show, setShow] = useState<Record<Category, boolean>>({ added: true, removed: true, modified: true });
  const [selected, setSelected] = useState<AssemblyChange | null>(null);
  const [t, setT] = useState(50);
  const [marked, setMarked] = useState(true);
  const [state, setState] = useState<"working" | "done" | "failed">("working");
  const [message, setMessage] = useState("");
  const [notes, setNotes] = useState<string[]>([]);
  const stage = useRef<HTMLDivElement | null>(null);
  const scene = useRef<PlacedScene | null>(null);

  useEffect(() => {
    const host = stage.current; if (!host) return;
    const s = new PlacedScene(host); scene.current = s;
    return () => { scene.current = null; s.dispose(); };
  }, []);

  // ---- the geometry of both versions, built once in a worker of this window's own
  useEffect(() => {
    if (!a || !b || !diff) { setState("failed"); setMessage("One of the two versions is not an assembly this editor can read."); return; }
    let gone = false;
    // the parts and boards as they are now: the window is handed the assembly's two files, not the project's
    const env = pageEnv(true, () => undefined, docAt);
    const reader = new Reader(env);
    setState("working"); setMessage("");
    (async () => {
      const pa = await pastAssembly(a, ctx.doc.docId, env, reader), pb = await pastAssembly(b, ctx.doc.docId, env, reader);
      if (gone) return;
      scene.current?.set(compareSolids(pa, pb, instanceMarks(diff)));
      setNotes(Array.from(new Set([...pa.notes, ...pb.notes])));
      setState("done");
    })().catch((e) => { if (!gone) { setState("failed"); setMessage(e instanceof Error ? e.message : String(e)); } });
    return () => { gone = true; env.dispose(); };
  }, [a, b, diff, ctx.doc.docId]);

  // ---- colours and the slider's fade
  useEffect(() => {
    const k = t / 100, picked = selected ? new Set(selected.instances) : null;
    scene.current?.paint((group, dark) => {
      const [side, mark, id] = group.split(":");
      const body = partColor(0, dark);
      const opacity = mark === "same" ? 1 : side === "a" ? Math.min(1, (1 - k) * 2) : Math.min(1, k * 2);
      const color = mark === "same" || !marked ? body : tokenColor(TOKEN[mark as Category]);
      // with a change selected, what it is not about steps back
      return { color, opacity: picked && !picked.has(id) ? opacity * 0.25 : opacity };
    });
  }, [t, marked, selected, state]);

  useEffect(() => {
    if (!diff) return;
    ctx.setSummary((diff.changes.length ? `${diff.changes.length} change${diff.changes.length === 1 ? "" : "s"}: ${countsText(diff)}` : "Nothing differs in the assembly") + ". Parts and boards are drawn as they are now.");
  }, [diff, ctx]);

  const count = (kind: AssemblyChange["kind"], cat: Category): number => (diff ? diff.changes.filter((c) => c.kind === kind && c.category === cat).length : 0);
  return (
    <>
      <aside className="rv-side" data-cad-compare="assembly">
        <div className="rv-cats">
          {CATS.map((c) => (
            <label key={c} className={cx("rv-cat", c)}><input type="checkbox" checked={show[c]} onChange={(ev) => setShow((s) => ({ ...s, [c]: ev.target.checked }))} /><i />{CAT_NAME[c]}<b>{diff ? diff.counts[c] : 0}</b></label>
          ))}
        </div>
        <div className="rv-tree" role="tree" aria-label="Changed instances and mates">
          {diff ? CATS.map((cat) => {
            const list = diff.changes.filter((c) => c.category === cat);
            if (!list.length || !show[cat]) return null;
            return (
              <div key={cat} className="rv-group">
                <div className={cx("rv-group-title", cat)}><i />{CAT_NAME[cat]} <span>{list.length}</span></div>
                {list.map((c) => (
                  <div key={c.key} role="treeitem" aria-selected={selected?.key === c.key} className={cx("rv-row", cat, selected?.key === c.key && "sel")} data-key={c.key} data-change={c.category} data-kind={c.kind} onClick={() => setSelected(selected?.key === c.key ? null : c)}>
                    <div className="rv-row-text"><span className="rv-label" title={c.label}>{c.label}</span><span className="rv-detail" title={c.detail}>{c.detail}</span></div>
                  </div>
                ))}
              </div>
            );
          }) : null}
          {diff && !diff.changes.length ? <p className="note rv-empty px-2">Nothing differs between the two versions.</p> : null}
        </div>
      </aside>
      <section className="rv-view">
        <div className="rv-bar">
          <span className="text-ink-2 truncate max-w-48" title={ctx.a.label}>{ctx.a.label}</span>
          <input type="range" min={0} max={100} value={t} onChange={(ev) => setT(Number(ev.target.value))} className="flex-1 min-w-24" aria-label="From the older version to the newer" data-compare-slider />
          <span className="text-ink-2 truncate max-w-48" title={ctx.b.label}>{ctx.b.label}</span>
          <div className="seg" role="group" aria-label="Show">
            <button type="button" className={cx(t === 0 && "on")} data-compare-show="before" onClick={() => setT(0)}>Before</button>
            <button type="button" className={cx(t === 50 && "on")} data-compare-show="both" onClick={() => setT(50)}>Both</button>
            <button type="button" className={cx(t === 100 && "on")} data-compare-show="after" onClick={() => setT(100)}>After</button>
          </div>
          <label className="rv-check"><input type="checkbox" checked={marked} onChange={(ev) => setMarked(ev.target.checked)} />Colour changes</label>
        </div>
        <div className="rv-stage" style={{ background: "var(--paper)" }} data-compare-state={state}>
          <div ref={stage} style={{ position: "absolute", inset: 0 }} />
          {state === "done" && diff ? (
            <div className="absolute left-2 bottom-2 z-[2] flex flex-col gap-0.5 px-2 py-1 rounded-sm border border-line bg-panel text-xs pointer-events-none" data-compare-legend>
              <span><i className="inline-block w-2.5 h-2.5 mr-1.5 align-middle bg-wire" />Added: {count("instance", "added")} instance{count("instance", "added") === 1 ? "" : "s"}, {count("mate", "added")} mate{count("mate", "added") === 1 ? "" : "s"}</span>
              <span><i className="inline-block w-2.5 h-2.5 mr-1.5 align-middle bg-warn" />Moved or changed: {count("instance", "modified")} instance{count("instance", "modified") === 1 ? "" : "s"}, {count("mate", "modified")} mate{count("mate", "modified") === 1 ? "" : "s"}</span>
              <span><i className="inline-block w-2.5 h-2.5 mr-1.5 align-middle bg-err" />Removed: {count("instance", "removed")} instance{count("instance", "removed") === 1 ? "" : "s"}, {count("mate", "removed")} mate{count("mate", "removed") === 1 ? "" : "s"}</span>
              {notes.map((n) => <span key={n} className="text-warn">{n}</span>)}
            </div>
          ) : null}
          {state === "working" ? <div className="rv-hint"><span className="spinner" /> Building both versions…</div> : null}
          {state === "failed" ? <div className="rv-hint">{message || "The two versions could not be drawn."}</div> : null}
        </div>
        <div className="rv-props">
          {selected ? (
            selected.props.length ? (
              <table>
                <thead><tr><th>{selected.label}</th><th>Before</th><th>After</th></tr></thead>
                <tbody>{selected.props.map((p, i) => <tr key={i}><td>{p.name}</td><td className="before" title={p.before}>{p.before}</td><td className="after" title={p.after}>{p.after}</td></tr>)}</tbody>
              </table>
            ) : <p className="note">{selected.label}: {CAT_NAME[selected.category].toLowerCase()} ({selected.detail}).</p>
          ) : <p className="note">{diff && diff.changes.length ? "Select a change to see what it is." : ""}</p>}
        </div>
      </section>
    </>
  );
}

registerCompareRenderer({
  docTypes: ["assembly"],
  mount(ctx) {
    const root = createRoot(ctx.el);
    root.render(<AssemblyCompare ctx={ctx} />);
    return { close() { root.unmount(); } };
  },
});
