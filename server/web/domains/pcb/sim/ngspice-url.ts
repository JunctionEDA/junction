// ngspice-url — where the page loads the WebAssembly ngspice from: served by src/pcm.rs runtime() (static/dist/pyodide
// in the build, /usr/local/share/kicad-collab/pyodide in the image), which lets browsers keep it a day: the query
// names the engine's build and the module's revision, so a deploy that changes either is not answered from
// yesterday's cache.  The simulator frame and KIBIS's KU / KD runs (editor/export-netlist.ts) load it from here.
import ngspiceBuild from "../../../../vendor/ngspice/build-meta.json";
import { NGSPICE_MODULE_REVISION } from "../plugins/ngspice-revision";

export const NGSPICE_URL = `/static/pyodide/ngspice.mjs?v=${ngspiceBuild.sha256.slice(0, 12)}-${NGSPICE_MODULE_REVISION}`;
