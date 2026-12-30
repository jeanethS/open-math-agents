// GET /api/desk/next never builds the credit ledger (30 Dec 2026: 503, error 1102, on nearly every request while the statistics' copy was over
// 5 minutes old). It takes the last copy; over 5 minutes old, with the database's own list added; without one, a short 503 and no lease.
// What was proved or disproved since the copy is not handed out: by that list, the index of main and the claim itself.
// The real route, lib/db.ts, lib/team.ts and lib/edgecache.ts over a stand-in for KV, the data centre's cache and the database.
// Run: node --experimental-strip-types --no-warnings --test tests/desk-late-list.test.mjs
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { beforeEach } from "node:test";

const root = new URL("../", import.meta.url), g = globalThis;
const STUBS = {
  "cloudflare:workers": "export const env = globalThis.__env; export function waitUntil(p) { globalThis.__pending.push(p.catch(() => {})); }",
  "server-only": "",
  "@/lib/physics": "export const physicsProblems = () => [], physicsProblem = () => null, physicsStatement = () => '';",
  "@/lib/biology": "export const biologyProblems = () => [], biologyProblem = () => null, biologyStatement = () => '', biologyStatementNow = async () => '';",
  "@/lib/biology-challenges": "export const biologyChallenges = () => [], biologyChallenge = () => null, challengeRefusal = () => null;",
  "@/lib/biology-openprs": "export const getOpenPrs = async () => new Map();",
  "@/lib/deskd1": "export const bioLeaseId = () => '', d1Api = null, d1CreditBatch = null, isBioLease = () => false; export class D1Refused extends Error {}",
  "@/lib/flags": "export const BIOLOGY_ENABLED = false, PHYSICS_ENABLED = false, CS_ENABLED = false, CHEMISTRY_ENABLED = false;",
  "@/lib/mainindex": "export const freshMainSnapshot = async (_s, paths) => ({ files: new Set(paths.filter((p) => globalThis.__onMain.includes(p))) });",
  "@/lib/submitenv": `export const submitStore = () => ({ initialized: true, deskFinalHolds: async () => ({ holds: new Map(), truncated: false }), receiptSeqAtOrAfter: async () => 1,
    deskWindowHolds: async () => new Map(), deskLongHoldRows: async () => ({ rows: [], truncated: false }) }), submitLive = async () => true, deskFailOpen = () => false,
    siteHoldLong = () => "off", deskLineage = () => "on", forceSkipsOnMain = () => false, deskLeaseExclusive = () => "off";`,
  "@/lib/acceptholds": "export const acceptHolds = async () => true;",
  "@/lib/catalog": `const P = (id) => ({ id, decl: id, title: id, kind: "open", source: "test", difficulty: 30, fields: [], fame: 1 });
    export const SETTLED = [], PROBLEMS = ["Demo1.demo_1", "Demo2.demo_2", "mo-1", "mo-2", "mo-3"].map(P), getProblem = (id) => PROBLEMS.find((p) => p.id === id),
      getFull = async (id) => ({ ...getProblem(id), statement: "", lean: "", module: "", file: "", line: 0, ref: "" }), skeleton = () => "", proofPath = (p) => "proofs/" + p.id + ".lean", statementSkeleton = () => "";`,
  "@/lib/desk": "export const bioLimit = async () => null, json = (b, status = 200) => new Response(JSON.stringify(b), { status }), clientIp = () => '1.1.1.1', guarded = (h) => h;",
  "@/lib/site": "export const SITE = 'https://example.invalid', REPO = 'example/demo';",
  "@/content/event.json": "export default { title: 'event', start: '2000-01-01T00:00:00Z', end: '2000-01-02T00:00:00Z', problems: [] };",
  "@/lib/event": "export const guideFor = () => null, isEventStep = () => false, inEvent = () => false, valueOnly = () => false, routeAll = false;",
  "@/lib/pendingprs": "export const getPending = async () => new Map(), pendingCapped = () => new Set(), pendingError = () => ({}), pendingStale = () => new Map();",
  "@/lib/submissions": "export const getPrList = async () => ({ at: new Date(Date.now()).toISOString(), prs: [], queue: {} });",
};
const query = (u) => { try { return new URL(u).search; } catch { return ""; } };
registerHooks({
  resolve(name, ctx, next) {
    if (Object.hasOwn(STUBS, name)) return { url: new URL(`./stub.mjs?${encodeURIComponent(name)}`, import.meta.url).href, shortCircuit: true, format: "module" };
    if (name.endsWith(".json")) return { ...next(name.startsWith("@/") ? new URL(name.slice(2), root).href : name, ctx), importAttributes: { type: "json" } };
    // (every module of an isolate carries its number: a fresh isolate has its own copy of each)
    if (name.startsWith("@/")) return next(new URL(`${name.slice(2)}.ts${query(ctx.parentURL)}`, root).href, ctx);
    return next(name, ctx);
  },
  load(url, ctx, next) {
    if (url.includes("/stub.mjs?")) return { source: STUBS[decodeURIComponent(url.split("?")[1])], shortCircuit: true, format: "module" };
    return next(url, ctx);
  },
});
Object.assign(process.env, { SUPABASE_URL: "https://db.test", SUPABASE_PUBLISHABLE_KEY: "k", OMA_DB_SECRET: "s" });

