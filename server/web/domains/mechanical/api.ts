// api.ts — what other domains may import from the mechanical domain.  Anything not exported here is internal
// and may change without notice (server/web/README.md: a domain never imports another domain's internals).
//
// An assembly uses these to read a part studio and show its bodies: open the document with ItemDocSession
// (web/shared/itemdoc/sync.ts, expectKind PART_STUDIO_KIND), turn it into worker input with `studioInputs`
// (never by hand: it applies the variables and takes the filters that supply what is not in the document, as
// BoardFeed supplies a Board feature's board), regenerate with a KernelClient, and draw each BodyResult's mesh.
export { PART_STUDIO_EXT, PART_STUDIO_KIND, featureInputs, featuresOf, rollbackIndex, studioOf, type FeatureItem, type StudioItem } from "./document/format";
export { studioInputs, type InputFilter, type StudioInput, type StudioInputOptions } from "./document/inputs";
export { BoardFeed, BOARD_FEATURE_TYPE, loneBoard, type BoardFeedOptions } from "./board/feed";
// reuse: a Derived feature's source part studios (a filter, like the boards'), the project's variables, and
// configurations (a choice goes to studioInputs as `configuration`); document/derived-sources.ts,
// project-variables.ts, configurations.ts
export { DerivedFeed, DERIVED_FEATURE_TYPE, type DerivedFeedOptions } from "./document/derived-sources";
export { projectVariablesFor, watchProjectVariables } from "./document/project-variables";
export { bindProjectVariables, projectVariablesOf, sketchesFollow } from "./document/variables";
export { CONFIG_INPUT_TYPE, choiceKey, choiceLabel, chosenValues, configInputsOf, configurationsJson, hasConfigurations, minimalChoice, optionsOf, parseChoice, resolveChoice, type ConfigChoice, type ConfigColumn, type ConfigInput, type ConfigTarget } from "./document/configurations";
// the assistant's `configure` edit, the same for a part studio and an assembly
export { planConfigure } from "./mcp/configure";
// (the sketch solver, for a builder that must solve such sketches itself, is in api-solver.ts: it carries the solver's WebAssembly)
export { startedSolver as startedSketchSolver } from "./sketch/solver/solve";
// a board as it looks, for another 3D editor that places one (an assembly): board/README.md
export { BoardDisplay } from "./board/display";
export type { BoardDelta, BoardReader } from "./board/model";
// a part of that board moved from the model (boardmove/): a board as something a part can be moved on
export type { MovableBoard } from "./boardmove/board";
export { KernelClient, type KernelOptions, type KernelState } from "./kernel/client";
export type { BodyMesh, BodyResult, FeatureInput, FeatureReport, FeatureStatus, RegenResult, SketchView } from "./kernel/protocol";
export { DEFAULT_PLANES, add, cross, dot, isGeomRef, length, normalize, scale, sub, toPlane, toWorld, type DefaultPlaneId, type Frame, type GeomKind, type GeomRef, type PlaneRef, type Vec2, type Vec3 } from "./core/geometry";
export type { ParamField } from "./core/feature";
export { densities, materialOf, materialsOf, type Material } from "./document/mass-materials";
// how a part studio's parts look (colour, metalness, roughness, opacity, the finish a rendered picture uses)
export { looksOf, type BodyLook } from "./document/appearance-items";
export { appearanceOf, finishOf, surfaceLookOf } from "./document/materials-library";
// the names people gave a part studio's bodies in its parts list: pass a regeneration's bodies through `namedBodies`
export { namedBodies, partNamesOf } from "./document/part-items";
// the board link (boardlink/): the link item a part studio drives a board with, as the board editor reads it
export * from "./boardlink/api";
// Live presence for another domain's 3D editor (who is here, pointers, views, Follow): collab/attach.tsx.
export { mountViewportCollab, type ViewportCollabOptions } from "./collab/attach";
export type { Collab, CollabHost, CollabState, LocalPresence } from "./collab/collab";
export type { CadPresence, Collaborator, SelRef } from "./collab/presence";
// The view cube, for another 3D editor's React frame, is in api-ui.ts (kept apart so that importing this file pulls
// in no React).
// The point of the model a comment on a part studio was started at, out of the two integers the platform stores.
export { unpackPoint3 } from "./collab/anchor";
// A ZIP archive of files (pure), for an export of several files at once.
export { zip } from "./kernel/ops/exchange-zip";

// An earlier version: which change every document of the project was at then, and a board read as it was
// (history/state.ts, history/frozen-board.ts), for the assembly's earlier view.
export { boardsText, projectStateAt, seqAt, timeOf, type ProjectState } from "./history/state";
export { frozenSocket, type FrozenSocket, type SeqOf } from "./history/frozen-board";
// Edit in context (document/in-context.ts, features/assembly-context.ts): the assembly page hands a request over
export { requestInContext, inContextEdits, type InContextRequest } from "./document/in-context";
export { ASSEMBLY_CONTEXT_FEATURE } from "./features/assembly-context";
