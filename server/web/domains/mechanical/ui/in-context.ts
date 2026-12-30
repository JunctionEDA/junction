// in-context.ts — a part studio takes an Edit in context request from an assembly (document/in-context.ts):
// when it opens with one waiting, and when one arrives while it is open.
import { featureDef, type PartStudio } from "./studio";
import { ASSEMBLY_CONTEXT_FEATURE } from "../features/assembly-context";
import { IN_CONTEXT_EVENT, inContextEdits, takeInContext } from "../document/in-context";
import { studioExtensions } from "./extensions";


studioExtensions.push((studio: PartStudio) => {
  const docId = studio.host.doc.docId;
  let timer: ReturnType<typeof setInterval> | undefined;
  const take = () => {
    const doc = studio.doc;
    if (!doc || !studio.getState().loaded) return false;
    const req = takeInContext(docId);
    if (!req) return true;
    const def = featureDef(ASSEMBLY_CONTEXT_FEATURE);
    if (!def) return true;
    if (!studio.getState().canEdit) { studio.host.toast("You can view this part studio only, so it cannot be edited in context.", 4000); return true; }
    const r = inContextEdits(doc, def, req);
    if (r.changes.length) studio.commit(r.changes);
    studio.selectFeature(r.featureId);
    studio.host.toast(`${r.added ? "Editing" : "Updated the context:"} ${req.instanceName} in ${req.assemblyName}. Its other parts are shown as references to model against.${req.notes.length ? " " + req.notes[0] : ""}`, 6000);
    return true;
  };
  // the document may still be loading: try until it is there (a few seconds at most)
  const start = () => { clearInterval(timer); let n = 0; timer = setInterval(() => { if (take() || ++n > 100) clearInterval(timer); }, 150); };
  const onEvent = (ev: Event) => { if ((ev as CustomEvent).detail?.docId === docId) start(); };
  window.addEventListener(IN_CONTEXT_EVENT, onEvent);
  start();
  return () => { clearInterval(timer); window.removeEventListener(IN_CONTEXT_EVENT, onEvent); };
});
