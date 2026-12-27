// registry.ts — the engineering domains Junction covers or plans to cover, and what each one claims.
//
// A domain is one kind of design work with its own documents, editor and tools: electronics (schematic and
// board), mechanical CAD, assemblies, physics simulation, chip design, robotics and manufacturing.  Everything a
// domain shares with the others (projects, sharing, roles, presence, comments, version history, GitHub sync, the
// AI connection) lives outside domains/, in platform/ and shared/.  See server/web/README.md and docs/ROADMAP.md.
//
// The platform reads it to know what a project may hold without knowing any one domain: the document tabs
// (web/platform/doctabs) list the documents whose kind is here, offer the kinds that can be created, and the
// shell loads the bundle a kind names when its tab is opened (web/platform/documents/host.ts).

/** Where a domain is in its life. */
export type DomainStatus = "shipped" | "in-progress" | "planned";

/** One kind of document a project can hold, as the document tabs and the shell need to know it. */
export interface DocumentKind {
  /** the server's document type (server/src/http.rs doc_type_for) */
  docType: string;
  /** the file extension, with the dot */
  ext: string;
  /** what a tab of this kind is called when its file name says nothing ("Board") and what "+" offers */
  title: string;
  /** inline SVG markup for a 24×24 stroke glyph (currentColor), shown on the tab */
  icon: string;
  /**
   * The script that holds this kind's editor, loaded when a tab of this kind is first opened; it registers a
   * DocumentEditorFactory (web/platform/documents/host.ts).  Absent: the shell draws the document itself (KiCad's).
   */
  bundle?: string;
  /** The stem of a new document's name ("Part Studio" gives "Part Studio 1.jpart").  Absent: not offered by "+". */
  newName?: string;
  /** The text of a new, empty document of this kind: what is uploaded as its first snapshot. */
  newText?: string;
  /**
   * A file a document of this kind can be made from: "+" offers "Open <title>…", and such a file dropped on the
   * tabs does the same.  The file is stored in the project as it is (in `folder`), and the new document, named
   * after the file, starts as `text(file)`.
   */
  fromFile?: { title: string; accept: string[]; folder: string; text(file: StoredFile): string };
  /**
   * A kind that is made OF another document of the project (a drawing of a part studio or an assembly): "+" asks
   * which one (web/platform/doctabs/askdoc.ts), and the new document, named after it, starts as `text(model)`.
   * `folder` is where it goes, beside the document it is of.
   */
  fromDoc?: { title: string; docTypes: string[]; none: string; folder: string; text(of: { docId: string; path: string; docType: string }, newId: () => string): string };
  /** The theme token its tabs and rows are tinted with ("teal" is var(--teal)).  Absent: ink. */
  tint?: ElementTint;
  /**
   * A Mechanical CAD kind: offered, given a tab and opened only for a person who has CAD turned on
   * (web/shared/cad.ts).  For anybody else its documents are still listed on Home, with a way to turn CAD on.
   */
  cad?: boolean;
}

/** The theme tokens a kind of element may be tinted with (static/theme.css). */
export type ElementTint = "wire" | "teal" | "copper" | "warn";

/**
 * A kind of element a project holds that is more than one document.  A PCB is a KiCad project in a folder of
 * its own (schematic, board, libraries): one tab, with the schematic, the board and the bill of materials as
 * views inside it (web/platform/doctabs/pcbs.ts).
 */
export interface ElementKind { type: string; title: string; newName: string; icon: string; tint?: ElementTint; summary: string }
export const PCB_ELEMENT: ElementKind = {
  type: "pcb", title: "PCB", newName: "PCB", tint: "wire",
  icon: '<rect x="4" y="5" width="16" height="14" rx="1.5"/><circle cx="8.5" cy="9.5" r="1.2"/><circle cx="15.5" cy="14.5" r="1.2"/><path d="M9.5 10.5l5 3"/>',
  summary: "A schematic, its board and its bill of materials.",
};
/** What a new part studio or assembly is for, in a sentence (the Home tab of an empty project says it). */
export const KIND_SUMMARY: Record<string, string> = {
  part_studio: "Sketches and features that make solid parts.",
  assembly: "Parts and boards put together with mates.",
  model_drawing: "Views of a part studio or an assembly on a sheet, with dimensions and a title block.",
  system: "Several boards placed together and connected through their connectors.",
  harness: "Connectors, wires and cables between boards, with drawings and a BOM.",
};

