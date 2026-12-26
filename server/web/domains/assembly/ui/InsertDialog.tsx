// InsertDialog.tsx — Insert: the project's part studios (one part, several, or the whole studio), its other
// assemblies as rigid sub-assemblies, and its boards.  A document's parts are read when its row is opened: the
// source is loaded the same way an instance of it would be, so what is listed is what will be placed.
// The same dialog replaces an instance's source ("Replace…").  It is a true dialog in KiCad's frame (.kd-dialog:
// title bar, body, buttons at the foot's right), standing over the viewport without blocking it, so the view can
// still be turned while choosing.
//
// Preview: the pane under the list draws what the pointer is over (a part, a whole studio, a board), else the
// last thing ticked, from the source's own meshes (viewport/preview.ts); what is ticked is shown in the model as
// a translucent ghost where Insert will put it (AssemblyEditor.setInsertPreview), gone on Cancel.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cx } from "../../../shared/util";
import type { InstanceSource } from "../document/format";
import type { SourceOffer, SourceProvider } from "../sources/types";
import type { AssemblyEditor } from "./assembly";
import { Glyph, ICONS, useAssembly } from "./parts";
import { SupplierSearch, SupplierTabs, type InsertTab } from "./SupplierSearch";

const offerKey = (s: InstanceSource): string => `${s.kind}:${s.docId}:${s.kind === "part" ? s.body : ""}`;
const baseName = (path: string): string => path.replace(/^.*\//, "").replace(/\.[^.]+$/, "");

/** What the preview pane draws: one offer (`source`), or everything a document has (a whole studio). */
interface Subject { key: string; name: string; kind: InstanceSource["kind"]; docId: string; source?: InstanceSource }
const docSubject = (kind: InstanceSource["kind"], docId: string, name: string): Subject => ({ key: `${kind}:${docId}:*`, name, kind, docId });
const offerSubject = (o: SourceOffer): Subject => ({ key: offerKey(o.source), name: o.name, kind: o.source.kind, docId: o.source.docId, source: o.source });

const PREVIEW_W = 302, PREVIEW_H = 150;

function Preview({ assembly, subject }: { assembly: AssemblyEditor; subject: Subject | null }) {
  useAssembly(assembly, (s) => s.building);
  useAssembly(assembly, (s) => s.instanceInfo);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [drawn, setDrawn] = useState("");
  const snap = subject ? assembly.sources.snapshot(subject.kind, subject.docId) : null;
  const provider = subject ? assembly.sources.provider(subject.kind) : undefined;
  const pieces = snap && provider && subject ? (subject.source ? provider.select(subject.source, snap) : snap.pieces) : [];
  const stamp = subject ? `${subject.key}|${snap?.version ?? -1}` : "";
  // drawn a frame later, so moving along the list never waits on a render
  useLayoutEffect(() => {
    if (!subject || !pieces.length) { setDrawn(""); return; }
    const frame = requestAnimationFrame(() => {
      const c = canvas.current; if (!c) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1), w = Math.round(PREVIEW_W * dpr), h = Math.round(PREVIEW_H * dpr);
      const image = assembly.previews.picture(subject.key, pieces, w, h);
      if (!image) { setDrawn(""); return; }
      if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
      c.getContext("2d")?.putImageData(image, 0, 0);
      setDrawn(subject.key);
    });
    return () => cancelAnimationFrame(frame);
  }, [stamp]);   // eslint-disable-line react-hooks/exhaustive-deps
  const shown = !!subject && drawn === subject.key && pieces.length > 0;
  const note = !subject ? "Point at a part to preview it." : snap?.status === "error" && !pieces.length ? snap.message || "It could not be read." : !pieces.length ? (snap && snap.status === "ready" ? "Nothing to show yet." : snap?.message || "Loading…") : "";
  return (
    <div className="flex-none border-t border-line bg-paper px-2 pt-1.5 pb-1" data-insert-preview={shown ? subject!.name : undefined}>
      <div className="relative rounded-sm border border-line bg-paper overflow-hidden" style={{ width: PREVIEW_W, height: PREVIEW_H }}>
        <canvas ref={canvas} className={cx("block", !shown && "invisible")} style={{ width: PREVIEW_W, height: PREVIEW_H }} />
        {note ? <p className="note absolute inset-0 m-0 flex items-center justify-center text-center px-4">{note}</p> : null}
      </div>
      <div className="h-5 leading-5 truncate text-xs text-ink-3">{subject ? subject.name : "\u00a0"}</div>
    </div>
  );
}

