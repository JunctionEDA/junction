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
export interface JobAnswer { ok: boolean; code: number; error?: string; messages?: { severity: string; text: string }[]; outputs?: string[]; files?: { name: string; bytes: number }[]; report?: string; ms?: number; reloaded?: boolean }

/** Empty a folder of the engine's file system (and make it). */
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
export function runJob(FS: EngineFS, run: (json: string) => string, request: Record<string, unknown>, inputs?: Record<string, string | ArrayBuffer | Uint8Array>): { answer: JobAnswer; files: JobFile[] } {
  clearDir(FS, "/out"); clearDir(FS, "/in"); putFiles(FS, "/in", inputs);
  const req: Record<string, unknown> = { ...request, output: "/out/" + String(request.output || ""), list: "/out" };
  if (typeof request.input === "string" && request.input) req.input = "/in/" + request.input;
  const answer = JSON.parse(run(JSON.stringify(req))) as JobAnswer;
  const files: JobFile[] = (answer.files || []).map((f) => ({ name: f.name, data: FS.readFile("/out/" + f.name) }));
  clearDir(FS, "/out"); clearDir(FS, "/in");
  return { answer, files };
}
