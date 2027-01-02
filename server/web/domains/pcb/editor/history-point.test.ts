// npm run test:history-point
import type { HistoryAt, VersionInfo } from "../../../shared/store";
import { HistoryPoint, type HistoryBase } from "./history-point";

function check(ok: unknown, message: string): void {
  if (!ok) throw new Error(message);
}

async function run(): Promise<void> {
  const anchor: HistoryAt = { docId: "root", seq: 5 };
  let resolutions = 0;
  const resolve = async (selected: HistoryAt) => {
    check(selected === anchor, "navigation must resolve against the original edit");
    resolutions++;
    return [anchor, { docId: "child", seq: 0 }, { docId: "pcb", seq: 9 }];
  };
  const reads: string[] = [];
  const baseFor = async (docId: string, seq: number): Promise<HistoryBase> => {
    reads.push(docId + "/" + seq);
    return { snapSeq: 0, file: docId, head: 10, upto: 10, ops: Array.from({ length: 10 }, (_, i) => ({ seq: i + 1, changes: [] })) };
  };
  const point = new HistoryPoint(anchor, null, resolve, baseFor);
  const root = await point.read("root");
  check(root.ops.length === 5 && !resolutions, "scrubbing one file uses its own sequence");
  const [child, pcb, same] = await Promise.all([point.read("child"), point.read("pcb"), point.read("child")]);
  check(child === same && child.seq === 0 && !child.ops.length, "a new sheet can be at its initial snapshot");
  check(pcb.seq === 9 && pcb.ops.length === 9 && (await point.read("root")) === root, "round trip across documents keeps the same point");
  check(resolutions === 1 && reads.length === 3, "the hierarchy and the canvas share one project lookup and one read per file");
  check(await point.read("later").then(() => false, () => true) && reads.length === 3, "a file added later never falls back to live");

  // Two saved versions can have the very same root sequence and different boards.
  const saved = (id: string, boardSeq: number): VersionInfo => ({
    id, name: id, kind: "named", author: null, description: "", createdAt: "2026-05-31T00:00:00Z",
    docs: [{ ...anchor, path: "root.kicad_sch", snapSeq: 0 }, { docId: "pcb", seq: boardSeq, path: "root.kicad_pcb", snapSeq: 0 }],
  });
  const first = new HistoryPoint(anchor, saved("first", 4), resolve, baseFor);
  const second = new HistoryPoint(anchor, saved("second", 6), resolve, baseFor);
  check(first.key !== second.key && (await first.read("pcb")).seq === 4 && (await second.read("pcb")).seq === 6, "saved versions use their own per-file sequences");
  check(await first.read("child").then(() => false, () => true) && resolutions === 1, "a saved version never guesses from the edit timestamp");

  let attempt = 0;
  const retry = new HistoryPoint(anchor, null, async at => {
    if (!attempt++) throw new Error("offline");
    return resolve(at);
  }, baseFor);
  check(await retry.read("pcb").then(() => false, () => true), "failure is reported");
  check((await retry.read("pcb")).seq === 9, "retrying the same point after an error works");
  console.log("Project history points passed.");
}
void run();
