// sch-rtree.ts — the schematic screen's item index as KiCad keeps it, so that whatever KiCad does "for each item of
// a type on the screen" (SCH_SCREEN::Items().OfType( … )) visits the items in KiCad's order.
//
//   EE_RTREE (eeschema/sch_rtree.h) is KIRTREE::DYNAMIC_RTREE< SCH_ITEM*, int, 3 > (libs/kimath/include/geometry/
//   rtree/dynamic_rtree.h, rtree_node.h): an R*-tree of fan-out 16 (MINNODES 6, REINSERT_COUNT 4) over three
//   dimensions, the first being the item's KICAD_T (min = max = the type), then the item's GetBoundingBox() inflated
//   by GetPenWidth().  Its iterators walk the nodes depth first in slot order; a node's slot order is what Insert
//   (chooseSubtree, overflowTreatment → forcedReinsert / splitNode, splitNodeInternal, reinsertNode) and Remove
//   (removeImpl, RTREE_NODE::RemoveChild's swap with the last slot, reinsertOrphans, condenseRoot) leave.  The splits
//   and the forced reinsert sort with std::sort, whose order for equal keys is libstdc++'s introsort (stdSort below,
//   bits/stl_algo.h of GCC 13, the compiler KiCad is built with on Linux).
//
// Checked against the C++ header compiled with g++ (a driver feeding the same insert / remove streams); the tests
// keep a few of those streams with the order g++ printed.

/** libstdc++ std::sort( first, last, comp ): __introsort_loop (threshold 16, depth 2·⌊log2 n⌋, median of three into
 *  first, __unguarded_partition), __partial_sort as the depth fallback, then __final_insertion_sort. */
export function stdSort<T>(a: T[], less: (x: T, y: T) => boolean): void {
  const n = a.length;
  if (n < 2) return;
  const swap = (i: number, j: number): void => { const t = a[i]; a[i] = a[j]; a[j] = t; };
  const moveMedianToFirst = (result: number, x: number, y: number, z: number): void => {
    if (less(a[x], a[y])) {
      if (less(a[y], a[z])) swap(result, y);
      else if (less(a[x], a[z])) swap(result, z);
      else swap(result, x);
    } else if (less(a[x], a[z])) swap(result, x);
    else if (less(a[y], a[z])) swap(result, z);
    else swap(result, y);
  };
  const unguardedPartition = (first: number, last: number, pivot: number): number => {
    for (;;) {
      while (less(a[first], a[pivot])) ++first;
      --last;
      while (less(a[pivot], a[last])) --last;
      if (!(first < last)) return first;
      swap(first, last);
      ++first;
    }
  };
  const pushHeap = (first: number, hole: number, top: number, value: T): void => {
    let parent = Math.trunc((hole - 1) / 2);
    while (hole > top && less(a[first + parent], value)) { a[first + hole] = a[first + parent]; hole = parent; parent = Math.trunc((hole - 1) / 2); }
    a[first + hole] = value;
  };
  const adjustHeap = (first: number, hole: number, len: number, value: T): void => {
    const top = hole; let second = hole;
    while (second < Math.trunc((len - 1) / 2)) {
      second = 2 * (second + 1);
      if (less(a[first + second], a[first + second - 1])) second--;
      a[first + hole] = a[first + second]; hole = second;
    }
    if ((len & 1) === 0 && second === Math.trunc((len - 2) / 2)) {
      second = 2 * (second + 1);
      a[first + hole] = a[first + second - 1]; hole = second - 1;
    }
    pushHeap(first, hole, top, value);
  };
  const partialSort = (first: number, last: number): void => {
    // __heap_select with middle == last is __make_heap; then __sort_heap
    const len = last - first;
    if (len >= 2) { let parent = Math.trunc((len - 2) / 2); for (;;) { adjustHeap(first, parent, len, a[first + parent]); if (parent === 0) break; parent--; } }
    while (last - first > 1) { --last; const v = a[last]; a[last] = a[first]; adjustHeap(first, 0, last - first, v); }
  };
  const introsortLoop = (first: number, last: number, depth: number): void => {
    while (last - first > 16) {
      if (depth === 0) { partialSort(first, last); return; }
      --depth;
      const mid = first + Math.trunc((last - first) / 2);
      moveMedianToFirst(first, first + 1, mid, last - 1);
      const cut = unguardedPartition(first + 1, last, first);
      introsortLoop(cut, last, depth);
      last = cut;
    }
  };
  const unguardedLinearInsert = (last: number): void => {
    const v = a[last]; let next = last - 1;
    while (less(v, a[next])) { a[last] = a[next]; last = next; --next; }
    a[last] = v;
  };
  const insertionSort = (first: number, last: number): void => {
    if (first === last) return;
    for (let i = first + 1; i !== last; ++i) {
      if (less(a[i], a[first])) { const v = a[i]; for (let k = i; k > first; k--) a[k] = a[k - 1]; a[first] = v; }
      else unguardedLinearInsert(i);
    }
  };
  introsortLoop(0, n, 2 * Math.floor(Math.log2(n)));
  if (n > 16) { insertionSort(0, 16); for (let i = 16; i !== n; ++i) unguardedLinearInsert(i); }
  else insertionSort(0, n);
}

