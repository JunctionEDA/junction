// transfer.ts — copying or moving documents and folders of a project into another one: what a tab or a row of the
// Home tab stands for, the request (server/src/transfer.rs, POST /api/projects/{id}/docs/transfer), and what its
// answer says in words.  TransferDialog.tsx draws it.  Everything but the calls at the end is pure.
import { documentKind, PCB_ELEMENT } from "../../domains/registry";
import type { DocEntry } from "../../shared/store";
import { call, fetchFiles, json, stemOf } from "./api";
import { elementsOf, fileKind, foldersOf, type ProjectElement } from "./elements";
import { baseOf, dirOf, inDir } from "./pcbs";

/** What is copied or moved, by the name the person knows it by. */
export interface TransferSubject { name: string; documents: string[]; folders: string[] }

const PCB_FILES = ["kicad_pro", "kicad_sch", "kicad_pcb"];

/** An element: the document itself, or a PCB, which any of its own files stands for (the server brings the rest). */
export function elementSubject(e: ProjectElement<DocEntry>): TransferSubject | null {
  const doc = e.pcb ? PCB_FILES.map((t) => e.pcb!.docs.find((d) => d.docType === t)).find((d) => d) : e.doc;
  return doc ? { name: e.name, documents: [doc.docId], folders: [] } : null;
}
/** A folder with everything in it; null for an empty one, which has nothing to copy. */
export function folderSubject(path: string, docs: readonly DocEntry[]): TransferSubject | null {
  return docs.some((d) => inDir(d.path, path)) ? { name: baseOf(path), documents: [], folders: [path] } : null;
}
/** A file; null for a sheet, a board or a project file, which go only with their PCB. */
export function fileSubject(d: DocEntry): TransferSubject | null {
  return PCB_FILES.includes(d.docType) ? null : { name: baseOf(d.path), documents: [d.docId], folders: [] };
}

/** A project as the list of projects has it (GET /api/projects). */
export interface TargetProject { projectId: string; name: string; role?: string | null; ownerLogin?: string; public?: boolean; updatedAt?: string }

/** The projects something of `from` can go into: the ones the person may change, the last changed first, by name. */
export function targets(projects: readonly TargetProject[], from: string, q: string): TargetProject[] {
  const needle = q.trim().toLowerCase();
  return projects.filter((p) => p.projectId !== from && (p.role === "owner" || p.role === "editor") && (!needle || p.name.toLowerCase().includes(needle)))
    .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
}

export interface TransferItem {
  /** its path in this project, and the path it gets in the other */
  from: string; path: string; docType: string;
  action: "copy" | "move" | "reuse";
  /** the PCB it goes with; the document that brings it along; nothing when it was asked for */
  pcb?: string; usedBy?: string;
  /** once it is done: the document in the other project */
  docId?: string;
}
export interface TransferAnswer {
  to: { project: string | null; name: string; folder: string };
  documents: TransferItem[];
  warnings: string[];
  /** a move: what would lose something ("Case.jasm uses Lid.jpart"); empty when nothing does */
  blocked?: string[];
}

/** A line of the list of what goes: one document, or a PCB with all its files. */
export interface PlanLine { key: string; name: string; icon: string; tint?: string; title: string; note: string }

