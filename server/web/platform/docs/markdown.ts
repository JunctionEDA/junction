// markdown.ts — the small Markdown the documentation pages are written in (web/platform/docs/README.md):
// headings, paragraphs, lists (one level of nesting), fenced code, tables, pictures, links, **bold**,
// *italic*, `code`, keys as [[Ctrl+K]] and call-outs as "> [!new]" / "[!tip]" / "[!note]" / "[!warn]" /
// "[!kicad]".  Everything is escaped: a page cannot carry HTML of its own.

export interface Heading { level: number; text: string; id: string }

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function slugify(s: string): string {
  return s.toLowerCase().replace(/[`*_[\]()]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "section";
}

/** Keys as the platform writes them: Ctrl → ⌘ and Alt → ⌥ on a Mac. */
export function keyLabel(k: string, mac: boolean): string {
  if (!mac) return k.replace(/\bMod\b/g, "Ctrl");
  return k.replace(/\b(Mod|Ctrl|Cmd)\+/g, "⌘").replace(/\bAlt\+/g, "⌥").replace(/\bShift\+/g, "⇧");
}

const IMG_BASE = "/docs/img/";

function inline(src: string, mac: boolean): string {
  // code spans first, so nothing inside them is read as markup
  const parts = src.split(/(`[^`]+`)/g);
  return parts.map((p) => {
    if (p.length > 1 && p.startsWith("`") && p.endsWith("`")) return `<code>${esc(p.slice(1, -1))}</code>`;
    let s = esc(p);
    s = s.replace(/\[\[([^\]]+)\]\]/g, (_m, k: string) => k.split(/\s+then\s+/).map((one) => `<span class="kbd">${keyLabel(one, mac)}</span>`).join(" then "));
    s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, alt: string, url: string) => {
      const href = /^https?:/.test(url) ? url : IMG_BASE + url;
      return `<img src="${href}" alt="${alt}" loading="lazy">`;
    });
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, text: string, url: string) => {
      const ext = /^https?:/.test(url);
      return `<a href="${url}"${ext ? ' target="_blank" rel="noopener"' : ""}>${text}</a>`;
    });
    s = s.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>").replace(/(^|[^*\w])\*([^*\s][^*]*)\*/g, "$1<i>$2</i>");
    return s;
  }).join("");
}

const CALLOUTS: Record<string, string> = { new: "New in Junction", tip: "Tip", note: "Note", warn: "Careful", kicad: "Coming from KiCad" };

/** The page as HTML, and its headings (for the table of contents and the search). */
export function render(md: string, mac = false): { html: string; headings: Heading[] } {
  const lines = md.replace(/\r/g, "").split("\n");
  const out: string[] = [];
  const headings: Heading[] = [];
  const used = new Map<string, number>();
  let i = 0;
  const para: string[] = [];
  const flush = () => { if (para.length) { out.push(`<p>${inline(para.join(" "), mac)}</p>`); para.length = 0; } };
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { flush(); i++; continue; }
    let m: RegExpExecArray | null;
    if ((m = /^```(\w*)/.exec(line))) {
      flush(); const buf: string[] = []; i++;
      while (i < lines.length && !lines[i].startsWith("```")) buf.push(lines[i++]);
      i++;
      out.push(`<pre${m[1] ? ` data-lang="${esc(m[1])}"` : ""}><code>${esc(buf.join("\n"))}</code></pre>`);
      continue;
    }
    if ((m = /^(#{2,4})\s+(.*)$/.exec(line))) {
      flush();
      const level = m[1].length, text = m[2].trim();
      let id = slugify(text); const n = used.get(id) || 0; used.set(id, n + 1); if (n) id += "-" + (n + 1);
      headings.push({ level, text: text.replace(/[`*]/g, ""), id });
      out.push(`<h${level} id="${id}"><a class="anchor" href="#${id}" aria-hidden="true">#</a>${inline(text, mac)}</h${level}>`);
      i++; continue;
    }
    if (/^>\s?/.test(line)) {
      flush(); const buf: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) buf.push(lines[i++].replace(/^>\s?/, ""));
      let kind = "note";
      const k = /^\[!(\w+)\]\s*/.exec(buf[0] || "");
      if (k && CALLOUTS[k[1]]) { kind = k[1]; buf[0] = buf[0].slice(k[0].length); }
      const inner = render(buf.join("\n"), mac).html;
      out.push(`<div class="doc-callout ${kind}"><div class="doc-callout-t">${CALLOUTS[kind]}</div>${inner}</div>`);
      continue;
    }
    if (/^\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      flush();
      const cells = (l: string) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const head = cells(line); i += 2;
      const rows: string[][] = [];
      while (i < lines.length && /^\|.*\|\s*$/.test(lines[i])) rows.push(cells(lines[i++]));
      out.push(`<div class="doc-table"><table><thead><tr>${head.map((c) => `<th>${inline(c, mac)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c, mac)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
      continue;
    }
    if (/^(\s*)([-*]|\d+\.)\s+/.test(line)) {
      flush();
      const list = (indent: number): string => {
        const ordered = /^\s*\d+\./.test(lines[i]);
        const items: string[] = [];
        while (i < lines.length) {
          const l = lines[i];
          const mm = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(l);
          if (!mm) {
            // a continuation line of the item before
            if (l.trim() && /^\s+/.test(l) && items.length && !/^\s*([-*]|\d+\.)\s/.test(l)) { items[items.length - 1] += " " + inline(l.trim(), mac); i++; continue; }
            break;
          }
          const ind = mm[1].length;
          if (ind < indent) break;
          if (ind > indent) { if (items.length) items[items.length - 1] += list(ind); continue; }
          items.push(inline(mm[3], mac)); i++;
        }
        const tag = ordered ? "ol" : "ul";
        return `<${tag}>${items.map((t) => `<li>${t}</li>`).join("")}</${tag}>`;
      };
      out.push(list(/^(\s*)/.exec(line)![1].length));
      continue;
    }
    if (/^!\[[^\]]*\]\([^)]+\)\s*$/.test(line)) {
      flush();
      const mm = /^!\[([^\]]*)\]/.exec(line)!;
      out.push(`<figure>${inline(line.trim(), mac)}${mm[1] ? `<figcaption>${esc(mm[1])}</figcaption>` : ""}</figure>`);
      i++; continue;
    }
    para.push(line.trim()); i++;
  }
  flush();
  return { html: out.join("\n"), headings };
}

/** The page as plain text, cut at its headings: what the search reads. */
export function plainSections(md: string): { heading: string; id: string; text: string }[] {
  const out: { heading: string; id: string; text: string }[] = [{ heading: "", id: "", text: "" }];
  const used = new Map<string, number>();
  let inCode = false;
  for (const raw of md.split("\n")) {
    if (raw.startsWith("```")) { inCode = !inCode; continue; }
    const m = !inCode && /^(#{2,4})\s+(.*)$/.exec(raw);
    if (m) {
      const text = m[2].replace(/[`*]/g, "").trim();
      let id = slugify(m[2].trim()); const n = used.get(id) || 0; used.set(id, n + 1); if (n) id += "-" + (n + 1);
      out.push({ heading: text, id, text: "" });
      continue;
    }
    const t = raw.replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/\[\[([^\]]+)\]\]/g, "$1")
      .replace(/^>\s?\[!\w+\]/, "").replace(/^[>|#\-*\d.\s]+/, "").replace(/[`*]/g, "").replace(/\|/g, " ").replace(/\s+/g, " ").trim();
    if (t) out[out.length - 1].text += (out[out.length - 1].text ? " " : "") + t;
  }
  return out.filter((s) => s.heading || s.text);
}
