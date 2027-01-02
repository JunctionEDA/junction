// The CI launcher runs .test.js files. Exercise the host and editor TypeScript in memory.
const { webPath } = require("./web-path");
const { outputFiles } = require("esbuild").buildSync({
  entryPoints: [webPath("mcp/schematic-verification.test.ts")],
  platform: "node", format: "cjs", bundle: true, write: false,
  logOverride: { "commonjs-variable-in-esm": "silent" },
});
new Function("require", outputFiles[0].text)(require);
