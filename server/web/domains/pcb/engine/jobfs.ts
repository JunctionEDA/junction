// engine/jobfs — what the engine workers and the Node host share to run a job: files into the module's file system,
// the job, and the files it wrote back out.
export interface EngineFS {
  mkdirTree(p: string): void; writeFile(p: string, d: string | Uint8Array): void;
  readFile(p: string, o: { encoding: "utf8" }): string; readFile(p: string): Uint8Array;
  unlink(p: string): void; rmdir(p: string): void; readdir(p: string): string[];
  stat(p: string): { mode: number }; isDir(mode: number): boolean; analyzePath(p: string): { exists: boolean };
}
/** One file a job wrote, by its path under the job's output folder. */
export interface JobFile { name: string; data: Uint8Array }
/** What jx_job answers (engine_jobs.h): kicad-cli's exit code and what the job reported. */
export interface JobAnswer { ok: boolean; code: number; error?: string; messages?: { severity: string; text: string }[]; outputs?: string[]; files?: { name: string; bytes: number }[]; report?: string; ms?: number; reloaded?: boolean;
  /** a project import ("import_project") stopped at its schematic step: the job the schematic engine runs next */
  need_schematic?: { job: string; input: string; output: string; project: string };
  /** "sch_import": the board's net names from the schematic */
  net_name_map?: Record<string, string>;
  /** schematic jobs: footprints a pin map named that the engine could not find, and where it looks for them */
  footprints_missing?: string[]; footprint_dir?: string }

/** Empty a folder of the engine's file system (and make it). */
/**
 * A request to the simulator's shared core (jx_sim in eeschema/wasm_engine/sch_engine_main.cpp); the host names
 * the root schematic, the engine reads the project around it.
 *   estimate:      { datasheets?: { ref: power facts }, netlist?: boolean }
 *                  -> { parts: [{ ref, kind, estimated, simulated, source, note, params, subckt, spice, line, item,
 *                       currents }], datasheets: [{ url, mpn, footprint, pins, refs }], netlist? }
 *   netlist:       { estimate?: boolean, datasheets?, sim_command?: boolean } -> { netlist, items, estimates }
 *   wire_currents: { sheet?: string, net?: string, nets?: string[], pins?: { "R1:1": A }, vectors?: { name: value },
 *                    estimate?: boolean } -> { segments: [{ uuid, start: [x, y], end: [x, y], net, current, dir }],
 *                    nets: { net: { unknown_pins, off_sheet, residual, boundaries } }, pins }   (mm, Y down)
 *   net_states:    { net: string (a net name or "U1:12") | nets: string[], sheet?, datasheets?, measured?: V }
 *                  -> { net, role, states: [{ name, kind, voltage, vmin?, vmax?, currents: [{ pin, current, note? }],
 *                       readings: [{ pin, label, reads, vil?, vih? }], conditions, estimated, source, matches? }],
 *                       notes }   (common/analysis/net_states.h; with nets: { results: { net: that } })
 */
export interface SchSimRequest { op: "estimate" | "netlist" | "wire_currents" | "net_states"; [key: string]: unknown }

export function clearDir(FS: EngineFS, dir: string): void {
  if (FS.analyzePath(dir).exists) {
    for (const n of FS.readdir(dir)) {
      if (n === "." || n === "..") continue;
      const p = dir + "/" + n;
      if (FS.isDir(FS.stat(p).mode)) { clearDir(FS, p); FS.rmdir(p); } else FS.unlink(p);
    }
  } else FS.mkdirTree(dir);
}
/** Files into the engine's file system, by path under `root` (folders are made as needed). */
export function putFiles(FS: EngineFS, root: string, files: Record<string, string | ArrayBuffer | Uint8Array> | undefined): void {
  for (const [name, data] of Object.entries(files || {})) {
    const p = root + "/" + name.replace(/^\/+/, ""), cut = p.lastIndexOf("/");
    if (cut > 0) FS.mkdirTree(p.slice(0, cut));
    FS.writeFile(p, typeof data === "string" ? data : data instanceof Uint8Array ? data : new Uint8Array(data));
  }
}
/**
 * Run one job (`run` is jx_job) with its output under /out and its extra input files under /in, and read back what
 * it wrote.  A request's "output" is a path under /out ("" for the folder itself); its "input", when given, a path
 * under /in.
 */
export function runJob(FS: EngineFS, run: (json: string) => string, request: Record<string, unknown>, inputs?: Record<string, string | ArrayBuffer | Uint8Array>, outFiles?: Record<string, string | ArrayBuffer | Uint8Array>): { answer: JobAnswer; files: JobFile[] } {
  // outFiles: what an earlier step of the same job wrote (a project import's schematic step), back under /out
  clearDir(FS, "/out"); clearDir(FS, "/in"); putFiles(FS, "/in", inputs); putFiles(FS, "/out", outFiles);
  const req: Record<string, unknown> = { ...request, output: "/out/" + String(request.output || ""), list: "/out" };
  if (typeof request.input === "string" && request.input) req.input = "/in/" + request.input;
  const answer = JSON.parse(run(JSON.stringify(req))) as JobAnswer;
  const files: JobFile[] = (answer.files || []).map((f) => ({ name: f.name, data: FS.readFile("/out/" + f.name) }));
  clearDir(FS, "/out"); clearDir(FS, "/in");
  return { answer, files };
}

type StepRun = { answer: JobAnswer; files: JobFile[] };
/**
 * A project import (`kicad-cli import`, common/jobs/project_import.cpp) across the two engines.  The board engine runs
 * the import ("import_project"); its schematic step belongs to the schematic engine, so the board engine stops there
 * and names the job (need_schematic).  That job runs on the schematic engine (it writes the schematic, its libraries
 * and the project file with its sheets), what it wrote goes back beside the project on the board engine with its
 * answer, and the import runs again from the start: the board steps run again and the schematic step takes the answer.
 * `names` are the input files (under /in on both engines), `stem` the project's name.
 */
export async function importProjectSteps(names: string[], stem: string,
  pcb: (request: Record<string, unknown>, outFiles: Record<string, Uint8Array>) => Promise<StepRun>,
  sch: (request: Record<string, unknown>) => Promise<StepRun>): Promise<StepRun> {
  const answers: { code: number; net_name_map: Record<string, string> }[] = [], outFiles: Record<string, Uint8Array> = {};
  const messages: NonNullable<JobAnswer["messages"]> = [];
  const rel = (p: string, dir: string): string => p.replace(new RegExp("^/" + dir + "/"), "");
  for (let step = 0; step < 4; step++) {
    const r = await pcb({ job: "import_project", inputs: names.map((n) => "/in/" + n), output: stem, sch_answers: answers }, outFiles);
    const need = r.answer.need_schematic;
    if (!need) return { answer: { ...r.answer, messages: [...messages, ...(r.answer.messages || [])] }, files: r.files };
    const s = await sch({ job: need.job, input: rel(need.input, "in"), output: rel(need.output, "out"), project: rel(need.project, "out") });
    messages.push(...(s.answer.messages || []));
    answers.push({ code: s.answer.code, net_name_map: s.answer.net_name_map || {} });
    for (const f of s.files) outFiles[f.name] = f.data;
  }
  throw new Error("the project import did not finish");
}