const DIMS = 3, MAXNODES = 16;
const MINNODES = Math.trunc(MAXNODES * 2 / 5);            // RTREE_NODE::MINNODES
const REINSERT_COUNT = Math.trunc(MAXNODES * 3 / 10);     // DYNAMIC_RTREE::REINSERT_COUNT
const INT_MAX = 2147483647, INT_MIN = -2147483648;
type V = number[];   // one corner, DIMS ints

/** int64 products of three spans, exact (BigInt) since three schematic spans can pass 2^53. */
const vol = (spans: number[]): bigint => { let r = 1n; for (const s of spans) r *= BigInt(s); return r; };

/** RTREE_NODE: `bmin` / `bmax` are bounds[d*2] / bounds[d*2+1] per slot, `imin` / `imax` the leaf insertBounds. */
class Node<T> {
  count = 0; level = 0;
  bmin: V[] = []; bmax: V[] = []; imin: V[] = []; imax: V[] = [];
  data: (T | undefined)[] = []; children: (Node<T> | undefined)[] = [];
  isLeaf(): boolean { return this.level === 0; }
  isFull(): boolean { return this.count >= MAXNODES; }
  enclosing(): [V, V] {
    const mn = new Array(DIMS).fill(INT_MAX), mx = new Array(DIMS).fill(INT_MIN);
    for (let i = 0; i < this.count; i++) for (let d = 0; d < DIMS; d++) { if (this.bmin[i][d] < mn[d]) mn[d] = this.bmin[i][d]; if (this.bmax[i][d] > mx[d]) mx[d] = this.bmax[i][d]; }
    return [mn, mx];
  }
  area(i: number): bigint { const s: number[] = []; for (let d = 0; d < DIMS; d++) s.push(this.bmax[i][d] - this.bmin[i][d]); return vol(s); }
  overlaps(i: number, mn: V, mx: V): boolean { for (let d = 0; d < DIMS; d++) if (this.bmin[i][d] > mx[d] || this.bmax[i][d] < mn[d]) return false; return true; }
  overlapArea(i: number, mn: V, mx: V): bigint {
    const s: number[] = [];
    for (let d = 0; d < DIMS; d++) { const lo = Math.max(this.bmin[i][d], mn[d]), hi = Math.min(this.bmax[i][d], mx[d]); if (lo > hi) return 0n; s.push(hi - lo); }
    return vol(s);
  }
  enlargement(i: number, mn: V, mx: V): bigint {
    const s: number[] = [];
    for (let d = 0; d < DIMS; d++) s.push(Math.max(this.bmax[i][d], mx[d]) - Math.min(this.bmin[i][d], mn[d]));
    return vol(s) - this.area(i);
  }
  setBounds(i: number, mn: V, mx: V): void { this.bmin[i] = mn.slice(); this.bmax[i] = mx.slice(); }
  setInsert(i: number, mn: V, mx: V): void { this.imin[i] = mn.slice(); this.imax[i] = mx.slice(); }
  removeChild(i: number): void {
    const last = this.count - 1;
    if (i !== last) {
      this.bmin[i] = this.bmin[last]; this.bmax[i] = this.bmax[last]; this.imin[i] = this.imin[last]; this.imax[i] = this.imax[last];
      if (this.isLeaf()) this.data[i] = this.data[last]; else this.children[i] = this.children[last];
    }
    this.count--;
  }
}

interface SplitEntry<T> { min: V; max: V; insertMin: V; insertMax: V; data: T | undefined; child: Node<T> | undefined }
const I64_MAX = (1n << 63n) - 1n;

/** KIRTREE::DYNAMIC_RTREE< T, int, 3, 16 > */
export class DynamicRTree<T> {
  private root: Node<T> | null = null;
  private n = 0;

  get size(): number { return this.n; }

  insert(mn: V, mx: V, data: T): void {
    if (!this.root) { this.root = new Node<T>(); this.root.level = 0; }
    const levels = { mask: 0 };
    this.insertImpl(mn, mx, data, levels);
    this.n++;
  }