function DocRows({ assembly, provider, doc, open, toggleOpen, chosen, toggle, addAll, peek }: {
  assembly: AssemblyEditor; provider: SourceProvider; doc: { docId: string; path: string }; open: boolean; toggleOpen(): void;
  chosen: Map<string, SourceOffer>; toggle(o: SourceOffer): void; addAll(list: SourceOffer[]): void; peek(s: Subject | null): void;
}) {
  // re-read the source's snapshot whenever the editor refreshes (sources call it when they change)
  useAssembly(assembly, (s) => s.building);
  useAssembly(assembly, (s) => s.instanceInfo);
  const why = provider.unavailable();
  const name = baseName(doc.path);
  const snap = open ? assembly.sources.snapshot(provider.kind, doc.docId) : null;
  const offers = snap && snap.status !== "loading" ? provider.offers(doc.docId, name, snap) : [];
  const single = !provider.offersAll;
  const rowOffer: SourceOffer = { source: { kind: provider.kind, docId: doc.docId } as InstanceSource, name };
  const whole = docSubject(provider.kind, doc.docId, name);
  return (
    <div data-source-doc={name} data-open={open || undefined}>
      <div className={cx("flex items-center gap-1.5 h-7 px-2", why ? "text-ink-3" : "cursor-default hover:bg-sel-soft", single && chosen.has(offerKey(rowOffer.source)) && "bg-sel")} title={why || undefined}
        onClick={() => { if (why) return; if (single) toggle(rowOffer); else toggleOpen(); }} onMouseEnter={() => { if (!why) peek(single ? offerSubject(rowOffer) : whole); }}>
        {!single ? <span className={cx("flex-none transition-transform", open && "rotate-90")}><Glyph svg={ICONS.chevron} size={14} /></span> : <span className="w-3.5" />}
        <span className="flex-1 truncate font-medium">{name}</span>
        <span className="text-xs text-ink-3">{provider.title}</span>
      </div>
      {why ? <p className="note m-0 pl-8 pr-2 pb-1">{why}</p> : null}
      {open && !single ? (
        <div className="pb-1">
          {snap && snap.status === "loading" ? <p className="note m-0 pl-8 pr-2">{snap.message || "Loading…"}</p> : null}
          {snap && snap.status === "error" ? <p className="callout err m-0 ml-8 mr-2">{snap.message}</p> : null}
          {offers.map((o) => (
            <label key={offerKey(o.source)} className={cx("flex items-center gap-2 h-6.5 pl-8 pr-2 cursor-default hover:bg-sel-soft", chosen.has(offerKey(o.source)) && "bg-sel")} data-offer={o.name}
              onMouseEnter={() => peek(offerSubject(o))}>
              <input type="checkbox" checked={chosen.has(offerKey(o.source))} onChange={() => toggle(o)} />
              <Glyph svg={ICONS.part} size={14} /><span className="flex-1 truncate">{o.name}</span>
            </label>
          ))}
          {snap && snap.status === "ready" && !offers.length ? <p className="note m-0 pl-8 pr-2">This part studio has no parts yet.</p> : null}
          {offers.length > 1 ? <button type="button" className="btn sm ghost ml-7 mt-0.5" data-all onClick={() => addAll(offers)} onMouseEnter={() => peek(whole)}>Choose the whole studio</button> : null}
        </div>
      ) : null}
    </div>
  );
}

