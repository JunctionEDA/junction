// std-fetch.mjs: gets the files of Onshape's FeatureScript standard library (MIT, PTC Inc.) that the tests run with
// into ./std, unchanged, and writes ./std/names.txt: every name the whole library exports, so that a test can see when
// one of ours is taken.  Needed only for a newer version of the library:  node std-fetch.mjs [folder with a full copy]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "./fs/parse.mjs";

const MIRROR = "https://raw.githubusercontent.com/javawizard/onshape-std-library-mirror/main/";
const FILES = `attributes booleanHeuristics booleanoperationtype.gen boundingtype.gen box common constrainttype.gen containers context coordSystem curveGeometry error
  errorstringenum.gen evaluate feature featureList featurescriptversionnumber.gen geomOperations manipulator manipulatorstyleenum.gen manipulatortype.gen
  math mathUtils matrix matrixWithUnits primitives properties propertytype.gen query sketch string surfaceGeometry tabReferences transform uihint.gen units valueBounds
  vector`.split(/\s+/).map((f) => f + ".fs");
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), "std"), from = process.argv[2];
const text = async (f) => { if (from) return fs.readFileSync(path.join(from, f), "utf8"); const r = await fetch(MIRROR + f); if (!r.ok) throw new Error(`${f}: ${r.status}`); return r.text(); };

fs.mkdirSync(out, { recursive: true });
for (const f of FILES) fs.writeFileSync(path.join(out, f), await text(f));
// everything common.fs gives to a Feature Studio
const seen = new Map(), todo = ["common.fs"];
while (todo.length) { const f = todo.pop(); if (seen.has(f)) continue; const m = parse(await text(f), f); seen.set(f, m.decls.filter((d) => d.exported).map((d) => d.name)); for (const i of m.imports) if (i.exported && !i.ns) todo.push(i.path.replace("onshape/std/", "")); }
fs.writeFileSync(path.join(out, "names.txt"), [...seen].sort(([a], [b]) => a < b ? -1 : 1).map(([f, n]) => f + ": " + [...new Set(n)].filter((x) => !x.startsWith("operator")).sort().join(" ")).join("\n") + "\n");
console.log(`${FILES.length} files, ${seen.size} modules with ${[...seen.values()].flat().length} names`);
