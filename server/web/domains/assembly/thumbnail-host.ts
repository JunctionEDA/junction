// thumbnail-host.ts — the assembly's picture drawn where there is no browser (the assistant's tool host, a test):
// the same solids as the page's thumbnail (thumbnail.ts thumbnailParts), drawn by the software renderer
// cad_render_view uses (mechanical/mcp/render.ts), as the SVG with one <image> the server's preview store holds
// (web/platform/documents/thumbnail.ts).  Node only (the PNG writer uses node:zlib): never import it from a page.
import { encodePng, renderMeshes } from "../mechanical/mcp/render";
import type { ThumbnailPart } from "../mechanical/thumbnail";

/** the viewport's part colours in the light theme, by shade */
const SHADES = [0x9db4cf, 0xd3b58f, 0xa7c9a1, 0xcfa3b8, 0xb0a8d6, 0xc9c48f];
export const THUMB_W = 960, THUMB_H = 600;

/** The picture as a PNG file: an isometric view framed on the solids.  Null when there is nothing to draw. */
export function thumbnailPng(parts: readonly ThumbnailPart[], o: { width?: number; height?: number } = {}): Uint8Array | null {
  const shown = parts.filter((p) => p.mesh && p.mesh.indices && p.mesh.indices.length);
  if (!shown.length) return null;
  const pic = renderMeshes(shown.map((p) => p.mesh), {
    width: o.width || THUMB_W, height: o.height || THUMB_H, view: "iso", triad: false, background: 0xffffff,
    transforms: shown.map((p) => p.transform || null), colors: shown.map((p) => SHADES[p.shade % SHADES.length]),
  });
  return encodePng(pic);
}

/** The picture as the preview store takes it: an SVG holding the PNG. */
export function thumbnailSvg(parts: readonly ThumbnailPart[], o: { width?: number; height?: number } = {}): string | null {
  const png = thumbnailPng(parts, o);
  if (!png) return null;
  const w = o.width || THUMB_W, h = o.height || THUMB_H;
  const b64 = (globalThis as unknown as { Buffer: { from(b: Uint8Array): { toString(enc: string): string } } }).Buffer.from(png).toString("base64");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"><image width="${w}" height="${h}" href="data:image/png;base64,${b64}"/></svg>`;
}

/** Post the picture as a document's preview, as the person the host acts for.  Resolves true when the server took it. */
export async function pushThumbnail(conn: { base: string; token: string }, docId: string, parts: readonly ThumbnailPart[]): Promise<boolean> {
  const svg = thumbnailSvg(parts);
  if (!svg) return false;
  try {
    const r = await fetch(`${conn.base}/api/docs/${docId}/preview?seq=${Math.floor(Date.now() / 1000)}&fit=true`, { method: "POST", headers: { "content-type": "image/svg+xml", authorization: `Bearer ${conn.token}` }, body: svg });
    return r.ok;
  } catch (e) { return false; }
}
