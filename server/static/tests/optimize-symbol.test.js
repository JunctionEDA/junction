// The CI launcher runs .test.js files. Exercise the proposal and editor TypeScript in memory.
const { webPath } = require("./web-path");
const { outputFiles } = require("esbuild").buildSync({
  entryPoints: [webPath("ai/optimize-symbol.test.ts")],
  platform: "node", format: "cjs", bundle: true, write: false,
  logOverride: { "commonjs-variable-in-esm": "silent" },
});
new Function("require", outputFiles[0].text)(require);