  remove(mn: V, mx: V, data: T): boolean {
    if (!this.root) return false;
    let list: Node<T>[] = [];
    if (this.removeImpl(this.root, mn, mx, data, list)) { this.n--; this.reinsertOrphans(list); this.condenseRoot(); return true; }
    const fmin = new Array(DIMS).fill(INT_MIN), fmax = new Array(DIMS).fill(INT_MAX);
    list = [];
    if (this.removeImpl(this.root, fmin, fmax, data, list)) { this.n--; this.reinsertOrphans(list); this.condenseRoot(); return true; }
    return false;
  }

  removeAll(): void { this.root = null; this.n = 0; }

  /** Iterator: every entry, depth first in slot order. */
  all(): T[] {
    const out: T[] = [];
    const walk = (nd: Node<T>): void => { for (let i = 0; i < nd.count; i++) { if (nd.isLeaf()) out.push(nd.data[i] as T); else walk(nd.children[i]!); } };
    if (this.root && this.root.count > 0) walk(this.root);
    return out;
  }

  /** SearchIterator over Overlapping( min, max ): the same walk, entering only the slots that overlap. */
  overlapping(mn: V, mx: V): T[] {
    const out: T[] = [];
    const walk = (nd: Node<T>): void => { for (let i = 0; i < nd.count; i++) { if (!nd.overlaps(i, mn, mx)) continue; if (nd.isLeaf()) out.push(nd.data[i] as T); else walk(nd.children[i]!); } };
    if (this.root && this.root.count > 0) walk(this.root);
    return out;
  }

  private insertImpl(mn: V, mx: V, data: T, levels: { mask: number }): void {
    const path: Node<T>[] = [];
    const leaf = this.chooseSubtree(this.root!, mn, mx, path);
    if (!leaf.isFull()) {
      const slot = leaf.count;
      leaf.setBounds(slot, mn, mx); leaf.setInsert(slot, mn, mx); leaf.data[slot] = data; leaf.count++;
      this.adjustPath(path, leaf);
    } else this.overflowTreatment(leaf, mn, mx, data, path, levels);
  }

  private chooseSubtree(start: Node<T>, mn: V, mx: V, path: Node<T>[]): Node<T> {
    path.length = 0;
    let node = start;
    while (!node.isLeaf()) {
      path.push(node);
      let best = 0, bestOv = I64_MAX, bestInc = I64_MAX, bestArea = I64_MAX;
      for (let i = 0; i < node.count; i++) {
        if (node.level === 1) {
          const ov = this.overlapEnlarged(node, i, mn, mx) - this.overlapOf(node, i);
          const inc = node.enlargement(i, mn, mx), area = node.area(i);
          if (ov < bestOv || (ov === bestOv && inc < bestInc) || (ov === bestOv && inc === bestInc && area < bestArea)) { best = i; bestOv = ov; bestInc = inc; bestArea = area; }
        } else {
          const inc = node.enlargement(i, mn, mx), area = node.area(i);
          if (inc < bestInc || (inc === bestInc && area < bestArea)) { best = i; bestInc = inc; bestArea = area; }
        }
      }
      node = node.children[best]!;
    }
    return node;
  }

  private overflowTreatment(node: Node<T>, mn: V, mx: V, data: T, path: Node<T>[], levels: { mask: number }): void {
    const level = node.level;
    if (level >= 32) { this.splitNode(node, mn, mx, data, path, levels); return; }
    const bit = (1 << level) >>> 0;
    if (!((levels.mask >>> 0) & bit)) { levels.mask = (levels.mask | bit) >>> 0; this.forcedReinsert(node, mn, mx, data, path, levels); }
    else this.splitNode(node, mn, mx, data, path, levels);
  }