/** The list of what goes, what was asked for first. */
export function planLines(a: TransferAnswer, move: boolean): PlanLine[] {
  const out: PlanLine[] = [];
  const pcbs = new Map<string, TransferItem[]>();
  for (const d of a.documents) if (d.pcb) { const l = pcbs.get(d.pcb); if (l) l.push(d); else pcbs.set(d.pcb, [d]); }
  // a move leaves here what something else here still uses, and the other project gets a copy
  const left = (d: TransferItem): string => (d.action === "reuse" ? "already there" : move && d.action === "copy" ? "copied, it is still used here" : "");
  const say = (...parts: string[]): string => parts.filter(Boolean).join(", ");
  for (const d of a.documents) {
    const files = d.pcb ? pcbs.get(d.pcb) : undefined;
    if (files) {
      if (files[0] !== d) continue;   // the PCB has its line
      const by = files.every((f) => f.usedBy || f !== files[0]) ? files.map((f) => f.usedBy).find((u) => u) : undefined;
      out.push({ key: "pcb:" + d.pcb, name: d.pcb!, icon: PCB_ELEMENT.icon, tint: PCB_ELEMENT.tint, title: files.map((f) => f.from).join("\n"), note: say(`PCB, ${files.length} ${files.length === 1 ? "file" : "files"}`, by ? `used by ${stemOf(by)}` : "", files.every((f) => f.action === files[0].action) ? left(d) : "") });
      continue;
    }
    const kind = documentKind(d.docType), own = !!kind && !!kind.bundle;
    const shown = (p: string): string => (own ? stemOf(p) : baseOf(p));
    const renamed = d.action !== "reuse" && shown(d.path) !== shown(d.from) ? `as ${shown(d.path)}` : "";
    out.push({ key: d.from, name: shown(d.from), icon: own ? kind!.icon : fileKind(d.docType, d.from).icon, tint: own ? kind!.tint : undefined, title: d.from, note: say(renamed, d.usedBy ? `used by ${stemOf(d.usedBy)}` : "", left(d)) });
  }
  return out;
}

/** The document to open where it went: what was asked for, if it has a tab, else the first thing that has one. */
export function opensAt(a: TransferAnswer): string | undefined {
  const tab = (d: TransferItem): boolean => !!d.docId && (PCB_FILES.slice(1).includes(d.docType) || !!documentKind(d.docType)?.bundle);
  const pcb = (d: TransferItem): boolean => d.docType === "kicad_sch" && !!d.pcb && stemOf(d.from) === d.pcb;
  const asked = a.documents.filter((d) => !d.usedBy);
  return (asked.find((d) => tab(d) && !d.pcb) || asked.find((d) => tab(d) && pcb(d)) || asked.find(tab))?.docId;
}

/** "Copied Motor mount and 3 files it needs to Drill press". */
export function doneText(a: TransferAnswer, name: string, move: boolean, target: string): string {
  const more = a.documents.filter((d) => d.usedBy && d.action !== "reuse").length;
  return `${move ? "Moved" : "Copied"} ${name}${more ? ` and ${more} ${more === 1 ? "file" : "files"} it needs` : ""} to ${target}`;
}

// ---------------------------------------------------------------- the calls

export interface TransferRequest { to?: string; documents: string[]; folders: string[]; folder: string; move: boolean; history?: boolean; force?: boolean; dry_run?: boolean }

/** Ask the server: with `dry_run` what would go, else do it. */
export async function transfer(projectId: string, req: TransferRequest): Promise<TransferAnswer> {
  return (await call(`/api/projects/${projectId}/docs/transfer`, json(req))) as TransferAnswer;
}
export async function fetchProjects(): Promise<TargetProject[]> {
  const r = (await call("/api/projects", { headers: { "content-type": "application/json" } })) as { projects?: TargetProject[] };
  return r.projects || [];
}
/** The folders of another project, as its Home tab lists them (a PCB's own folder is not one). */
export async function fetchFolders(project: TargetProject): Promise<string[]> {
  const files = await fetchFiles(project.projectId);
  return foldersOf(files, elementsOf(files, project.name));
}
/** An empty project for what goes there. */
export async function createEmptyProject(name: string, isPublic: boolean): Promise<string> {
  return ((await call("/api/projects/blank", json({ name, private: !isPublic, template: "empty" }))) as { projectId: string }).projectId;
}
/** The project made for a copy that then could not be made. */
export async function dropProject(projectId: string): Promise<void> {
  await call(`/api/projects/${projectId}?permanent=true`, { method: "DELETE", headers: { "content-type": "application/json" } });
}
/** The folder something is in, for the first choice of the folder there. */
export const folderOf = (d: { path: string }): string => dirOf(d.path);
