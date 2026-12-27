// keyparam.ts — the one number a feature's row shows after its name, muted, in mono ("16 mm", "r 3", "⌀ 5",
// "× 4", "90°"), so that the tree says what each feature is without opening it (information scent: R23, R24).
// Pure: from the feature's type, its params and its schema, in the document's units.
import type { ParamField } from "../../core/feature";
import { DEFAULT_UNITS, fieldText, fieldUnit, quantityOf, type Units } from "../../document/units";

/** the field that tells most about a feature of these types, before the first number field of its schema */
const PREFERRED: { readonly [featureType: string]: readonly string[] } = {
  extrude: ["depth"], revolve: ["angle"], fillet: ["radius", "width"], chamfer: ["distance"], shell: ["thickness"],
  hole: ["diameter"], thicken: ["thickness"], draft: ["angle"], "linear-pattern": ["count"], "circular-pattern": ["count"],
  offset: ["distance"], plane: ["offset", "distance"],
};

/** types whose numbers are placement, not what the feature is */
const NONE = new Set(["board-reference", "sketch", "import", "mate-connector"]);

/** "16 mm", "r 3", "⌀ 5", "× 4", "45°": the row's key parameter, or null when it has none worth showing. */
export function keyParam(featureType: string, params: { readonly [k: string]: unknown } | undefined, schema: readonly ParamField[] | undefined, u: Units = DEFAULT_UNITS): string | null {
  if (!params || !schema || !schema.length || NONE.has(featureType)) return null;
  const numbers = schema.filter((f): f is ParamField & { kind: "number" } => f.kind === "number" && (!f.visible || f.visible(params as never)) && typeof params[f.key] === "number" && Number.isFinite(params[f.key] as number));
  if (!numbers.length) return null;
  // a fillet measured by its width says the width
  const prefer = featureType === "fillet" && params.measure === "width" ? ["width"] : PREFERRED[featureType] || [];
  const chosen = prefer.map((k) => numbers.find((f) => f.key === k)).find(Boolean);
  // without a field of its own, the first number that is not nought (an offset of 0 says nothing)
  const field = chosen || numbers.find((f) => params[f.key] !== 0);
  if (!field) return null;
  const q = quantityOf(field.unit), value = params[field.key] as number;
  const text = fieldText(value, q, u), unit = fieldUnit(q, u);
  const key = field.key.toLowerCase();
  if (q === "none") return /count|instances|copies|number/.test(key) ? `× ${text}` : text;
  if (/diameter/.test(key)) return `⌀ ${text}`;
  if (/radius/.test(key)) return `r ${text}`;
  return unit === "°" ? `${text}°` : `${text} ${unit}`;
}