  private forcedReinsert(node: Node<T>, mn: V, mx: V, data: T, path: Node<T>[], levels: { mask: number }): void {
    type E = SplitEntry<T> & { distSq: number };
    const total = node.count + 1;
    const [nmin, nmax] = node.enclosing();
    const center: number[] = []; for (let d = 0; d < DIMS; d++) center.push((nmin[d] + nmax[d]) / 2.0);
    const dist = (a: V, b: V): number => { let s = 0; for (let d = 0; d < DIMS; d++) { const diff = (a[d] + b[d]) / 2.0 - center[d]; s += Math.trunc(diff * diff); } return s; };
    const entries: E[] = [];
    for (let i = 0; i < node.count; i++) {
      const e: E = { min: node.bmin[i].slice(), max: node.bmax[i].slice(), insertMin: [0, 0, 0], insertMax: [0, 0, 0], data: undefined, child: undefined, distSq: 0 };
      if (node.isLeaf()) { e.insertMin = node.imin[i].slice(); e.insertMax = node.imax[i].slice(); e.data = node.data[i]; }
      else e.child = node.children[i];
      e.distSq = dist(e.min, e.max);
      entries.push(e);
    }
    entries.push({ min: mn.slice(), max: mx.slice(), insertMin: mn.slice(), insertMax: mx.slice(), data, child: undefined, distSq: dist(mn, mx) });
    stdSort(entries, (a, b) => a.distSq > b.distSq);
    const reinsert = Math.min(REINSERT_COUNT, total - MINNODES);
    if (reinsert <= 0) { this.splitNode(node, mn, mx, data, path, levels); return; }
    node.count = 0;
    for (let i = reinsert; i < total; i++) {
      const slot = node.count;
      node.setBounds(slot, entries[i].min, entries[i].max);
      if (node.isLeaf()) { node.setInsert(slot, entries[i].insertMin, entries[i].insertMax); node.data[slot] = entries[i].data; }
      else node.children[slot] = entries[i].child;
      node.count++;
    }
    this.adjustPath(path, node);
    for (let i = 0; i < reinsert; i++) {
      if (node.isLeaf()) this.insertImpl(entries[i].insertMin, entries[i].insertMax, entries[i].data as T, levels);
      else this.reinsertNode(entries[i].child!, entries[i].min, entries[i].max, node.level - 1, levels);
    }
  }

  private reinsertNode(child: Node<T>, mn: V, mx: V, level: number, levels: { mask: number }): void {
    const path: Node<T>[] = [];
    const target = this.chooseSubtreeAtLevel(this.root!, mn, mx, level + 1, path);
    if (!target.isFull()) {
      const slot = target.count;
      target.setBounds(slot, mn, mx); target.children[slot] = child; target.count++;
      this.adjustPath(path, target);
    } else this.splitNodeInternal(target, mn, mx, child, path, levels);
  }

  private chooseSubtreeAtLevel(start: Node<T>, mn: V, mx: V, targetLevel: number, path: Node<T>[]): Node<T> {
    path.length = 0;
    let node = start;
    while (node.level > targetLevel) {
      path.push(node);
      let best = 0, bestInc = I64_MAX, bestArea = I64_MAX;
      for (let i = 0; i < node.count; i++) {
        const inc = node.enlargement(i, mn, mx), area = node.area(i);
        if (inc < bestInc || (inc === bestInc && area < bestArea)) { best = i; bestInc = inc; bestArea = area; }
      }
      node = node.children[best]!;
    }
    return node;
  }

  private static byMin<T>(axis: number) { return (a: SplitEntry<T>, b: SplitEntry<T>): boolean => a.min[axis] < b.min[axis] || (a.min[axis] === b.min[axis] && a.max[axis] < b.max[axis]); }
  private static byMax<T>(axis: number) { return (a: SplitEntry<T>, b: SplitEntry<T>): boolean => a.max[axis] < b.max[axis] || (a.max[axis] === b.max[axis] && a.min[axis] < b.min[axis]); }

  private splitNode(node: Node<T>, mn: V, mx: V, data: T, path: Node<T>[], levels: { mask: number }): void {
    const total = node.count + 1;
    let entries: SplitEntry<T>[] = [];
    for (let i = 0; i < node.count; i++) {
      const e: SplitEntry<T> = { min: node.bmin[i].slice(), max: node.bmax[i].slice(), insertMin: [0, 0, 0], insertMax: [0, 0, 0], data: undefined, child: undefined };
      if (node.isLeaf()) { e.insertMin = node.imin[i].slice(); e.insertMax = node.imax[i].slice(); e.data = node.data[i]; }
      else e.child = node.children[i];
      entries.push(e);
    }
    entries.push({ min: mn.slice(), max: mx.slice(), insertMin: mn.slice(), insertMax: mx.slice(), data, child: undefined });
    let bestAxis = 0, bestSum = Infinity;
    for (let axis = 0; axis < DIMS; axis++) {
      let sum = 0;
      stdSort(entries, DynamicRTree.byMin<T>(axis)); sum += this.splitPerimeters(entries, total);
      stdSort(entries, DynamicRTree.byMax<T>(axis)); sum += this.splitPerimeters(entries, total);
      if (sum < bestSum) { bestSum = sum; bestAxis = axis; }
    }
    stdSort(entries, DynamicRTree.byMin<T>(bestAxis));
    let bestSplit = this.bestSplitIndex(entries, total);
    const byMax = entries.slice();
    stdSort(byMax, DynamicRTree.byMax<T>(bestAxis));
    const bestSplitMax = this.bestSplitIndex(byMax, total);
    if (this.splitOverlap(byMax, bestSplitMax, total) < this.splitOverlap(entries, bestSplit, total)) { entries = byMax; bestSplit = bestSplitMax; }
    const sibling = new Node<T>(); sibling.level = node.level;
    node.count = 0;
    const put = (to: Node<T>, e: SplitEntry<T>): void => {
      const slot = to.count;
      to.setBounds(slot, e.min, e.max);
      if (node.isLeaf()) { to.setInsert(slot, e.insertMin, e.insertMax); to.data[slot] = e.data; } else to.children[slot] = e.child;
      to.count++;
    };
    for (let i = 0; i < bestSplit; i++) put(node, entries[i]);
    for (let i = bestSplit; i < total; i++) put(sibling, entries[i]);
    this.propagateSplit(node, sibling, path, levels);
  }

