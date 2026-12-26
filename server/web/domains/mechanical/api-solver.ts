// api-solver.ts — the sketch constraint solver, for another domain that builds part studios itself (an assembly's
// part source).  Kept apart from api.ts because importing it carries the solver's WebAssembly (0.5 MB) into the
// bundle: only a builder that must solve sketches whose dimensions follow a project variable or a configuration
// (document/variables.ts followVariables) needs it.  `studioInputs` uses the solver once it has started.
export { loadSolver as loadSketchSolver } from "./sketch/solver/load";
