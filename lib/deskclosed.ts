/**
 * The fresh check of one problem just before its lease, for app/api/desk/next while its solved list is over 5 minutes old (30 Dec 2026).
 * The database is asked, by index and uncached, whether an accepted solution was recorded ("accepted" events: a proof, a disproof, or a
 * problem closed by a reduction) for the problem itself, for every problem above a step, and for every hypothesis beside the step or beside
 * one above it that the list does not have as proved. The event does not say whether it was a proof or a disproof, and an older list cannot
 * tell: such a step is not handed out.
 */
import * as db from "@/lib/db";
import { STEP_RE } from "@/lib/steps";

export type Fresh = "open" | { closed: string } | { beside: string };
const READ_MS = 1500;
/** From this age of the solved list on, what is drawn is asked of the database (above); and no step is handed out, as a problem above it may be
 * closed by reductions that only the ledger puts together. */
export const LATE_MS = 300_000, STEPS_MS = 1_200_000;

/** The hypotheses beside this step and beside each step above it (a reduction has at most four). */
export function besides(id: string): string[] {
  const out: string[] = [];
  for (let m = STEP_RE.exec(id); m; m = STEP_RE.exec(m[1])) for (let k = 1; k <= 4; k++) if (k !== Number(m[3])) out.push(`${m[1]}.R${m[2]}.H${k}`);
  return out;
}

/** Null when any of the reads failed or came too late: nothing is handed out then. proved: the list has a proof of it (what is proved stays so). */
export async function freshCheck(id: string, above: string[], proved: (id: string) => boolean, until: number): Promise<Fresh | null> {
  // (through the namespace: a stand-in of lib/db.ts without this name still loads)
  const ask = (db as { deskAside?: <T>(fn: string, args: Record<string, unknown>, ms: number) => Promise<T> }).deskAside;
  const ms = Math.min(READ_MS, until - Date.now());
  if (!ask || ms <= 0) return null;
  const up = [id, ...above], beside = besides(id).filter((x) => !proved(x)), ids = [...up, ...beside];
  try {
    const found = await Promise.all(ids.map(async (problem) => {
      const rows = await ask<unknown>("events", { limit: 1, problem, kind: "accepted" }, ms);
      if (!Array.isArray(rows)) throw new Error("not a list");
      return rows.length > 0;
    }));
    const hit = found.indexOf(true);
    return hit < 0 ? "open" : hit < up.length ? { closed: ids[hit] } : { beside: ids[hit] };
  } catch (e) {
    console.error({ event: "desk_fresh_check", error: String(e).slice(0, 200) });
    return null;
  }
}