  private splitNodeInternal(node: Node<T>, mn: V, mx: V, child: Node<T>, path: Node<T>[], levels: { mask: number }): void {
    const total = node.count + 1;
    const entries: SplitEntry<T>[] = [];
    for (let i = 0; i < node.count; i++) entries.push({ min: node.bmin[i].slice(), max: node.bmax[i].slice(), insertMin: [0, 0, 0], insertMax: [0, 0, 0], data: undefined, child: node.children[i] });
    entries.push({ min: mn.slice(), max: mx.slice(), insertMin: [0, 0, 0], insertMax: [0, 0, 0], data: undefined, child });
    let bestAxis = 0, bestSum = Infinity;
    for (let axis = 0; axis < DIMS; axis++) {
      stdSort(entries, (a, b) => a.min[axis] < b.min[axis]);
      const s = this.splitPerimeters(entries, total);
      if (s < bestSum) { bestSum = s; bestAxis = axis; }
    }
    stdSort(entries, (a, b) => a.min[bestAxis] < b.min[bestAxis]);
    const bestSplit = this.bestSplitIndex(entries, total);
    const sibling = new Node<T>(); sibling.level = node.level;
    node.count = 0;
    for (let i = 0; i < bestSplit; i++) { const s = node.count; node.setBounds(s, entries[i].min, entries[i].max); node.children[s] = entries[i].child; node.count++; }
    for (let i = bestSplit; i < total; i++) { const s = sibling.count; sibling.setBounds(s, entries[i].min, entries[i].max); sibling.children[s] = entries[i].child; sibling.count++; }
    this.propagateSplit(node, sibling, path, levels);
  }

  /** The tail both splits share: a new root over the two halves, or the sibling added to the parent (split again when full). */
  private propagateSplit(node: Node<T>, sibling: Node<T>, path: Node<T>[], levels: { mask: number }): void {
    const [smin, smax] = sibling.enclosing();
    if (!path.length) {
      const nr = new Node<T>(); nr.level = this.root!.level + 1;
      const [a, b] = node.enclosing();
      nr.setBounds(0, a, b); nr.children[0] = node; nr.setBounds(1, smin, smax); nr.children[1] = sibling; nr.count = 2;
      this.root = nr;
      return;
    }
    const parent = path[path.length - 1];
    const slot = this.findChildSlot(parent, node);
    if (slot >= 0) { const [a, b] = node.enclosing(); parent.setBounds(slot, a, b); }
    if (!parent.isFull()) {
      const s = parent.count; parent.setBounds(s, smin, smax); parent.children[s] = sibling; parent.count++;
      path.pop(); this.adjustPath(path, parent);
    } else { path.pop(); this.splitNodeInternal(parent, smin, smax, sibling, path, levels); }
  }

  private groupBox(e: SplitEntry<T>[], start: number, end: number, d: number): [number, number] {
    let mn = INT_MAX, mx = INT_MIN;
    for (let i = start; i < end; i++) { if (e[i].min[d] < mn) mn = e[i].min[d]; if (e[i].max[d] > mx) mx = e[i].max[d]; }
    return [mn, mx];
  }

  private splitPerimeters(e: SplitEntry<T>[], total: number): number {
    let sum = 0;
    for (let k = MINNODES; k <= total - MINNODES; k++) for (let g = 0; g < 2; g++) {
      const start = g === 0 ? 0 : k, end = g === 0 ? k : total;
      let p = 0; for (let d = 0; d < DIMS; d++) { const [mn, mx] = this.groupBox(e, start, end, d); p += mx - mn; }
      sum += 2 * p;
    }
    return sum;
  }

