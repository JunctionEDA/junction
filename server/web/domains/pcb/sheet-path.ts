// A Sheetfile is relative to the schematic containing it. Keep leading ".." so a
// shared sheet explicitly visible as ../common/foo cannot alias a PCB-local one.
export function sheetPath(parent: string, file: string): string {
  file = file.replace(/\\/g, "/");
  if (!file || file.startsWith("/") || file.includes(":") || file.includes("\0")) return "";
  const path = parent.replace(/\\/g, "/").split("/").slice(0, -1);
  for (const part of file.split("/")) {
    if (!part || part === ".") continue;
    if (part === ".." && path.length && path[path.length - 1] !== "..") path.pop();
    else path.push(part);
  }
  return path.join("/");
}

/** Never substitute another folder's file, even if its basename is unique. */
export function sheetAtPath<T extends { path: string; docType: string }>(docs: readonly T[], parent: string, file: string): T | undefined {
  const path = sheetPath(parent, file);
  return path ? docs.find(d => d.docType === "kicad_sch" && d.path === path) : undefined;
}