/** JSON with its keys in order, as an item document's file has it (web/shared/itemdoc/itemdoc.ts stableJson). */
const sortedJson = (v: unknown): string => Array.isArray(v) ? "[" + v.map(sortedJson).join(",") + "]"
  : v && typeof v === "object" ? "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + sortedJson((v as Record<string, unknown>)[k])).join(",") + "}" : JSON.stringify(v);

/**
 * A new drawing of a part studio or an assembly: one A3 sheet and nothing on it yet.  `standard: true` asks the
 * drawing editor to lay the standard views out (front, top, right, isometric, the overall dimensions; an
 * assembly's parts list) the first time the drawing is opened by somebody who may edit it, when the model has
 * been built and its size is known (web/domains/pcb/drawing/mech/editor).  The same items as
 * drawing/mech/template.ts newModelDrawing(…, { blank: true }) plus that flag (a test compares them).
 */
export function modelDrawingOf(of: { docId: string; path: string; docType: string }, sheetId: string): string {
  const stem = (of.path.split("/").pop() || of.path).replace(/\.[^.]+$/, "");
  const items = [
    { id: "drawing", type: "drawing", title: stem, revision: "", company: "", drawnBy: "", checkedBy: "", date: "", units: "mm", model: { docId: of.docId, kind: of.docType === "assembly" ? "assembly" : "part", path: of.path }, projection: "third", standard: true },
    { id: sheetId, type: "sheet", name: "Sheet 1", order: "a0001", paper: "A3" },
  ].sort((a, b) => (a.id < b.id ? -1 : 1));
  return '{"junction":"drawing","version":1,"items":[\n' + items.map(sortedJson).join(",\n") + "\n]}\n";
}

/** A file stored in a project, as a document made from it refers to it. */
export interface StoredFile { docId: string; path: string; name: string; bytes: number }

/** A part studio whose one feature imports a stored file (the Import feature, web/domains/mechanical/features/import-file.ts). */
export function partStudioImporting(file: StoredFile, featureId: string): string {
  const sorted = (v: unknown): string => Array.isArray(v) ? "[" + v.map(sorted).join(",") + "]"
    : v && typeof v === "object" ? "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + sorted((v as Record<string, unknown>)[k])).join(",") + "}" : JSON.stringify(v);
  const stem = file.name.replace(/\.[^.]+$/, "");
  const format = /\.(brep|brp)$/i.test(file.path) ? "brep" : "step";
  // a mesh (STL, OBJ, 3MF) is read by the Import mesh feature (web/domains/mechanical/features/import-mesh.ts)
  const mesh = /\.(stl|obj|3mf)$/i.exec(file.path);
  const items = [
    mesh ? { featureType: "import-mesh", id: featureId, name: stem, order: "V", params: { as: "mesh", file: { ...file, format: mesh[1].toLowerCase() }, scale: 1, split: "solids", unit: "file" }, type: "feature" }
      : { featureType: "import", id: featureId, name: stem, order: "V", params: { file: { ...file, format }, split: "solids" }, type: "feature" },
    { id: "studio", rollback: null, type: "studio", units: "mm" },
  ].sort((a, b) => (a.id < b.id ? -1 : 1));
  return '{"junction":"part-studio","version":1,"items":[\n' + items.map(sorted).join(",\n") + "\n]}\n";
}

export interface DomainDescriptor {
  /** Stable id, also the folder under server/web/domains/. */
  id: string;
  /** The name people see. */
  title: string;
  status: DomainStatus;
  /** One sentence on what the domain designs. */
  summary: string;
  /** File extensions (with the dot) whose documents this domain opens. */
  fileTypes: string[];
  /** Other domains whose documents this one reads (an assembly reads parts and boards, CAM reads parts). */
  reads: string[];
  /** The documents of this domain that get a tab in an open project.  Other files of the domain ride along. */
  documents?: DocumentKind[];
}