  private bestSplitIndex(e: SplitEntry<T>[], total: number): number {
    let best = MINNODES, bestOv = I64_MAX, bestArea = I64_MAX;
    for (let k = MINNODES; k <= total - MINNODES; k++) {
      const ov = this.splitOverlap(e, k, total);
      let areaSum = 0n;
      for (let g = 0; g < 2; g++) {
        const start = g === 0 ? 0 : k, end = g === 0 ? k : total, s: number[] = [];
        for (let d = 0; d < DIMS; d++) { const [mn, mx] = this.groupBox(e, start, end, d); s.push(mx - mn); }
        areaSum += vol(s);
      }
      if (ov < bestOv || (ov === bestOv && areaSum < bestArea)) { best = k; bestOv = ov; bestArea = areaSum; }
    }
    return best;
  }

  private splitOverlap(e: SplitEntry<T>[], k: number, total: number): bigint {
    const s: number[] = [];
    for (let d = 0; d < DIMS; d++) {
      const [amin, amax] = this.groupBox(e, 0, k, d), [bmin, bmax] = this.groupBox(e, k, total, d);
      const lo = Math.max(amin, bmin), hi = Math.min(amax, bmax);
      if (lo >= hi) return 0n;
      s.push(hi - lo);
    }
    return vol(s);
  }

  private overlapOf(node: Node<T>, idx: number): bigint {
    let t = 0n; const mn = node.bmin[idx], mx = node.bmax[idx];
    for (let j = 0; j < node.count; j++) if (j !== idx) t += node.overlapArea(j, mn, mx);
    return t;
  }

  private overlapEnlarged(node: Node<T>, idx: number, mn: V, mx: V): bigint {
    const emin = node.bmin[idx].slice(), emax = node.bmax[idx].slice();
    for (let d = 0; d < DIMS; d++) { if (mn[d] < emin[d]) emin[d] = mn[d]; if (mx[d] > emax[d]) emax[d] = mx[d]; }
    let t = 0n;
    for (let j = 0; j < node.count; j++) if (j !== idx) t += node.overlapArea(j, emin, emax);
    return t;
  }

  private adjustPath(path: Node<T>[], bottom: Node<T> | null): void {
    let child = bottom;
    for (let i = path.length - 1; i >= 0; i--) {
      const parent = path[i];
      if (child) { const slot = this.findChildSlot(parent, child); if (slot >= 0) { const [a, b] = child.enclosing(); parent.setBounds(slot, a, b); } }
      child = parent;
    }
  }

  private findChildSlot(parent: Node<T>, child: Node<T>): number {
    for (let i = 0; i < parent.count; i++) if (parent.children[i] === child) return i;
    return -1;
  }

  private removeImpl(node: Node<T>, mn: V, mx: V, data: T, list: Node<T>[]): boolean {
    if (node.isLeaf()) {
      for (let i = 0; i < node.count; i++) if (node.data[i] === data && node.overlaps(i, mn, mx)) { node.removeChild(i); return true; }
      return false;
    }
    for (let i = 0; i < node.count; i++) {
      if (!node.overlaps(i, mn, mx)) continue;
      const child = node.children[i]!;
      if (this.removeImpl(child, mn, mx, data, list)) {
        if (child.count > 0) {
          const [a, b] = child.enclosing(); node.setBounds(i, a, b);
          if (child.count < MINNODES && node !== this.root) { list.push(child); node.removeChild(i); }
        } else node.removeChild(i);
        return true;
      }
    }
    return false;
  }

  private reinsertOrphans(list: Node<T>[]): void {
    for (const orphan of list) {
      for (let i = 0; i < orphan.count; i++) {
        const levels = { mask: 0 };
        if (orphan.isLeaf()) this.insertImpl(orphan.imin[i], orphan.imax[i], orphan.data[i] as T, levels);
        else this.reinsertNode(orphan.children[i]!, orphan.bmin[i], orphan.bmax[i], orphan.level - 1, levels);
      }
    }
  }

  private condenseRoot(): void {
    while (this.root && !this.root.isLeaf() && this.root.count === 1) this.root = this.root.children[0]!;
    if (this.root && this.root.count === 0) this.root = null;
  }
}

// ---------------------------------------------------------------- EE_RTREE
/** KICAD_T (include/core/typeinfo.h) of the items a schematic screen holds. */
export const KICAD_T = {
  SCH_SHAPE_T: 51, SCH_TEXT_T: 53, SCH_TEXTBOX_T: 54, SCH_JUNCTION_T: 57, SCH_NO_CONNECT_T: 58, SCH_BUS_WIRE_ENTRY_T: 59,
  SCH_BUS_BUS_ENTRY_T: 60, SCH_LINE_T: 61, SCH_BITMAP_T: 62, SCH_TABLE_T: 63, SCH_LABEL_T: 65, SCH_GLOBAL_LABEL_T: 66,
  SCH_HIER_LABEL_T: 67, SCH_RULE_AREA_T: 68, SCH_DIRECTIVE_LABEL_T: 69, SCH_SYMBOL_T: 70, SCH_GROUP_T: 71, SCH_SHEET_T: 73,
} as const;

