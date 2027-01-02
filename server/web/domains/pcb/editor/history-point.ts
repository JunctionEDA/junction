// A document sequence number is local to one file. Keep the original edit (or the
// saved version's exact file list) while looking at other files of that project.
import type { HistoryAt, VersionInfo } from "../../../shared/store";
import { E } from "./state";

export interface HistoryBase {
  snapSeq: number; file: string; ops: { seq: number; changes: KChange[] }[]; upto: number; head: number;
}
export interface HistoryDocument extends HistoryBase { seq: number }

export class HistoryPoint {
  private docs?: Promise<HistoryAt[]>;
  private idle?: Promise<void>;
  private files = new Map<string, Promise<HistoryDocument>>();
  readonly key: string;
  constructor(
    readonly anchor: HistoryAt,
    readonly version: VersionInfo | null,
    private readonly resolve: (anchor: HistoryAt) => Promise<HistoryAt[]>,
    private readonly baseFor: (docId: string, seq: number) => Promise<HistoryBase>,
  ) {
    this.key = version?.id ?? anchor.docId + ":" + anchor.seq;
  }

  private async load(docId: string): Promise<HistoryDocument> {
    let at: HistoryAt | undefined;
    if (this.version) at = this.version.docs.find(d => d.docId === docId);
    else if (this.anchor.docId === docId) at = this.anchor;
    else {
      // Resolve once, even when the hierarchy asks for every other sheet together.
      this.docs ??= this.resolve(this.anchor).catch(error => { this.docs = undefined; throw error; });
      at = (await this.docs).find(d => d.docId === docId);
    }
    if (!at) throw new Error("This file is unavailable at this point in the project history.");
    const seq = at.seq;
    const base = await this.baseFor(docId, seq);
    // A scrubber base can extend past the requested point. No background reader
    // should ever see the later edits, even when the same base is reused.
    return { ...base, seq, ops: base.ops.filter(op => op.seq <= seq) };
  }

  read(docId: string): Promise<HistoryDocument> {
    let file = this.files.get(docId);
    if (!file) {
      file = this.load(docId).catch(error => { this.files.delete(docId); throw error; });
      this.files.set(docId, file);
    }
    return file;
  }

  /** Wait out a drag of the timeline before loading the other sheets and project settings. */
  async background(docId: string): Promise<HistoryDocument> {
    if (!this.version && !this.docs && docId !== this.anchor.docId) {
      this.idle ??= new Promise(resolve => setTimeout(resolve, 180));
      await this.idle;
      if (historyPoint() !== this) throw new Error("The selected point changed.");
    }
    return this.read(docId);
  }
}

export const historyPoint = (): HistoryPoint | null => E.history?.point ?? null;
