// feature-extras.tsx — what a feature's Properties form shows beyond the fields its schema lists (FeatureDialog.tsx):
// a box drawn by code of its own for a feature whose numbers are better read and changed as a table, under the
// generated fields.  `replaces` are the schema's fields the box stands in for: the generated form leaves them out
// (the value is still the feature's parameter, written by the box).
//
// A feature file stays free of form code (core/feature.ts): the box lives under panels/ with a leading
// underscore, so the panel registry leaves it alone, and is listed here by feature type.
import type { ReactNode } from "react";
import { BoardOpeningsBox } from "../panels/_board-openings";
import type { PartStudio } from "./studio";

export interface FeatureExtra {
  /** the fields of the schema this box draws instead */
  replaces?: string[];
  render(studio: PartStudio): ReactNode;
}

export const FEATURE_EXTRAS: { [featureType: string]: FeatureExtra } = {
  "board-openings": { replaces: ["overrides"], render: (studio) => <BoardOpeningsBox studio={studio} /> },
};