/** BOX2I as x, y, width, height in IU (GetX, GetY, GetRight = x + w, GetBottom = y + h). */
export type Box = [number, number, number, number];

/** BOX2I::inflateAxis (libs/kimath/include/math/box2.h): one axis of Inflate( delta ), as [pos, size]. */
export function inflateAxis(pos: number, size: number, delta: number): [number, number] {
  const clamp = (v: number): number => Math.min(INT_MAX, Math.max(INT_MIN, v));
  if (size >= 0) {
    if (size < -2 * delta) return [pos + Math.trunc(size / 2), 0];
    const lo = clamp(pos - delta), hi = clamp(pos + size + delta);
    return [lo, hi - lo];
  }
  if (size > 2 * delta) return [pos - Math.trunc(size / 2), 0];
  const hi = clamp(pos + delta), lo = clamp(pos + size - delta);
  return [hi, lo - hi];
}

/** EE_RTREE: the key of an item is { type, x, y } – { type, right, bottom } of its box inflated by its pen width. */
export class EERTree<T> {
  private tree = new DynamicRTree<T>();
  private key(type: number, box: Box, pen: number): [V, V] {
    const [x, w] = inflateAxis(box[0], box[2], pen), [y, h] = inflateAxis(box[1], box[3], pen);
    return [[type, x, y], [type, x + w, y + h]];   // GetX, GetY, GetRight, GetBottom
  }
  insert(item: T, type: number, box: Box, pen: number): void { const [a, b] = this.key(type, box, pen); this.tree.insert(a, b, item); }
  remove(item: T, type: number, box: Box, pen: number): boolean { const [a, b] = this.key(type, box, pen); return this.tree.remove(a, b, item); }
  clear(): void { this.tree.removeAll(); }
  /** begin() … end(): every item */
  items(): T[] { return this.tree.all(); }
  /** OfType( aType ) */
  ofType(type: number): T[] { return this.tree.overlapping([type, INT_MIN, INT_MIN], [type, INT_MAX, INT_MAX]); }
  /** Overlapping( aRect ) = Overlapping( SCH_LOCATE_ANY_T, aRect ): every type, { INT_MIN, x, y } – { INT_MAX, right, bottom } */
  overlappingAny(x0: number, y0: number, x1: number, y1: number): T[] { return this.tree.overlapping([INT_MIN, x0, y0], [INT_MAX, x1, y1]); }
  /** Overlapping( aType, aRect ): { type, x, y } – { type, right, bottom } */
  overlapping(type: number, x0: number, y0: number, x1: number, y1: number): T[] { return this.tree.overlapping([type, x0, y0], [type, x1, y1]); }
}

// ---------------------------------------------------------------- a screen's tree from load to Rescue
/** One item of a screen as the tree keys it.  `key`, when given, is the item's box and pen at each stage of the open
 *  (sch-text-items.ts ItemCtx stage: a symbol's box changes when it is linked and when its references are set);
 *  `faced`: the item or one of its children (fields, sheet pins, table cells) names a font (face …). */
export interface ScreenEntry<T> { item: T; type: number; box: Box; pen: number; key?: (stage: "parse" | "linked" | "open" | "final") => { box: Box; pen: number }; faced?: boolean }

const rekey = <T>(e: ScreenEntry<T>, stage: "parse" | "linked" | "open" | "final"): void => { if (e.key) { const k = e.key(stage); e.box = k.box; e.pen = k.pen; } };

