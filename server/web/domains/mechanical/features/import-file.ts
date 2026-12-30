// import-file.ts — the Import feature: a STEP or BREP file stored with the project, read into real B-rep
// bodies that later features can cut, fillet and sketch on.
//
// params: { file: { docId, path, name, bytes, format } | null, split: "solids" | "one", names?: ImportNames }
//
// The file itself is a document of the project (kernel/ops/exchange-files.ts); the feature only names it, so
// every collaborator and every reload reads the same bytes.  The Import tool (tools/import-file.ts) uploads the
// file and adds this feature; it has no toolbar button of its own.
//
// Names.  An imported face is `<feature>:s<solid>:f<face>`: the solid's place in the file and the face's place
// in that solid, in OpenCascade's explorer order.  Edges and vertices follow from the faces as everywhere else.
// The order is fixed for a given file, so references survive any rebuild and any change after the import.  A file
// that replaces an earlier version of itself may list its solids and faces in another order: whoever replaces it
// matches the two versions first (kernel/ops/exchange-match.ts) and stores the answer in `names`, and the bodies and
// faces that are still there keep the names they had.  Without `names` a reference may land on another face or fail.
//
// Body names come from the file's products (kernel/ops/exchange-stepinfo.ts).  A file of several top-level
// products names each body after its product; an assembly names its solids after its leaf parts, in the order
// the assembly lists them, when the solids add up (one per occurrence, or as many as each part's shape holds),
// and "<assembly> n" otherwise.  A single product of several solids (a multi-body part) names each body after
// its solid, and "<product> n" where the solid has no name of its own.  Checked against an XCAF reader on six assemblies from the demos.
import { defineFeature } from "../core/feature";
import { importCache, importKey } from "../kernel/ops/exchange-cache";
import { projectFileBytes, type ProjectFileRef } from "../kernel/ops/exchange-files";
import { importedBody, type ImportNames } from "../kernel/ops/exchange-match";
import { bodiesOf, readBrep, readStep, sniffFormat, type ReadResult } from "../kernel/ops/exchange-step";
import { leafParts, rootName, stepStructure } from "../kernel/ops/exchange-stepinfo";
import type { EvalContext, Shape } from "../kernel/types";

export interface ImportParams {
  [key: string]: any;   // eslint-disable-line @typescript-eslint/no-explicit-any
  file: (ProjectFileRef & { format?: "step" | "brep" }) | null;
  split: "solids" | "one";
  /** what the solids and faces are called when this file replaced an earlier version of it; absent: by their place in the file */
  names?: ImportNames | null;
}

const stem = (p: string): string => (p.split("/").pop() || p).replace(/\.[^.]+$/, "");

/** One name per body, in the order of `perRoot` (bodies of root 0, then of root 1, …). */
export function importNames(bytes: Uint8Array | null, read: ReadResult, perRoot: number[], fallback: string): string[] {
  const names: string[] = [];
  let s: ReturnType<typeof stepStructure> | null = null;
  if (bytes && read.roots.length) { try { s = stepStructure(bytes); } catch (e) { s = null; } }
  const roots = read.roots.length ? read.roots : [{ entity: 0, shape: read.shape }];
  roots.forEach((r, i) => {
    const n = perRoot[i] || 0;
    const own = (s && rootName(s, r.entity)) || (roots.length > 1 ? `${fallback} ${i + 1}` : fallback);
    const pd = s ? s.definitionOf.get(r.entity) : undefined;
    const leaves = s && pd && s.children.get(pd)?.length ? leafParts(s, pd) : null;
    if (leaves && leaves.length === n) { for (const l of leaves) names.push(l.name); return; }
    // parts made of several solids: as many names per part as its shape has solids
    if (leaves && s && leaves.reduce((t, l) => t + (s!.solids.get(l.definition) || 0), 0) === n) {
      for (const l of leaves) { const c = s.solids.get(l.definition) || 0; for (let j = 0; j < c; j++) names.push(c === 1 ? l.name : `${l.name} ${j + 1}`); }
      return;
    }
    // one product of several solids: each solid's own name, when the file lists as many as were read
    const solids = s && pd && !leaves ? s.solidNames.get(pd) : undefined;
    const named = solids && solids.length === n ? solids : null;
    for (let j = 0; j < n; j++) names.push(n === 1 ? own : (named && named[j]) || `${own} ${j + 1}`);
  });
  return names;
}

