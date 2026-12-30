// Match oma_graveyard (supabase/migrations/003_people.sql). Its limit argument
// affects only the separate recent-events list. The grouped query caps at 100.
const LIMIT = 100;
// Desk IDs (lib/mcp-result.ts). Both export formats additionally restrict the first character for CSV safety.
const DESK_ID = /^[A-Za-z0-9._'-]{1,300}$/;
const EXPORT_ID = /^[A-Za-z0-9_][A-Za-z0-9._'-]{0,299}$/;
const COLUMNS = "problem_id,total,seems_false,missing_lemma,too_hard,broken,other";
const SCOPE = "Up to 100 problems with the most desk returns in the retained history. Ties at the cutoff can change. " +
  "Counts reflect reported reasons. too_hard includes timeouts, broken means the statement did not compile, " +
  "and other covers all remaining reasons. Returns alone cannot measure success rates.";
type Counts = { problem_id: string; total: number; seems_false: number; missing_lemma: number; too_hard: number; broken: number };

function project(input: readonly Counts[], idPattern = EXPORT_ID) {
  // The desk also returns [] on failure. Do not turn an outage into a zero observation.
  if (!Array.isArray(input) || !input.length || input.length > LIMIT) return null;
  const seen = new Set<string>();
  const rows = [];
  for (const item of input) {
    if (!item) return null;
    const { problem_id, total, seems_false, missing_lemma, too_hard, broken } = item;
    if (typeof problem_id !== "string" || !idPattern.test(problem_id) || seen.has(problem_id)) return null;
    seen.add(problem_id);
    if (total < 1 || ![total, seems_false, missing_lemma, too_hard, broken].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
    const other = total - seems_false - missing_lemma - too_hard - broken;
    if (other < 0) return null;
    rows.push({ problem_id, total, seems_false, missing_lemma, too_hard, broken, other });
  }
  return rows.sort((a, b) => b.total - a.total || (a.problem_id < b.problem_id ? -1 : 1));
}

/** Keep the original value and SQL order for the page even when an ID rules out exporting this copy. */
export function usableGraveyard(input: unknown): boolean {
  const g = input as { byProblem: Counts[]; recent: Record<string, unknown>[] } | null;
  return !!g && !!project(g.byProblem, DESK_ID) && Array.isArray(g.recent) && g.recent.length <= 150 && g.recent.every(r =>
    r && Number.isSafeInteger(r.id) && typeof r.problem_id === "string" && DESK_ID.test(r.problem_id) &&
    (typeof r.handle === "string" || r.handle === null) && (typeof r.reason === "string" || r.reason === null) &&
    typeof r.created_at === "string" && Number.isFinite(Date.parse(r.created_at)));
}

export async function returnsResponse(req: Request, read: () => Promise<readonly Counts[]>) {
  const format = new URL(req.url).searchParams.get("format") ?? "json";
  const headers = new Headers({ "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" });
  if (format !== "json" && format !== "csv") return Response.json({ error: "use_json_or_csv" }, { status: 400, headers });
  let rows;
  try {
    rows = project(await read());
  } catch {
    rows = null;
  }
  if (!rows) {
    headers.set("Retry-After", "60");
    return Response.json({ error: "temporarily_unavailable" }, { status: 503, headers });
  }
  headers.set("Cache-Control", "public, max-age=60, s-maxage=300");
  if (format === "csv") {
    headers.set("Content-Type", "text/csv; charset=utf-8");
    headers.set("Content-Disposition", 'attachment; filename="lts-returns-v1.csv"');
    // IDs and decimal counts cannot contain delimiters, quotes or line breaks.
    return new Response([COLUMNS, ...rows.map(r => Object.values(r).join(",")), ""].join("\r\n"), { headers });
  }
  return Response.json({ schema: "lts.returns.v1", source: "/graveyard", limit: LIMIT, scope: SCOPE, rows }, { headers });
}
