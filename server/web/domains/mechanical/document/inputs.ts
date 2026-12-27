// inputs.ts — a part studio document as the modelling worker's input.  THE one place that is worked out:
// the part studio's own page, an assembly drawing an instance, Compare, the history view, the assistant's host,
// the board editor's enclosure and anything else that rebuilds a studio all call `studioInputs`, so they all
// build the same model.
//
//   features of the document, in order            (document/format.ts featuresOf, featureInputs)
//   numbers typed as expressions follow variables  (document/variables.ts resolveInputs)
//   sketch dimensions typed as expressions too      (the same; the sketch is solved again when one changed)
//   folders and conditions suppress features       (document/folders.ts suppressionOf)
//   input filters, in order                        what a feature needs that is not in this document: the Board
//                                                  feature's board (`$board`), read live from another document.
//                                                  The page's is board/link.ts; everything else uses
//                                                  board/feed.ts BoardFeed.
import type { ItemDoc } from "../../../shared/itemdoc/itemdoc";
import type { FeatureInput } from "../kernel/protocol";
import { featureInputs, featuresOf, rollbackIndex, type FeatureItem } from "./format";
import { plainSuppression, suppressionOf } from "./folders";
import type { SketchSolver } from "../sketch/solver/solve";
import { factorsOf, lookupOf, resolveInputs, variableValues, variablesOf } from "./variables";

/** Called on the worker's input just before a regeneration; may return a changed copy.  What it adds is never stored. */
export type InputFilter = (inputs: FeatureInput[]) => FeatureInput[];

export interface StudioInput { features: FeatureInput[]; /** how many of them are built: the rollback bar's place */ rollback: number }

export interface StudioInputOptions {
  /** the feature list to build in place of the document's own (a page lays the open dialog's draft over it) */
  features?: FeatureItem[];
  /** the rollback to use with `features` */
  rollback?: number;
  filters?: readonly InputFilter[];
  /** the sketch solver, for sketches whose dimensions follow variables; left out: the one that has started, if any */
  solver?: SketchSolver | null;
}

/** What a worker is given to build this part studio. */
export function studioInputs(doc: ItemDoc, o: StudioInputOptions = {}): StudioInput {
  const features = o.features || featuresOf(doc);
  const rollback = o.features && o.rollback !== undefined ? o.rollback : rollbackIndex(doc, features);
  const vv = variableValues(variablesOf(doc));
  let inputs = resolveInputs(featureInputs(features), vv.values, vv.dims, { solver: o.solver, factors: factorsOf(doc) });
  // a suppressed folder and a condition that holds suppress like the feature's own switch (document/folders.ts)
  if (!plainSuppression(doc, features)) {
    const why = suppressionOf(doc, features, lookupOf(vv));
    inputs = inputs.map((f) => (!f.suppressed && why.get(f.id)?.suppressed ? { ...f, suppressed: true } : f));
  }
  for (const filter of o.filters || []) inputs = filter(inputs);
  return { features: inputs, rollback };
}