export default defineFeature<ImportParams>({
  type: "import",
  title: "Import",
  icon: '<path class="f" d="M5 3h9l5 5v13H5z"/><path d="M5 3h9l5 5v13H5zM14 3v5h5"/><path d="M12 11v6M9.5 14.5L12 17l2.5-2.5"/>',
  toolbar: false,
  defaults: () => ({ file: null, split: "solids" }),
  schema: [
    { key: "split", label: "Bodies", kind: "enum", options: [{ value: "solids", label: "One per solid" }, { value: "one", label: "One body" }], hint: "Each solid of the file becomes a part, or the whole file is one part" },
  ],
  async evaluate(ctx: EvalContext, p: ImportParams) {
    const file = p.file;
    if (!file || !file.docId) throw ctx.fail("Choose a file to import.");
    const fileName = file.name || stem(file.path);
    const fid = ctx.feature.id;
    /** solid `i` of `count` as a body: the end of its id, and its faces' names */
    const called = (i: number, count: number) => { const c = importedBody(p.names, fid, i, count); return { suffix: c.suffix, faces: (_face: unknown, index: number) => c.face(index) }; };
    // Read before in this browser: the bodies come back from their B-rep, and the file is not downloaded
    // (kernel/ops/exchange-cache.ts).  Faces keep their order through BREP, so the names are the same.
    const cache = importCache(), key = importKey(file, p.split);
    if (cache) {
      const hit = await cache.get(key).catch(() => null);
      if (hit && hit.bodies.length) {
        const shapes: Shape[] = [];
        try {
          for (const b of hit.bodies) { const s = (ctx.oc as never as { BRepToolsWrapper: { Read(text: string): Shape } }).BRepToolsWrapper.Read(b.brep); if (!s || s.IsNull()) throw new Error("empty"); shapes.push(s); }
        } catch (e) { for (const s of shapes) { try { (s as never as { delete(): void }).delete(); } catch (x) { /* gone */ } } shapes.length = 0; }
        if (shapes.length) {
          shapes.forEach((shape, i) => { const c = called(i, shapes.length); ctx.addBody(shape, c.faces, { suffix: c.suffix, name: hit.bodies[i].name }); });
          if (hit.sheets) ctx.warn(`${hit.sheets} of the imported bodies ${hit.sheets === 1 ? "is a surface" : "are surfaces"}, not ${hit.sheets === 1 ? "a solid" : "solids"}.`);
          return;
        }
      }
    }
    const bytes = await projectFileBytes(file);
    const format = file.format || sniffFormat(file.path, bytes.subarray(0, 64));
    if (format !== "step" && format !== "brep") throw ctx.fail(`“${fileName}” is not a STEP or BREP file.`);
    let read: ReadResult;
    try { read = format === "step" ? readStep(ctx.k, bytes) : readBrep(ctx.k, bytes); }
    catch (e) { throw ctx.fail(e instanceof Error ? e.message : ctx.k.describe(e)); }
    // what is not handed to a body is deleted when this evaluation ends
    const loose: { delete(): void }[] = [read.shape as never, ...read.roots.map((r) => r.shape as never)];
    const keep = new Set<unknown>();
    try {
      let bodies: Shape[], perRoot: number[];
      if (p.split === "one") { bodies = [read.shape]; perRoot = read.roots.length ? read.roots.map((_r, i) => (i ? 0 : 1)) : [1]; }
      else if (read.roots.length > 1) {
        bodies = []; perRoot = [];
        for (const r of read.roots) { const b = bodiesOf(ctx.k, r.shape); bodies.push(...b); perRoot.push(b.length); }
        for (const b of read.bodies) loose.push(b as never);
      } else { bodies = read.bodies; perRoot = [bodies.length]; }
      if (!bodies.length) throw ctx.fail(`“${fileName}” has no solid or surface in it.`);
      const names = p.split === "one" ? [read.roots.length ? importNames(format === "step" ? bytes : null, read, read.roots.map(() => 1), stem(fileName))[0] : stem(fileName)] : importNames(format === "step" ? bytes : null, read, perRoot, stem(fileName));
      const sheets = bodies.filter((b) => b.ShapeType() !== (ctx.oc as never as { TopAbs_ShapeEnum: { TopAbs_SOLID: unknown } }).TopAbs_ShapeEnum.TopAbs_SOLID && p.split !== "one").length;
      bodies.forEach((shape, i) => {
        const c = called(i, bodies.length);
        keep.add(shape);
        ctx.addBody(shape, c.faces, { suffix: c.suffix, name: names[i] || `${stem(fileName)} ${i + 1}` });
      });
      if (cache) {
        // kept for the next time; a store that is full or refused is not an error
        try {
          const write = (ctx.oc as never as { BRepToolsWrapper: { Write(shape: Shape): string } }).BRepToolsWrapper;
          await cache.set(key, { v: 1, bodies: bodies.map((shape, i) => ({ brep: write.Write(shape), name: names[i] || `${stem(fileName)} ${i + 1}` })), sheets }).catch(() => undefined);
        } catch (e) { /* too large to write out: read the file again next time */ }
      }
      if (sheets) ctx.warn(`${sheets} of the imported bodies ${sheets === 1 ? "is a surface" : "are surfaces"}, not ${sheets === 1 ? "a solid" : "solids"}.`);
    } finally {
      for (const o of loose) if (!keep.has(o)) { try { o.delete(); } catch (e) { /* shared */ } }
    }
  },
});
