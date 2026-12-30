import "server-only";
import { getProblem } from "@/lib/catalog";
import { deskAside, type Stats } from "@/lib/db";
import { deskSolves, extraCredits, ledgerFirsts, ledgerInParts, type LedgerEntry } from "@/lib/ledger";
import { REPO } from "@/lib/site";
import { longPr, type SolvedRow } from "@/lib/solvedrows";
import { statsWithClosings } from "@/lib/splitrow";
import { ledgerStepIndex, REDUCTION_FILE_RE, STEP_RE, type StepRow } from "@/lib/steps";
import { rowsOf } from "@/lib/tablesmake";

type KV = { get(k: string, o: { type: "json" | "arrayBuffer"; cacheTtl: number }): Promise<unknown> };
const fresh = (at: number, ms: number) => Number.isSafeInteger(at) && Date.now() >= at && Date.now() - at < ms;

/** Parse the two large raw lists in small groups. Expired or missing: a bounded read for this job only.
 * Never put the result in the shared raw caches or add a scheduled failure to the handout breaker. */
async function compact<T>(store: KV, fn: "steps_compact" | "solved_compact"): Promise<Iterable<T>> {
  const bytes = await store.get(`v1:${fn}?{}`, { type: "arrayBuffer", cacheTtl: 30 });
  if (bytes instanceof ArrayBuffer) {
    const source = rowsOf(new Uint8Array(bytes), (r: T) => r, true);
    if (!source) throw new Error("incomplete desk input");
    if (fresh(source.at, 600_000)) return source.rows();
  }
  const rows = await deskAside<T[]>(fn, {}, 3000);
  if (!Array.isArray(rows) || !rows.length) throw new Error("missing desk input");
  return rows;
}

/** Keep only what decides a first solve. Shards need not be in merge order. The shared replay orders them,
 * applies the same statement, step and settled-target checks, then climbs any complete reductions. */
async function firsts(store: KV, until: number) {
  const steps = ledgerStepIndex(await compact<StepRow>(store, "steps_compact"));
  for (const [id, step] of steps) if (typeof id !== "string" || !id || typeof step.reduction !== "string" ||
      (!step.reduction && STEP_RE.test(id)) || !Number.isFinite(step.points)) throw new Error("invalid step");
  const entries: LedgerEntry[] = [];
  for await (const part of ledgerInParts(true)) {
    if (Date.now() >= until) throw new Error("ledger timeout");
    for (const { id, kind, pr, path, merged_at, polarity, hyps } of part) {
      const dir = kind === "statement" ? "statements" : kind === "reduction" ? "reductions" : "proofs";
      if (!id || typeof id !== "string" || !["proof", "shorter", "reduction", "statement"].includes(kind) ||
          path !== `${dir}/${id}.lean` || typeof merged_at !== "string" || !Number.isFinite(Date.parse(merged_at)) ||
          (polarity !== "proof" && polarity !== "disproof") || (kind === "reduction" && (!REDUCTION_FILE_RE.test(path) ||
          (hyps != null && (!Number.isInteger(hyps) || hyps < 0 || hyps > 99))))) throw new Error("invalid entry");
      if (kind === "shorter") continue;
      entries.push({ pr, id, kind, merged_at, polarity, hyps, path: kind === "reduction" ? path : "", handle: "", agent: null, model: null });
    }
  }
  if (!entries.length) throw new Error("empty ledger");
  return ledgerFirsts(entries, getProblem, steps, REPO);
}

/** No World, profiles or display work. Release the step index and replay state before reading the other large inputs. */
export async function makeDeskStats(store: KV, split: boolean, until: number) {
  const ledger = await firsts(store, until);
  const solved: Stats["solved"] = [];
  function* recorded(rows: Iterable<SolvedRow>) {
    for (const row of rows) {
      const [problem_id, , , , pol, pr] = row;
      const polarity = pol === 0 ? "proof" : pol === 1 ? "disproof" : pol;
      if (typeof problem_id !== "string" || !problem_id || typeof pr !== "string" || !pr ||
          (polarity !== "proof" && polarity !== "disproof")) throw new Error("invalid solve");
      if (split) solved.push({ problem_id, polarity });
      yield { problem_id, pr_url: longPr(pr) };
    }
  }
  const extra = extraCredits({ firsts: ledger }, recorded(await compact<SolvedRow>(store, "solved_compact")));
  const shown = split ? await (await import("@/lib/splitlist")).shownSplits([solved, extra]) : [];
  const copy = await store.get("v1:stats?{}", { type: "json", cacheTtl: 30 }) as { at: number; value: Stats } | null;
  const stats = copy && fresh(copy.at, 60_000) ? copy.value : await deskAside<Stats>("stats", {}, 3000);
  if (!stats.solved?.length) throw new Error("empty statistics");
  return statsWithClosings({ solved: deskSolves(stats, extra) }, shown).solved;
}