/**
 * The screen's tree as KiCad leaves it after opening the project, the items in file order:
 *   SCH_IO_KICAD_SEXPR_PARSER::ParseSchematic: screen->Append( item ) for each item as read (groups excepted), a
 *     symbol keyed by LIB_SYMBOL::GetDummy (no m_part yet); then screen->UpdateLocalLibSymbolLinks() (each symbol of
 *     Items().OfType( SCH_SYMBOL_T ) removed, SetLibSymbol, inserted again, one after the other); then
 *     screen->FixupEmbeddedData(): every item of Items() whose EDA_TEXT, or a child's (RunOnChildren), had a (face …)
 *     (EDA_TEXT::ResolveFont returns true whenever m_unresolvedFontName is set) collected, then each SCH_SCREEN::Update
 *     (Remove, Append) in that order; then resolveGroups: each group Appended, in file order.
 *   SCH_EDIT_FRAME::OpenProjectFiles (s-expression branch): UpdateLocalLibSymbolLinks() again on every screen (the
 *     current sheet now the root); then GetCurrentSheet().UpdateAllScreenReferences() on the sheet shown
 *     (SCH_SHEET_PATH: every symbol of Items() gets its reference and unit for that path, then UpdateDisplayBounds, a
 *     remove and insert).  DisplayCurrentSheet runs that again on each sheet the user opens, so `displayed` is how
 *     many times the screen was shown.
 * Between the two, `cleanup` (sch-open-cleanup.ts: FixupJunctionsAfterImport and RecalculateConnections(
 * GLOBAL_CLEANUP )'s SCHEMATIC::CleanUp with its commit's Push), which changes nothing on a schematic KiCad wrote.
 * DYNAMIC_RTREE::Remove finds the item through any box (it falls back to the whole tree), so only the box an item is
 * inserted with shapes the tree.
 */
export function loadedScreenTree<T>(entries: ScreenEntry<T>[], displayed: number, cleanup?: (tree: EERTree<T>, of: Map<T, ScreenEntry<T>>) => void): { tree: EERTree<T>; of: Map<T, ScreenEntry<T>> } {
  const tree = new EERTree<T>(), of = new Map<T, ScreenEntry<T>>();
  const ins = (e: ScreenEntry<T>): void => tree.insert(e.item, e.type, e.box, e.pen);
  for (const e of entries) { of.set(e.item, e); rekey(e, "parse"); if (e.type !== KICAD_T.SCH_GROUP_T) ins(e); }
  updateLocalLibSymbolLinks(tree, of, "linked");
  const faced = tree.items().filter((it) => of.get(it)!.faced);
  for (const it of faced) { const e = of.get(it)!; if (tree.remove(it, e.type, e.box, e.pen)) ins(e); }
  for (const e of entries) if (e.type === KICAD_T.SCH_GROUP_T) ins(e);
  updateLocalLibSymbolLinks(tree, of, "open");
  if (cleanup) cleanup(tree, of);
  for (let k = 0; k < displayed; k++) {
    for (const it of tree.items()) {
      const e = of.get(it)!;
      if (e.type !== KICAD_T.SCH_SYMBOL_T) continue;
      rekey(e, "final");
      if (tree.remove(it, e.type, e.box, e.pen)) ins(e);
    }
  }
  return { tree, of };
}

/** SCH_SCREEN::UpdateLocalLibSymbolLinks: per symbol of OfType( SCH_SYMBOL_T ), m_rtree.remove, SetLibSymbol (the box
 *  of `stage`), m_rtree.insert. */
export function updateLocalLibSymbolLinks<T>(tree: EERTree<T>, of: Map<T, ScreenEntry<T>>, stage?: "linked" | "open"): void {
  for (const it of tree.ofType(KICAD_T.SCH_SYMBOL_T)) { const e = of.get(it)!; tree.remove(it, e.type, e.box, e.pen); if (stage) rekey(e, stage); tree.insert(it, e.type, e.box, e.pen); }
}

/**
 * SCH_SCREEN::UpdateSymbolLinks' walk of the tree: the symbols of OfType( SCH_SYMBOL_T ) (the order they are linked
 * and Appended in, which is the order "<item>_<n>" names are handed out in), every one removed (Remove), then each
 * Appended again in that order.  Returns the order.
 */
export function updateSymbolLinksPass<T>(tree: EERTree<T>, of: Map<T, ScreenEntry<T>>): T[] {
  const symbols = removeSymbolsPass(tree, of);
  appendSymbolsPass(tree, of, symbols);
  return symbols;
}
/** The first half of updateSymbolLinksPass: the symbols of OfType( SCH_SYMBOL_T ), each removed; returns the order. */
export function removeSymbolsPass<T>(tree: EERTree<T>, of: Map<T, ScreenEntry<T>>): T[] {
  const symbols = tree.ofType(KICAD_T.SCH_SYMBOL_T);
  for (const it of symbols) { const e = of.get(it)!; tree.remove(it, e.type, e.box, e.pen); }
  return symbols;
}
/** The second half: each symbol Appended again in `order`, keyed by `key` (its box once relinked) when given. */
export function appendSymbolsPass<T>(tree: EERTree<T>, of: Map<T, ScreenEntry<T>>, order: T[], key?: (it: T) => { box: Box; pen: number } | null): void {
  for (const it of order) {
    const e = of.get(it)!;
    const k = key ? key(it) : null; if (k) { e.box = k.box; e.pen = k.pen; }
    tree.insert(it, e.type, e.box, e.pen);
  }
}