export const DOMAINS: readonly DomainDescriptor[] = [
  {
    id: "pcb",
    title: "Electronics",
    status: "shipped",
    summary: "Schematics, symbols, footprints and circuit boards, through to fabrication outputs and SPICE.",
    fileTypes: [".kicad_pro", ".kicad_sch", ".kicad_pcb", ".kicad_sym", ".kicad_mod", ".kicad_wks", ".jdrw", ".jsys", ".jhar"],
    reads: [],
    documents: [
      { docType: "kicad_sch", ext: ".kicad_sch", title: "Schematic", icon: '<path d="M3 12h5"/><path d="M16 12h5"/><rect x="8" y="8" width="8" height="8"/><path d="M12 4v4"/><path d="M12 16v4"/>' },
      { docType: "kicad_pcb", ext: ".kicad_pcb", title: "Board", icon: '<rect x="4" y="5" width="16" height="14" rx="1.5"/><circle cx="8.5" cy="9.5" r="1.2"/><circle cx="15.5" cy="14.5" r="1.2"/><path d="M9.5 10.5l5 3"/>' },
      // a multi-board system and a cable harness (web/domains/pcb/system); the texts are format.ts newSystemText() and
      // newHarnessText() (a test compares them)
      {
        docType: "system", ext: ".jsys", title: "System", bundle: "/static/dist/system.js", newName: "System", tint: "wire",
        icon: '<rect x="3" y="4" width="8" height="6" rx="1"/><rect x="13" y="14" width="8" height="6" rx="1"/><path d="M7 10v4h10"/><path d="M17 14v-1"/>',
        newText: '{"junction":"system","version":1,"items":[\n{"id":"system","type":"system","units":"mm"}\n]}\n',
      },
      {
        docType: "harness", ext: ".jhar", title: "Harness", bundle: "/static/dist/system.js", newName: "Harness", tint: "wire",
        icon: '<rect x="2" y="9" width="5" height="6" rx="1"/><rect x="17" y="9" width="5" height="6" rx="1"/><path d="M7 11c4 0 6-3 10-1"/><path d="M7 13c4 0 6 3 10 1"/>',
        newText: '{"junction":"harness","version":1,"items":[\n{"allowance":10,"id":"harness","type":"harness","units":"mm"}\n]}\n',
      },
    ],
  },
  {
    id: "mechanical",
    title: "Mechanical CAD",
    status: "in-progress",
    summary: "Parametric solid parts: sketches, features and a history tree on a B-rep kernel.",
    // .jpart is the part studio (web/domains/mechanical/CONTRACT.md); STEP and IGES are what it will import and export
    fileTypes: [".jpart", ".step", ".stp", ".iges", ".igs"],
    reads: [],
    documents: [
      {
        docType: "part_studio", ext: ".jpart", title: "Part Studio", bundle: "/static/dist/mechanical.js", newName: "Part Studio", tint: "teal", cad: true,
        icon: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M4 7.5l8 4.5 8-4.5"/><path d="M12 12v9"/>',
        // the same text as web/domains/mechanical/document/format.ts newPartStudioText() (a test compares them)
        newText: '{"junction":"part-studio","version":1,"items":[\n{"id":"studio","rollback":null,"type":"studio","units":"mm"}\n]}\n',
        // a STEP file opens as a part studio that imports it (web/domains/mechanical/features/import-file.ts)
        fromFile: { title: "STEP or mesh file", accept: [".step", ".stp", ".stl", ".obj", ".3mf"], folder: "models", text: (f) => partStudioImporting(f, crypto.randomUUID()) },
      },
    ],
  },
  {
    id: "assembly",
    title: "Assemblies",
    status: "in-progress",
    summary: "Parts and boards put together with mates and joints, with interference checks and a bill of materials.",
    fileTypes: [".jasm", ".jmdw"],
    reads: ["mechanical", "pcb"],
    documents: [
      {
        docType: "assembly", ext: ".jasm", title: "Assembly", bundle: "/static/dist/assembly.js", newName: "Assembly", tint: "copper", cad: true,
        icon: '<rect x="4" y="4" width="7" height="7" rx="1"/><rect x="13" y="13" width="7" height="7" rx="1"/><path d="M11 7.5h5.5V13"/>',
        // the same text as web/domains/assembly/document/format.ts newAssemblyText() (a test compares them)
        newText: '{"junction":"assembly","version":1,"items":[\n{"id":"assembly","type":"assembly","units":"mm"}\n]}\n',
      },
      // a drawing of a part studio or an assembly (web/domains/pcb/drawing/mech): the same document as a board's
      // drawing, with a type of its own so that it gets a tab; its editor is in the assembly bundle, which already
      // holds what builds part studios and assemblies outside their own pages (assembly/sources)
      {
        docType: "model_drawing", ext: ".jmdw", title: "Drawing", bundle: "/static/dist/assembly.js", newName: "Drawing", cad: true,
        icon: '<rect x="3.5" y="4.5" width="17" height="15" rx="1"/><path d="M6.5 8h5v4h-5z"/><path d="M14 8h3.5v4H14z"/><path d="M6.5 14.5h5"/><path d="M13 16.5h5v-2h-5z"/>',
        fromDoc: {
          title: "part studio or assembly", docTypes: ["part_studio", "assembly"], folder: "drawings",
          none: "Make a part studio or an assembly first: a drawing shows one of them.",
          text: (of, newId) => modelDrawingOf(of, newId()),
        },
      },
    ],
  },
  {
    id: "physics",
    title: "Physics simulation",
    status: "planned",
    summary: "Structural, thermal and rigid-body analysis of parts and assemblies.",
    fileTypes: [],
    reads: ["mechanical", "assembly", "pcb"],
  },
  {
    id: "silicon",
    title: "IC and chip design",
    status: "planned",
    summary: "RTL, synthesis, place and route and layout of digital and analog chips on open PDKs.",
    fileTypes: [".v", ".sv", ".vhd", ".gds", ".lef", ".def"],
    reads: [],
  },
  {
    id: "robotics",
    title: "Robotics simulation",
    status: "planned",
    summary: "Robots built from assemblies, with actuators, sensors and controllers simulated together.",
    fileTypes: [".urdf", ".sdf", ".mjcf"],
    reads: ["assembly", "pcb", "physics"],
  },
  {
    id: "manufacturing",
    title: "Manufacturing and CAM",
    status: "planned",
    summary: "Toolpaths for milling, turning and cutting, slicing for printing, and setup sheets.",
    fileTypes: [".nc", ".gcode"],
    reads: ["mechanical", "assembly", "pcb"],
  },
];

/** The domain that opens a file, by its extension, or undefined. */
export function domainForFile(name: string): DomainDescriptor | undefined {
  const lower = name.toLowerCase();
  return DOMAINS.find((d) => d.fileTypes.some((ext) => lower.endsWith(ext)));
}

/** Every kind of document that gets a tab, across the domains. */
export const DOCUMENT_KINDS: readonly DocumentKind[] = DOMAINS.flatMap((d) => d.documents || []);

/** The tab kind of a server document type, or undefined for a file that has no tab (a library, a 3D model). */
export function documentKind(docType: string): DocumentKind | undefined {
  return DOCUMENT_KINDS.find((k) => k.docType === docType);
}

/** True for a Mechanical CAD document (a part studio, an assembly): one that needs CAD turned on to open. */
export function isCadDocType(docType: string): boolean {
  return !!documentKind(docType)?.cad;
}

/** Whether a kind is there for a person: every kind when CAD is on, the kinds that are not CAD otherwise. */
export function kindAvailable(kind: DocumentKind, cad: boolean): boolean {
  return cad || !kind.cad;
}
