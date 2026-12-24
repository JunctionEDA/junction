// editor/public-blocks.ts — ours (forum request "public sharing of design blocks"): a design block shared with
// everybody, and the public blocks others shared, from the Design Blocks pane.
//   Share Publicly...                 the selected block's schematic / board and fields go to the public gallery
//                                     (server/src/public_blocks.rs) under a license; sharing again replaces it.
//   Browse Public Design Blocks...    search the gallery, read a block's description, owner, license and uses, and
//                                     add it to one of the project's design block libraries (then place it as usual).
import { state } from "./appstore";
import { E } from "./state";
import { toast } from "./util";
import { KD, h } from "../dialogs/dom";
import { selectField } from "./pcbdialogs/ui";
import type { DbLibId, DesignBlock } from "../library/design-blocks";
import { PUBLIC_LICENSES, type PublicBlock, publicBlockLine } from "./public-blocks-logic";

export interface PublicBlocksHost {
  load(id: DbLibId): Promise<DesignBlock | null>;
  text(docId: string): Promise<string>;
  needLibrary(): Promise<string | null>;
  exists(lib: string, name: string): boolean;
  confirmOverwrite(lib: string, name: string): Promise<boolean>;
  save(block: { id: DbLibId; description: string; keywords: string; fields: [string, string][] }, files: { sch?: string | null; pcb?: string | null }): Promise<void>;
  refresh(select?: string): Promise<void>;
  error(msg: string): Promise<void>;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(path, Object.assign({ credentials: "same-origin" }, init || {}));
  const text = await r.text(); let j: unknown = null; try { j = text ? JSON.parse(text) : null; } catch { j = null; }
  const msg = j && typeof j === "object" ? (j as { message?: string }).message : undefined;
  if (!r.ok) throw new Error(msg || (r.status === 401 ? "Sign in to share design blocks." : `The server answered ${r.status}.`));
  return j as T;
}

/** Share Publicly...: the selected block, under a license the person picks. */
export async function shareDesignBlockPublicly(host: PublicBlocksHost, id: DbLibId | null): Promise<boolean> {
  if (!id || !id.name) return false;
  if (!state.me) { await host.error("Sign in to share design blocks."); return false; }
  const blk = await host.load(id); if (!blk) return false;
  let sch: string | null = null, pcb: string | null = null, meta: string | null = null;
  try {
    if (blk.schDoc) sch = await host.text(blk.schDoc);
    if (blk.pcbDoc) pcb = await host.text(blk.pcbDoc);
    if (blk.jsonDoc) meta = await host.text(blk.jsonDoc);
  } catch { await host.error("The design block's files could not be read."); return false; }
  if (!sch && !pcb) { await host.error("This design block has no schematic or board to share."); return false; }
  return new Promise<boolean>((resolve) => {
    const lic = selectField<string>("CC-BY-4.0", PUBLIC_LICENSES, { key: "pub-license" });
    const vis = selectField<string>("private", [["private", "Only me"], ["public", "Everyone (Community)"]], { key: "pub-visibility" });
    let desc: HTMLTextAreaElement | null = null;
    KD().open({ title: `Add '${id.name}' to My Library`, width: 520, okLabel: "Add",
      build(b) {
        desc = h("textarea", { rows: 3, style: "width:100%" }) as HTMLTextAreaElement; desc.value = blk.description;
        b.append(
          h("p", null, `The block${sch && pcb ? " (schematic and board layout)" : sch ? " (schematic)" : " (board layout)"} goes into your Library, where you can use it in any project. Shared with everyone, it is listed in Community with your GitHub name on it. Adding it again replaces your copy.`),
          h("label", null, "Description:"), desc,
          h("div", { style: "display:flex;gap:8px;align-items:center;margin-top:8px" }, h("label", null, "Who can see it:"), vis.el),
          h("div", { style: "display:flex;gap:8px;align-items:center;margin-top:8px" }, h("label", null, "License:"), lic.el));
      },
      ok() {
        void (async () => {
          try {
            const r = await api<{ id: string }>("/api/public/design-blocks", { method: "POST", headers: { "content-type": "application/json" },
              body: JSON.stringify({ name: id.name, description: desc ? desc.value : blk.description, keywords: blk.keywords, sch, pcb, meta, license: lic.get(), visibility: vis.get() }) });
            toast(`'${id.name}' is in your Library.`, 5000, { text: "Open Library", run: () => { window.open("/library", "_blank"); } });
            resolve(!!r);
          } catch (e) { await host.error((e as Error).message); resolve(false); }
        })();
        return undefined;
      },
      cancel() { resolve(false); return undefined; },
    });
  });
}

