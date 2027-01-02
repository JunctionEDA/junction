// npm run test:sheet-path
import { pcbsOf, sheetWritePath } from "../../../platform/doctabs/pcbs";
import { sheetAtPath, sheetPath } from "../sheet-path";
import { rootSchematicOf, topLevelSheetsOf } from "./bootpick";
import { bindPcb, installPathScope, scopeKey, viewOf } from "./pcbscope";
import { E } from "./state";

function check(ok: unknown, message: string): void {
  if (!ok) throw new Error(message);
}

const docs = [
  "sensor/main.kicad_sch", "main.kicad_pro", "main.kicad_sch", "power.kicad_sch",
  "sensor/power.kicad_sch", "motor/power.kicad_sch",
  "daughter/main.kicad_pro", "daughter/main.kicad_sch", "daughter/power.kicad_sch",
].map(path => ({ path, docId: "id/" + path, docType: path.split(".").pop()! }));
const pcbs = pcbsOf(docs);
const [root, daughter] = pcbs;
const view = () => viewOf(docs, "p", "test").docs;
const resolve = (parent: string, file: string) => sheetAtPath(view(), parent, file)?.docId;

async function run(): Promise<void> {
  bindPcb("p", root);
  const rootScope = scopeKey("p");
  check(root.schematic?.docId === "id/main.kicad_sch" && rootSchematicOf(view(), view())?.docId === root.schematic.docId, "pick the root beside its project");
  check(resolve("sensor/main.kicad_sch", "power.kicad_sch") === "id/sensor/power.kicad_sch", "resolve beside the parent");
  check(resolve("sensor/main.kicad_sch", "..\\motor\\power.kicad_sch") === "id/motor/power.kicad_sch", "explicit relative reference");
  check(!resolve("absent/main.kicad_sch", "power.kicad_sch"), "missing child must not open the root sheet of the same name");
  check(!resolve("main.kicad_sch", "daughter/power.kicad_sch"), "nested PCB is invisible");
  check(!resolve("main.kicad_sch", "../power.kicad_sch"), "escaping reference must not resolve at root");
  check(!resolve("main.kicad_sch", "/power.kicad_sch"), "absolute paths must not alias a relative sheet");
  const unique = docs.filter(d => d.path === "sensor/power.kicad_sch");
  check(!sheetAtPath(unique, "main.kicad_sch", "power.kicad_sch"), "even a unique basename is insufficient");
  const tops = topLevelSheetsOf({ schematic: { top_level_sheets: [{ filename: "../power.kicad_sch" }, { filename: "./sensor/power.kicad_sch" }] } }, view(), view());
  check(tops.length === 1 && tops[0].doc.path === "sensor/power.kicad_sch", "top-level entries use their complete path");
  check(sheetPath("../common/main.kicad_sch", "./power.kicad_sch") === "../common/power.kicad_sch", "explicit shared references stay outside");
  check(sheetWritePath("", "daughter/../daughter/power.kicad_sch", pcbs) === null, "cannot write into a nested PCB");
  check(sheetWritePath("daughter", "../power.kicad_sch", pcbs) === null, "cannot write into the parent PCB");
  check(sheetWritePath("", "daughter2/power.kicad_sch", pcbs) === "daughter2/power.kicad_sch", "match directory boundaries");
  const sent: string[] = [];
  let reply = "";
  Object.assign(globalThis, { location: { href: "https://example.invalid/" }, window: {
    fetch: async (_url: string, init: RequestInit) => {
      const path = JSON.parse(String(init.body)).path;
      sent.push(path);
      return Response.json({ docId: "id/" + path, path: reply || path, existing: false });
    },
  } });
  let available = pcbs;
  installPathScope(() => available);
  const create = (path: string) => window.fetch("/api/projects/p/docs", { method: "POST", body: JSON.stringify({ path, docType: "kicad_sch" }) });
  check(!(await create("daughter/new.kicad_sch")).ok && !sent.length, "root editor cannot create in a nested PCB");
  bindPcb("p", daughter);
  const daughterScope = scopeKey("p");
  check(rootScope !== daughterScope, "cross-probing keeps the same reference on different PCBs separate");
  check(resolve("main.kicad_sch", "power.kicad_sch") === "id/daughter/power.kicad_sch", "switching PCB picks its own matching sheet");
  check(!(await create("../power.kicad_sch")).ok && !sent.length, "out-of-scope sheet never reaches the network");
  check(!(await create("../daughter/power.kicad_sch")).ok && !sent.length, "no path leaving and re-entering the PCB");
  available = [{ ...daughter, key: "replacement" }];
  check(!(await create("power.kicad_sch")).ok && !sent.length, "cannot edit after the folder changes owners");
  available = pcbs;
  const res = await create("sub/power.kicad_sch");
  check(res.ok && (await res.json()).path === "sub/power.kicad_sch" && sent[0] === "daughter/sub/power.kicad_sch", "create under the board once and expose its local path");
  reply = "power.kicad_sch";
  check(!(await create("power.kicad_sch")).ok, "wrong-folder response is never handed to a writer");
  E.history = { point: { key: "saved" } };
  check(scopeKey("p") !== daughterScope, "historical selections do not reach the live PCB");
  check(!(await create("missing.kicad_sch")).ok && sent.length === 2, "history cannot create a missing sheet");
  E.history = null;
  check(scopeKey("p") === daughterScope, "returning to current restores the live probe scope");
  console.log("Sheet paths passed.");
}
void run();
