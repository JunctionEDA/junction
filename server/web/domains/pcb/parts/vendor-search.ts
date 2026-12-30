import { api } from "./api";
import { allAssemblyClasses } from "../library/part-filters";

// Each dialog keeps the same signal across filter changes and aborts it on a new query.
// Keep promises so toggling a supplier while it is still loading reuses that request too.
type Reply = ReturnType<typeof api.search>;
interface Search {
  query: string;
  recent?: ReturnType<typeof api.recent>;
  replies: Map<string, { classes?: string[]; reply: Reply }>;
  arrivals: string[];
}
const searches = new WeakMap<AbortSignal, Search>();

export function vendorSearch(query: string, signal?: AbortSignal): Search {
  const current = signal && searches.get(signal);
  if (current?.query === query) return current;
  const next: Search = { query, replies: new Map(), arrivals: [] };
  if (signal) searches.set(signal, next);
  return next;
}

export function vendorReplies(query: string, vendors: string[], assembly: string[], signal?: AbortSignal, mode: "chooser" | "all" | "subset" = "chooser") {
  const { replies, arrivals } = vendorSearch(query, signal);
  const options = { drawn: true, chooser: true, signal };
  const classes = allAssemblyClasses(assembly) ? undefined : assembly;
  // Vendor Parts can ask for all suppliers at once. Cache each slice, including empty ones.
  const batch = mode === "all" && !replies.size ? api.search(query, "all", { ...options, assembly: classes }) : null;
  const requests = vendors.map((vendor) => {
    // Let an initially restricted LCSC search use the server's larger page. Narrow
    // from that result locally. Widen beyond it once, then reuse all classes.
    let entry = replies.get(vendor);
    const covered = entry?.classes;
    if (!entry || (covered && !assembly.every((id) => covered.includes(id)))) {
      const previous = arrivals.indexOf(vendor);
      if (previous >= 0) arrivals.splice(previous, 1);
      const restrict = !entry && vendor === "lcsc" ? classes : undefined;
      const reply: Reply = (batch || api.search(query, vendor, { ...options, assembly: restrict })).then((r) => {
        if (replies.get(vendor)?.reply === reply) {
          // A preference change can overtake a search. A skipped vendor was never queried.
          if (r.skipped?.includes(vendor)) replies.delete(vendor);
          else arrivals.push(vendor);
        }
        return { results: r.results.filter((p) => p.vendor === vendor), errors: (r.errors || []).filter((e) => e.vendor === vendor) };
      });
      entry = { classes: restrict, reply };
      replies.set(vendor, entry);
    }
    return { vendor, reply: entry.reply, order: arrivals.indexOf(vendor) };
  });
  // Cached promises run their callbacks in registration order. Restore original arrival order
  // in the chooser so hiding one supplier leaves the others in place.
  return mode === "chooser" ? requests.sort((a, b) => a.order - b.order) : requests;
}
