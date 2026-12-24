// ideas-logic.ts — the page-free half of the ideas board (IdeasPage.tsx): where an idea stands in words and a vote
// applied to the list before the server answers.  The server (src/ideas.rs) keeps the statuses and areas.

export type IdeaStatus = "open" | "planned" | "started" | "done" | "declined" | "duplicate";
export interface Idea {
  id: string; title: string; body: string; area: string; status: IdeaStatus; statusNote: string; duplicateOf: string | null;
  votes: number; comments: number; author: string | null; authorAvatar: string | null; createdAt: string; updatedAt: string; voted: boolean;
}

export const STATUS_LABEL: Record<IdeaStatus, string> = { open: "Open", planned: "Planned", started: "In progress", done: "Done", declined: "Declined", duplicate: "Duplicate" };
export const AREA_LABEL: Record<string, string> = { schematic: "Schematic", pcb: "PCB", libraries: "Libraries", simulation: "Simulation", manufacturing: "Manufacturing",
  collaboration: "Collaboration", web: "Web editor", desktop: "Desktop app", ai: "AI", other: "Other" };

export const statusLabel = (s: string): string => STATUS_LABEL[s as IdeaStatus] || s;
export const areaLabel = (a: string): string => AREA_LABEL[a] || a;

/** The list with one person's vote for (or taken back from) an idea, as the server will count it. */
export function applyVote(list: Idea[], id: string, vote: boolean): Idea[] {
  return list.map((i) => i.id !== id || i.voted === vote ? i : { ...i, voted: vote, votes: Math.max(0, i.votes + (vote ? 1 : -1)) });
}

/** What a new idea still needs, or null when it can be posted (the server checks the same). */
export function ideaProblem(title: string, body: string): string | null {
  const t = title.trim().replace(/\s+/g, " ");
  if (t.length < 8) return "Say what the idea is in a title of at least 8 characters.";
  if (t.length > 140) return "Keep the title under 140 characters; the details go in the description.";
  if (body.length > 8000) return "Keep the description under 8000 characters.";
  return null;
}