export function InsertDialog({ assembly }: { assembly: AssemblyEditor }) {
  const inserting = useAssembly(assembly, (s) => s.inserting);
  const replaceName = useAssembly(assembly, (s) => (s.inserting?.replace ? s.instances.find((i) => i.id === s.inserting!.replace)?.name : undefined));
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [chosen, setChosen] = useState<Map<string, SourceOffer>>(new Map());
  // the project's own parts, or models from suppliers (SupplierSearch.tsx)
  const [tab, setTab] = useState<InsertTab>("project");
  // the preview: what the pointer is over, else what was last ticked; a studio pointed at for a moment is read too
  const [peeked, setPeeked] = useState<Subject | null>(null);
  const [last, setLast] = useState<Subject | null>(null);
  const [looked, setLooked] = useState<Set<string>>(new Set());
  const self = assembly.host.doc.docId;
  const docs = useMemo(() => assembly.sources.providers.map((p) => ({ provider: p, docs: assembly.host.docs.filter((d) => p.docTypes.includes(d.docType) && d.docId !== self) })).filter((g) => g.docs.length), [assembly, self, inserting]);   // eslint-disable-line react-hooks/exhaustive-deps
  const active = !!inserting;
  // a document whose row is open is held open; everything is let go when the dialog closes
  const held = useRef(new Map<string, [InstanceSource["kind"], string]>());
  useEffect(() => {
    // take the newly opened ones before letting any go, so a document that stays open is never closed and reopened
    const want = new Map<string, [InstanceSource["kind"], string]>();
    // (a kind with one offer per document, a board, is read while the dialog is open: Insert then knows where it belongs)
    if (active) for (const g of docs) for (const d of g.docs) if ((open.has(d.docId) || looked.has(g.provider.kind + ":" + d.docId) || !g.provider.offersAll) && !g.provider.unavailable()) want.set(g.provider.kind + ":" + d.docId, [g.provider.kind, d.docId]);
    for (const [k, [kind, id]] of want) if (!held.current.has(k)) assembly.sources.hold(kind, id, "insert");
    for (const [k, [kind, id]] of held.current) if (!want.has(k)) assembly.sources.release(kind, id, "insert");
    held.current = want;
  }, [active, open, looked, docs, assembly]);
  useEffect(() => {
    if (!active || !peeked) return;
    const k = peeked.kind + ":" + peeked.docId;
    if (looked.has(k)) return;
    const t = setTimeout(() => setLooked((cur) => new Set(cur).add(k)), 200);
    return () => clearTimeout(t);
  }, [active, peeked, looked]);
  // what is ticked is shown in the model where it will land
  useEffect(() => { if (active && !inserting?.replace) assembly.setInsertPreview(Array.from(chosen.values())); }, [active, chosen, assembly]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { for (const [kind, id] of held.current.values()) assembly.sources.release(kind, id, "insert"); held.current = new Map(); }, [assembly]);
  useEffect(() => {
    if (!active) { setChosen(new Map()); setPeeked(null); setLast(null); setLooked(new Set()); return; }
    // open the first part studio straight away: that is what is wanted nine times out of ten
    const first = docs.find((g) => g.provider.offersAll && !g.provider.unavailable())?.docs[0];
    setOpen(first ? new Set([first.docId]) : new Set());
  }, [active]);   // eslint-disable-line react-hooks/exhaustive-deps
  if (!inserting) return null;
  const replacing = inserting.replace;
  const toggle = (o: SourceOffer) => {
    if (replacing) { assembly.replace(replacing, o.source); return; }
    setChosen((cur) => { const next = new Map(cur), k = offerKey(o.source); if (next.has(k)) next.delete(k); else next.set(k, o); return next; });
    setLast(offerSubject(o));
  };
  const addAll = (list: SourceOffer[]) => { if (replacing) return; if (list.length) setLast(docSubject(list[0].source.kind, list[0].source.docId, baseName(assembly.host.docs.find((d) => d.docId === list[0].source.docId)?.path || ""))); setChosen((cur) => { const next = new Map(cur); for (const o of list) next.set(offerKey(o.source), o); return next; }); };
  return (
    <form className="cad-dialog kd-dialog absolute left-2 top-2 z-[4] !min-w-0 w-[328px] max-h-[calc(100%-16px)]" role="dialog" aria-label={replacing ? "Replace" : "Insert"} data-insert-dialog
      onSubmit={(ev) => { ev.preventDefault(); assembly.insert(Array.from(chosen.values())); }} onKeyDown={(ev) => { if (ev.key === "Escape") { ev.stopPropagation(); assembly.closeInsert(); } }}>
      <header className="kd-title !cursor-default"><span className="flex-1 min-w-0 truncate">{replacing ? `Replace ${replaceName || "instance"}` : "Insert"}</span>{!replacing ? <SupplierTabs tab={tab} setTab={setTab} /> : null}
        <button type="button" className="kd-x bg-transparent border-0" aria-label="Close" data-insert-close onClick={() => assembly.closeInsert()}>×</button></header>
      {tab === "suppliers" && !replacing ? <SupplierSearch assembly={assembly} /> : null}
      <div className={cx("flex flex-col py-1 overflow-y-auto bg-paper min-h-[120px]", tab === "suppliers" && !replacing && "hidden")} onMouseLeave={() => setPeeked(null)}>
        {docs.map((g) => g.docs.map((d) => (
          <DocRows key={g.provider.kind + d.docId} assembly={assembly} provider={g.provider} doc={d} open={open.has(d.docId)} chosen={chosen} toggle={toggle} addAll={addAll} peek={setPeeked}
            toggleOpen={() => setOpen((cur) => { const next = new Set(cur); if (next.has(d.docId)) next.delete(d.docId); else next.add(d.docId); return next; })} />
        )))}
        {!docs.length ? <p className="note px-2 m-0">This project has no part studio yet. Add one with “+” in the tabs below, draw a part, and come back.</p> : null}
      </div>
      {docs.length && (tab === "project" || replacing) ? <Preview assembly={assembly} subject={peeked || last} /> : null}
      <footer className="kd-foot !px-2 !py-1.5 items-center">
        {replacing ? <span className="flex-1 text-xs text-ink-3">Click the part to use instead.</span> : <span className="flex-1 text-xs text-ink-3">{chosen.size ? `${chosen.size} chosen` : tab === "suppliers" ? "Click a result to place it." : "Tick the parts to place."}</span>}
        <button type="button" className="btn sm" data-cancel onClick={() => assembly.closeInsert()}>Cancel</button>
        {!replacing ? <button type="submit" className="btn sm primary" data-accept disabled={!chosen.size}>Insert</button> : null}
      </footer>
    </form>
  );
}
