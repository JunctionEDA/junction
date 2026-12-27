// live.ts — what keeps an OPEN part studio in step with the rest of its project, on its own page:
//
//   project variables   the studio is rebuilt when one changes (document/project-variables.ts)
//   Derived features    their source part studios are read live and handed to the worker (document/derived-sources.ts)
//   the configuration   the one this person looks at, kept per document in this browser and never stored in the
//                       document (document/configurations.ts setViewConfiguration)
//
// A studio extension (ui/studio.ts studioExtensions): imported for its effect by the panels that show these
// things (panels/variables.tsx, panels/configurations.tsx).  Everything else that builds a part studio (an
// assembly, the assistant's host) does the same with its own DerivedFeed and choice.
import { loadSolver } from "../sketch/solver/load";
import { startedSolver } from "../sketch/solver/solve";
import { type PartStudio } from "../ui/studio";
import { studioExtensions } from "../ui/extensions";
import { hasConfigurations, minimalChoice, resolveChoice, setViewConfiguration, viewConfigurationOf, type ConfigChoice } from "./configurations";
import { DerivedFeed } from "./derived-sources";
import { watchProjectVariables } from "./project-variables";
import { projectVariablesFor, sketchesFollow } from "./variables";

const storeKey = (docId: string): string => `junction.cad.configuration.${docId}`;
function stored(docId: string): ConfigChoice | null {
  try { const v = JSON.parse(localStorage.getItem(storeKey(docId)) || "null"); return v && typeof v === "object" && !Array.isArray(v) ? (v as ConfigChoice) : null; } catch (e) { return null; }
}
const choices = new WeakMap<PartStudio, ConfigChoice | null>();
const listeners = new Set<() => void>();
/** Hear when the configuration in view changes (a panel redraws). */
export const subscribeViewConfiguration = (fn: () => void): (() => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };

/** The configuration this person looks at a studio in: every input with its value. */
export function viewChoice(studio: PartStudio): ConfigChoice { const doc = studio.doc; return doc ? resolveChoice(doc, choices.get(studio) || null) : {}; }
/** Look at the studio in another configuration.  Nothing is stored in the document: the model here is rebuilt. */
export function setViewChoice(studio: PartStudio, choice: ConfigChoice | null): void {
  const doc = studio.doc;
  const least = doc && choice ? minimalChoice(doc, choice) : null;
  choices.set(studio, least);
  try { if (least) localStorage.setItem(storeKey(studio.host.doc.docId), JSON.stringify(least)); else localStorage.removeItem(storeKey(studio.host.doc.docId)); } catch (e) { /* private mode: the choice lasts as long as the page */ }
  if (doc) setViewConfiguration(doc, least);
  studio.scheduleRegen(true);
  for (const fn of Array.from(listeners)) fn();
}

studioExtensions.push((studio) => {
  const docId = studio.host.doc.docId;
  const name = (id: string): string => { const d = (studio.host.docs || []).find((x) => x.docId === id); return d ? (d.path.split("/").pop() || d.path).replace(/\.jpart$/i, "") : "a part studio that is no longer in the project"; };
  const feed = new DerivedFeed({ self: docId, signedIn: studio.host.signedIn, changed: () => studio.scheduleRegen(), nameOf: name });
  studio.inputFilters.push(feed.filter);
  choices.set(studio, stored(docId));

  // sketches whose dimensions follow a project variable or a configuration are solved when they are built, which
  // needs the solver: start it once such a studio is open, then build again
  let solving = false;
  const needSolver = () => {
    const doc = studio.doc;
    if (solving || startedSolver() || !doc || !sketchesFollow(doc) || !(projectVariablesFor(doc).length || hasConfigurations(doc))) return;
    solving = true;
    void loadSolver().then(() => studio.scheduleRegen(), () => { /* the sketches keep their stored shape */ });
  };
  // the choice belongs to the document object the studio shows (the live one, or an earlier version)
  let bound: unknown = null;
  const bind = () => {
    const doc = studio.doc;
    if (!doc) return;
    if (doc !== bound || viewConfigurationOf(doc) !== (choices.get(studio) || null)) { bound = doc; setViewConfiguration(doc, choices.get(studio) || null); }
    needSolver();
  };
  bind();
  const stopState = studio.subscribe(bind);
  const stopVars = watchProjectVariables(() => { needSolver(); studio.scheduleRegen(); for (const fn of Array.from(listeners)) fn(); });
  return () => { stopState(); stopVars(); feed.close(); const i = studio.inputFilters.indexOf(feed.filter); if (i >= 0) studio.inputFilters.splice(i, 1); };
});
