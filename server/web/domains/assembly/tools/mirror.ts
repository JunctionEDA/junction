// Mirror the selected instances across one of the assembly's planes: a copy of each on the other side.  A part
// that is its own mirror image is mirrored exactly; one that has a hand is placed and the person is told.
import { defineAssemblyTool } from "../core/tool";
import { mirrorInstances } from "../model/mirror";

const NORMALS: { [k: string]: [number, number, number] } = { yz: [1, 0, 0], xz: [0, 1, 0], xy: [0, 0, 1] };

export default defineAssemblyTool({
  id: "mirror", title: "Mirror", hint: "A copy of the selected instances on the other side of a plane.", section: "pattern", order: 40, keep: 30, menu: "Pattern",
  keywords: "mirror reflect symmetric symmetry opposite hand left right copy",
  icon: '<path d="M12 3v18" stroke-dasharray="2.5 2"/><path class="f" d="M9 7v10L4 14.5v-5z"/><path d="M9 7v10L4 14.5v-5z"/><path d="M15 7v10l5-2.5v-5z"/>',
  disabled: (a) => (!a.getState().canEdit ? "View-only access" : a.selectedInstances().length ? null : "Select an instance first"),
  run: (a) => {
    const ids = a.selectedInstances().map((i) => i.id);
    a.ask({
      iconId: "asm:mirror", title: "Mirror",
      fields: [{ key: "plane", label: "Plane", kind: "choice", value: "yz", options: [{ value: "yz", label: "YZ: left to right" }, { value: "xz", label: "XZ: front to back" }, { value: "xy", label: "XY: top to bottom" }] }, { key: "at", label: "Through", kind: "number", value: 0, unit: "mm" }],
      accept: (v) => {
        const doc = a.doc, n = NORMALS[String(v.plane || "").trim().toLowerCase()];
        if (!doc || !n) { a.host.toast("The plane is yz, xz or xy.", 3000); return; }
        const at = Number(v.at) || 0, placed = a.placed();
        const made = mirrorInstances(doc, ids, { origin: [n[0] * at, n[1] * at, n[2] * at], normal: n }, (i) => { const p = placed.find((x) => x.item.id === i.id); return p && p.pieces.length === 1 ? p.pieces[0].mesh : null; });
        if (a.commit(made.changes)) {
          a.select(made.items.map((x) => x.id));
          if (made.inexact.length) a.host.toast(`${made.inexact.length} of them ${made.inexact.length === 1 ? "is" : "are"} not ${made.inexact.length === 1 ? "its" : "their"} own mirror image: the cop${made.inexact.length === 1 ? "y is" : "ies are"} the same hand. Mirror the part in its part studio and Replace the copy.`, 7000);
        }
      },
    });
  },
});