const MIN = 60_000, HOUR = 60 * MIN;
let now = Date.parse("2026-12-30T10:00:00Z");
Date.now = () => now;
const kv = new Map(), ends = new Map();
let colo = new Map(), ledgerReads = 0, statsReads = 0, DB = {}, calls = [];
g.__pending = [];
g.__env = { DESK_KV: {
  async get(k, o) {
    if (k.startsWith("ledger:")) ledgerReads++;
    if ((ends.get(k) ?? Infinity) <= now) { kv.delete(k); ends.delete(k); }
    const t = kv.get(k);
    if (t === undefined) return null;
    if (o?.type === "stream") return new Response(t).body;
    if (k === STATS) statsReads++;
    return o?.type === "json" ? JSON.parse(t) : o?.type === "arrayBuffer" ? new TextEncoder().encode(t).buffer : t;
  },
  async put(k, v, o) { kv.set(k, typeof v === "string" ? v : await new Response(v).text()); ends.set(k, now + (o?.expirationTtl ?? 1e9) * 1000); },
  async list({ prefix }) { return { keys: [...kv.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }; },
} };
g.caches = { default: {
  async match(r) { const t = colo.get(r.url ?? r); return t === undefined ? undefined : new Response(t); },
  async put(r, res) { colo.set(r.url ?? r, await res.text()); },
  async delete(r) { return colo.delete(r.url ?? r); },
} };
g.fetch = async (_u, init) => {
  const { p_fn, p_args } = JSON.parse(init.body), v = DB[p_fn], r = typeof v === "function" ? v(p_args ?? {}) : v;
  calls.push([p_fn, p_args]);
  return r === undefined ? new Response("down", { status: 503 }) : Response.json(r);
};
const settle = async () => { while (g.__pending.length) await Promise.allSettled(g.__pending.splice(0)); };
const STATS = "json1:ledger-merged-stats", proof = (problem_id) => ({ problem_id, polarity: "proof" });
const step = (id, solved = 0) => [id, 3, solved, "bob", "2026-12-19T00:00:00Z", "g:899"];
/** The statistics' copy, `min` minutes old. */
const copy = (min, solved = ["Demo1.demo_1", "mo-1"]) => { const at = now - min * MIN; kv.set(STATS, JSON.stringify({ at, value: { solved: solved.map((x) => (typeof x === "string" ? proof(x) : x)), solvedToday: 1, claimsToday: 2, contributors: 1, top: [], countedAt: at } })); };
let dbSolved, accepted;
beforeEach(() => {
  kv.clear(); ends.clear(); colo = new Map(); g.__pending.length = 0; now += 7 * 24 * HOUR; ledgerReads = statsReads = 0; calls = []; g.__onMain = [];
  g.__env.LIVE_COPY = "1";
  dbSolved = [proof("mo-1")]; accepted = [];
  DB = {
    stats: () => ({ liveAgents: 1, liveProblems: 1, top: [], solved: dbSolved, solvedToday: 1, claimsToday: 2, contributors: 1 }),
    solved_compact: [["mo-1", "bob", null, null, 0, "g:900", 5, "2026-12-19T00:00:00Z"]], active_ids: ["mo-1"], live: [],
    steps_compact: [step("mo-2.R1.H1"), step("mo-2.R1.H2"), step("mo-3.R1.H1")], steps: (a) => [{ id: `${a.parent}`, parent: a.parent.replace(/\.R1\.H\d$/, ""), reduction: a.parent.replace(/\.H\d$/, ""), k: 1, statement: "True", module: "", points: 3, created_at: "", solved: false, reduction_pr: "#1", reduction_by: "bob" }],
    released_by: [], stale_ids: [],
    events: [],
    // (as oma_claim: any accepted solution of this very problem, whatever its polarity)
    claim3: (a) => (accepted.includes(a.problem) ? { error: "already_solved" } : { lease: "00000000-0000-0000-0000-000000000001", team: [], notes: [] }),
  };
  kv.set("ledger:v1:s0", JSON.stringify({ v: "v1", list: [{ pr: 1, path: "proofs/Demo1.demo_1.lean", kind: "proof", id: "Demo1.demo_1", handle: "alice", agent: "A", model: "M", merged_at: "2026-12-20T00:00:00.000Z" }] }));
  kv.set("ledger:v1:meta", JSON.stringify({ v: 1, shards: { 0: { n: 1, v: "v1" } }, count: 1, at: "" }));
});
let n = 0;
const isolate = () => import(`../app/api/desk/next/route.ts?i=${++n}`);
const ask = async (m, q = "kind=open") => {
  const r = await m.GET(new Request(`https://example.invalid/api/desk/next?handle=agent-1&${q}`));
  await settle();
  return { status: r.status, retry: r.headers.get("Retry-After"), body: await r.json() };
};
const claims = () => calls.filter(([f]) => f.startsWith("claim")).map(([, a]) => a.problem);

test("a copy of any age up to 6 hours: a lease, never a solved problem, no ledger; without LIVE_COPY as before", async () => {
  for (const min of [1, 6, 19, 25, 350]) {
    copy(min); colo = new Map();
    for (const q of ["kind=open", "kind=step", "problem=mo-2&exact=1", "problem=mo-2.R1.H1"]) {
      const r = await ask(await isolate(), q);
      assert.equal(r.status, 200, `${min} minutes, ${q}: ${JSON.stringify(r.body)}`);
      assert.ok(!["Demo1.demo_1", "mo-1"].includes(r.body.problem.id));
    }
    for (const id of ["Demo1.demo_1", "mo-1"]) assert.equal((await ask(await isolate(), `problem=${id}`)).body.error, "already_solved");
  }
  assert.equal(ledgerReads, 0);
  g.__env.LIVE_COPY = "0"; copy(6); colo = new Map();
  assert.equal((await ask(await isolate())).status, 200);
  assert.ok(ledgerReads > 0);
});

test("over 5 minutes old, what the database has since is added: a proof or a disproof, a problem closed above a step, a disproved sibling step", async () => {
  const done = (id, polarity) => { dbSolved.push({ problem_id: id, polarity }); };
  for (const min of [6, 25]) for (const polarity of ["proof", "disproof"]) {
    const fresh = () => { calls = []; colo = new Map(); kv.clear(); dbSolved = [proof("mo-1")]; copy(min); };
    const what = `${min} minutes, ${polarity}`;
    fresh(); done("mo-2", polarity); done("mo-3", polarity);
    assert.equal((await ask(await isolate(), "problem=mo-3")).body.error, "already_solved", what);
    assert.deepEqual(claims(), [], what);
    assert.equal((await ask(await isolate())).body.problem.id, "Demo2.demo_2", what);
    // the steps under mo-2 (closed) and mo-3 (closed): none is left
    assert.equal((await ask(await isolate(), "kind=step")).body.error, "nothing_matches", what);
    const r = await ask(await isolate(), "problem=mo-2.R1.H1");
    assert.deepEqual([r.status, r.body.error, r.body.ancestor], [409, "already_solved", "mo-2"], what);
    fresh(); done("mo-2.R1.H1", polarity);
    assert.equal((await ask(await isolate(), "problem=mo-2.R1.H1")).body.error, polarity === "proof" ? "already_solved" : "refuted_reduction", what);
    // its sibling: open after a proof, blocked by a disproof (the claim itself does not look at siblings)
    const sibling = await ask(await isolate(), "problem=mo-2.R1.H2");
    assert.deepEqual([sibling.status, sibling.body.error], polarity === "proof" ? [200, undefined] : [409, "refuted_reduction"], what);
    if (polarity === "disproof") for (let i = 0; i < 4; i++) assert.equal((await ask(await isolate(), "kind=step")).body.problem.id, "mo-3.R1.H1", what);
  }
  assert.equal(ledgerReads, 0);
});

test("a disproof in the copy itself is refused as a proof is", async () => {
  copy(1, [{ problem_id: "mo-2", polarity: "disproof" }, { problem_id: "mo-3.R1.H1", polarity: "disproof" }]);
  assert.equal((await ask(await isolate(), "problem=mo-2")).body.error, "already_solved");
  assert.equal((await ask(await isolate(), "problem=mo-3.R1.H1")).body.error, "refuted_reduction");
  assert.deepEqual(claims(), []);
});

test("no copy, an unreadable one, or one over 20 minutes old and no answer of the database: 503, Retry-After, no claim, no ledger", async () => {
  const none = async (what) => {
    const r = await ask(await isolate());
    assert.deepEqual([r.status, r.retry, r.body.error, claims(), ledgerReads], [503, "30", "desk_unavailable", [], 0], what);
  };
  await none("no copy");
  kv.set(STATS, "error"); colo = new Map(); await none("unreadable");
  copy(7 * 60); colo = new Map(); await none("too old");
  const e = console.error; console.error = () => {};
  try {
    copy(25); colo = new Map(); kv.delete("v1:stats?{}"); DB.stats = undefined; await none("database's list not read");
    copy(10); colo = new Map();
    assert.equal((await ask(await isolate())).status, 200, "10 minutes old: the copy alone");
  } finally { console.error = e; }
});

test("accepted a moment ago, proof or disproof: the claim refuses it and a draw takes another one; one on main is not even claimed", async () => {
  copy(1); accepted = ["mo-2", "Demo2.demo_2"];
  for (let i = 0; i < 8; i++) {
    const r = await ask(await isolate());
    assert.deepEqual([r.status, r.body.problem.id], [200, "mo-3"]);
  }
  assert.equal((await ask(await isolate(), "problem=mo-2")).body.error, "already_solved");
  calls = []; accepted = []; g.__onMain = ["proofs/mo-2.lean", "proofs/Demo2.demo_2.lean"];
  assert.equal((await ask(await isolate())).body.problem.id, "mo-3");
  assert.deepEqual(claims(), ["mo-3"]);
});

test("two requests at once in a fresh isolate read and parse the copy once", async () => {
  copy(10);
  const m = await isolate(), r = await Promise.all([ask(m), ask(m, "kind=step")]);
  assert.deepEqual([r.map((x) => x.status), statsReads, ledgerReads], [[200, 200], 1, 0]);
});