/** Browse Public Design Blocks...: search, read, add to a library, or take down one's own. */
export async function browsePublicDesignBlocks(host: PublicBlocksHost): Promise<void> {
  let found: PublicBlock[] = [], current: PublicBlock | null = null;
  const list = h("div", { style: "height:260px;overflow:auto;border:1px solid var(--kd-border, #8884);margin-top:6px" });
  const info = h("div", { style: "min-height:90px;margin-top:8px;white-space:pre-wrap" });
  const search = h("input", { type: "search", placeholder: "Search name, keywords, description", style: "width:100%" }) as HTMLInputElement;
  const addBtn = h("button", { class: "kd-btn", disabled: true }, "Add to Library...") as HTMLButtonElement;
  const downBtn = h("button", { class: "kd-btn", style: "display:none" }, "Take Down") as HTMLButtonElement;
  const show = (): void => {
    list.replaceChildren(...found.map((b) => {
      const row = h("div", { class: "kd-row", style: `padding:3px 6px;cursor:default;${current && current.id === b.id ? "background:var(--kd-sel, #3a7bd555)" : ""}` }, publicBlockLine(b));
      row.addEventListener("click", () => { current = b; show(); });
      row.addEventListener("dblclick", () => { current = b; void add(); });
      return row;
    }));
    if (!found.length) list.append(h("div", { style: "padding:8px;opacity:.7" }, "No public design blocks match."));
    info.textContent = current ? `${current.name} by ${current.owner}, ${current.license}, used ${current.uses} time${current.uses === 1 ? "" : "s"}\n${current.has_sch ? "Schematic" : ""}${current.has_sch && current.has_pcb ? " and board" : current.has_pcb ? "Board" : ""}\n\n${current.description || "(no description)"}${current.keywords ? `\n\nKeywords: ${current.keywords}` : ""}` : "";
    addBtn.disabled = !current || !!E.viewOnly;
    downBtn.style.display = current && state.me && (current.owner === (state.me as { login?: string }).login) ? "" : "none";
  };
  const load = async (): Promise<void> => {
    try { found = (await api<{ blocks: PublicBlock[] }>(`/api/public/design-blocks?q=${encodeURIComponent(search.value.trim())}`)).blocks || []; }
    catch (e) { found = []; info.textContent = (e as Error).message; }
    if (current && !found.some((b) => b.id === current!.id)) current = null;
    show();
  };
  const add = async (): Promise<void> => {
    if (!current || E.viewOnly) return;
    const full = await api<PublicBlock & { sch?: string | null; pcb?: string | null }>(`/api/public/design-blocks/${current.id}`).catch(async (e) => { await host.error((e as Error).message); return null; });
    if (!full) return;
    const lib = await host.needLibrary(); if (!lib) return;
    if (host.exists(lib, full.name) && !(await host.confirmOverwrite(lib, full.name))) return;
    try {
      await host.save({ id: { lib, name: full.name }, description: full.description, keywords: full.keywords, fields: [["License", full.license], ["Shared by", full.owner]] }, { sch: full.sch || null, pcb: full.pcb || null });
    } catch (e) { await host.error((e as Error).message); return; }
    void api(`/api/public/design-blocks/${full.id}/use`, { method: "POST" }).catch(() => undefined);
    await host.refresh(`${lib}:${full.name}`);
    toast(`'${full.name}' added to ${lib}: place it from the Design Blocks pane.`, 5000);
  };
  addBtn.addEventListener("click", () => { void add(); });
  downBtn.addEventListener("click", () => {
    if (!current) return; const id = current.id;
    void api(`/api/public/design-blocks/${id}`, { method: "DELETE" }).then(() => { toast("Taken down."); current = null; void load(); }, (e) => { void host.error((e as Error).message); });
  });
  let timer: ReturnType<typeof setTimeout> | null = null;
  search.addEventListener("input", () => { if (timer) clearTimeout(timer); timer = setTimeout(() => { void load(); }, 250); });
  KD().open({ title: "Public Design Blocks", width: 640, okLabel: "Close",
    build(b) { b.append(search, list, info, h("div", { style: "display:flex;gap:8px;margin-top:8px" }, addBtn, downBtn)); void load(); setTimeout(() => search.focus(), 0); },
    ok() { return undefined; } });
}
