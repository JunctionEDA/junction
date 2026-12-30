// names.ts — what a new item of an assembly is called.

/** "Lid 2": the first free name with that stem among `taken`.  A stem that is free is used as it is. */
export function freeName(taken: Iterable<string>, stem: string): string {
  const set = new Set(taken);
  if (!set.has(stem)) return stem;
  for (let n = 2; ; n++) if (!set.has(`${stem} ${n}`)) return `${stem} ${n}`;
}
/** "Revolute 3": numbered from 1, as features are. */
export function numberedName(taken: Iterable<string>, stem: string): string {
  const set = new Set(taken);
  for (let n = 1; ; n++) if (!set.has(`${stem} ${n}`)) return `${stem} ${n}`;
}
