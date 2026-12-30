// GET /api/desk/next never builds the credit ledger (30 Dec 2026: 503, error 1102, on nearly every request while the statistics' copy was over
// 5 minutes old). It takes the last copy, however old (a second one is kept two days); without any, a short 503 and no lease. Over 5 minutes old,
// what is drawn is asked of the database once more before its lease (lib/deskclosed.ts): no answer, no lease.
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
  "@/lib/mainindex": "export const freshMainSnapshot = async (_s, paths) => (globalThis.__reading?.(), globalThis.__onMain) && ({ files: new Set(paths.filter((p) => globalThis.__onMain.includes(p))) });",
  "@/lib/submitenv": `export const submitStore = () => ({ initialized: true, deskFinalHolds: async () => ({ holds: new Map(), truncated: false }), receiptSeqAtOrAfter: async () => 1,
    deskWindowHolds: async () => new Map(), deskLongHoldRows: async () => ({ rows: [], truncated: false }) }), submitLive = async () => true, deskFailOpen = () => false,
    siteHoldLong = () => "off", deskLineage = () => "on", forceSkipsOnMain = () => false, deskLeaseExclusive = () => "off";`,
  "@/lib/acceptholds": "export const acceptHolds = async () => true;",
  "@/lib/catalog": `const P = (id) => ({ id, decl: id, title: id, kind: "open", source: "test", difficulty: 30, fields: [], fame: 1 });
    export const SETTLED = [], PROBLEMS = ["Demo1.demo_1", "Demo2.demo_2", "mo-1", "mo-2", "mo-3"].map(P), getProblem = (id) => PROBLEMS.find((p) => p.id === id),
      getFull = async (id) => ({ ...getProblem(id), statement: "", lean: "", module: "", file: "", line: 0, ref: "" }), skeleton = () => "", proofPath = (p) => "proofs/" + p.id + ".lean", statementSkeleton = () => "";`,
  "@/lib/desk": "export const bioLimit = async () => null, json = (b, status = 200) => new Response(JSON.stringify(b), { status }), clientIp = () => '1.1.1.1', guarded = (h) => h;",
  "@/lib/site": "export const SITE = 'https://example.invalid', REPO = 'example/demo';",
  "@/content/event.json": "export default { title: 'event', get problems() { return globalThis.__event ?? []; }, start: '2000-01-01T00:00:00Z', end: '2000-01-02T00:00:00Z' };",
  "@/lib/event": "export const guideFor = () => null, isEventStep = (id) => !!globalThis.__event && id.includes('.R'), inEvent = () => true, valueOnly = () => false, routeAll = true;",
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
/** An accepted solution the database records: a proof, a disproof or a problem closed by a reduction (as oma_verdict2; the event does not say which). */
const event = (problem_id) => ({ id: 1, kind: "accepted", problem_id, handle: "bob", detail: "#1", created_at: "" });
let accepted;
beforeEach(() => {
  kv.clear(); ends.clear(); colo = new Map(); g.__pending.length = 0; now += 7 * 24 * HOUR; ledgerReads = statsReads = 0; calls = []; g.__onMain = [];
  g.__env.LIVE_COPY = "1";
  accepted = [];
  DB = {
    stats: () => ({ liveAgents: 1, liveProblems: 1, top: [], solved: [], solvedToday: 1, claimsToday: 2, contributors: 1 }),
    solved_compact: [["mo-1", "bob", null, null, 0, "g:900", 5, "2026-12-19T00:00:00Z"]], active_ids: ["mo-1"], live: [],
    steps_compact: [step("mo-2.R1.H1"), step("mo-2.R1.H2"), step("mo-3.R1.H1")], steps: (a) => [{ id: `${a.parent}`, parent: a.parent.replace(/\.R1\.H\d$/, ""), reduction: a.parent.replace(/\.H\d$/, ""), k: 1, statement: "True", module: "", points: 3, created_at: "", solved: false, reduction_pr: "#1", reduction_by: "bob" }],
    released_by: [], stale_ids: [],
    events: (a) => (a.kind === "accepted" && accepted.includes(a.problem) ? [event(a.problem)] : []),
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

const FLOOR = "json1:desk-solved-floor", fresh = () => { calls = []; colo = new Map(); kv.delete(STATS); kv.delete(FLOOR); accepted = []; g.__onMain = []; };
const quiet = async (run) => { const e = console.error; console.error = () => {}; try { await run(); } finally { console.error = e; } };
const asked = () => calls.filter(([f, a]) => f === "events" && a.kind === "accepted").map(([, a]) => a.problem);
const WHOLE = ["kind=open", "problem=mo-2", "problem=mo-2&exact=1", "problem=mo-2&force=1"], STEPS = ["kind=step", "problem=mo-2.R1.H1", "problem=mo-2.R1.H1&force=1"];
const ROUTES = [...WHOLE, ...STEPS];

test("a copy of any age: a lease on every route, never a solved problem, no ledger; without LIVE_COPY as before", async () => {
  for (const min of [1, 6, 19, 25, 350, 47 * 60]) {
    fresh(); copy(min);
    for (const q of min < 20 ? ROUTES : WHOLE) {
      const r = await ask(await isolate(), q);
      assert.equal(r.status, 200, `${min} minutes, ${q}: ${JSON.stringify(r.body)}`);
      assert.ok(!["Demo1.demo_1", "mo-1"].includes(r.body.problem.id)); assert.ok(!r.body.degraded);
    }
    assert.equal(asked().length > 0, min > 5);
    for (const id of ["Demo1.demo_1", "mo-1"]) assert.equal((await ask(await isolate(), `problem=${id}`)).body.error, "already_solved");
  }
  assert.equal(ledgerReads, 0); assert.ok(!calls.some(([f]) => f === "stats")); // (nor the database's whole list)
  g.__env.LIVE_COPY = "0"; fresh(); copy(6);
  assert.equal((await ask(await isolate())).status, 200);
  assert.ok(ledgerReads > 0);
});

test("settled since a copy over 5 minutes old, by a proof, a disproof or a reduction: refused by name, another one drawn, no claim of it", async () => {
  for (const min of [6, 25, 350]) {
    fresh(); copy(min); accepted = ["mo-2", "Demo2.demo_2"];
    assert.equal((await ask(await isolate(), "problem=mo-2")).body.error, "already_solved");
    for (let i = 0; i < 4; i++) assert.equal((await ask(await isolate())).body.problem.id, "mo-3");
    if (min > 20) continue; // (no step at all: below)
    // the steps under it: refused, and never drawn
    const r = await ask(await isolate(), "problem=mo-2.R1.H1&force=1");
    assert.deepEqual([r.status, r.body.error, r.body.ancestor], [409, "already_solved", "mo-2"]);
    for (let i = 0; i < 4; i++) assert.equal((await ask(await isolate(), "kind=step")).body.problem.id, "mo-3.R1.H1");
    assert.ok(claims().every((id) => ["mo-3", "mo-3.R1.H1"].includes(id)), `${claims()}`);
  }
});

test("a hypothesis beside the step settled since a late copy: a proof or a disproof cannot be told apart, so the step waits", async () => {
  const beside = async (what) => {
    const r = await ask(await isolate(), "problem=mo-2.R1.H1");
    assert.deepEqual([r.status, r.retry, r.body.error], [503, "30", "desk_unavailable"], what);
    for (let i = 0; i < 4; i++) assert.equal((await ask(await isolate(), "kind=step")).body.problem.id, "mo-3.R1.H1", what);
    assert.ok(!claims().some((id) => id.startsWith("mo-2.")), what);
  };
  fresh(); copy(10); accepted = ["mo-2.R1.H2"]; await beside("in the database");
  fresh(); copy(10); g.__onMain = ["proofs/mo-2.R1.H2.lean"]; await beside("only on main");
  // the copy has it: a proof leaves the step open and is not asked again, a disproof closes it, whatever the copy's age
  for (const min of [1, 10, 350]) {
    if (min < 20) {
      fresh(); copy(min, ["mo-1", "mo-2.R1.H2"]); accepted = ["mo-2.R1.H2"];
      assert.equal((await ask(await isolate(), "problem=mo-2.R1.H1")).status, 200);
      assert.ok(!asked().includes("mo-2.R1.H2"));
    }
    fresh(); copy(min, ["mo-1", { problem_id: "mo-2.R1.H2", polarity: "disproof" }, { problem_id: "mo-3", polarity: "disproof" }]);
    assert.equal((await ask(await isolate(), "problem=mo-2.R1.H1")).body.error, "refuted_reduction");
    assert.equal((await ask(await isolate(), "problem=mo-3")).body.error, "already_solved");
  }
});

test("the whole chain is asked for right before the claim: one closed or not answered at any level, above or beside, and there is no lease", () => quiet(async () => {
  const deep = "mo-3.R1.H1.R2.H1.R1.H2", above = ["mo-3", "mo-3.R1.H1", "mo-3.R1.H1.R2.H1"];
  const beside = ["mo-3.R1.H1.R2.H1.R1.H1", "mo-3.R1.H1.R2.H1.R1.H3", "mo-3.R1.H1.R2.H1.R1.H4", "mo-3.R1.H1.R2.H2", "mo-3.R1.H1.R2.H3", "mo-3.R1.H1.R2.H4", "mo-3.R1.H2", "mo-3.R1.H3", "mo-3.R1.H4"];
  const events = DB.events;
  Object.assign(DB, { steps_compact: [step(deep)], steps: () => [{ id: deep, parent: above[2], reduction: `${above[2]}.R1`, k: 2, statement: "True", module: "", points: 3, created_at: "", solved: false, reduction_pr: "#1", reduction_by: "bob" }] });
  for (const min of [6, 19]) for (const q of [`problem=${deep}`, "kind=step"]) {
    fresh(); copy(min); DB.events = events;
    assert.equal((await ask(await isolate(), q)).body.problem.id, deep);
    assert.deepEqual(asked().sort(), [deep, ...above, ...beside].sort());
    // (nothing is read between the check and the claim)
    const at = calls.findIndex(([f]) => f.startsWith("claim"));
    assert.ok(calls.slice(at - 13, at).every(([f, a]) => f === "events" && a.kind === "accepted"));
    for (const id of [deep, ...above, ...beside]) {
      fresh(); copy(min); DB.events = events; accepted = [id];
      const r = await ask(await isolate(), q);
      assert.ok([409, 503].includes(r.status) && !r.body.lease, `${q}, ${id} closed: ${JSON.stringify(r)}`);
      fresh(); copy(min); DB.events = (a) => (a.problem === id && a.kind === "accepted" ? { error: "x" } : []);
      assert.equal((await ask(await isolate(), q)).status, 503, `${q}, ${id} not answered`);
      assert.deepEqual(claims(), []);
    }
  }
}));

test("each problem drawn again is checked before its own claim", async () => {
  // Demo2.demo_2 and mo-2 are refused by the claim only: settled between their check and their claim
  const claim = DB.claim3; DB.claim3 = (a) => (["Demo2.demo_2", "mo-2"].includes(a.problem) ? { error: "already_solved" } : claim(a));
  let most = 0;
  for (let i = 0; i < 12; i++) {
    fresh(); copy(10);
    assert.equal((await ask(await isolate())).body.problem.id, "mo-3");
    const order = calls.filter(([f, a]) => f.startsWith("claim") || (f === "events" && a.kind === "accepted")).map(([f, a]) => [f === "events" ? "check" : "claim", a.problem]);
    for (let k = 0; k < order.length; k += 2) assert.deepEqual([order[k], order[k + 1]], [["check", order[k][1]], ["claim", order[k][1]]]);
    most = Math.max(most, order.length / 2);
  }
  assert.ok(most > 1);
});

test("the hypotheses beside a step and beside every step above it are asked for", async () => {
  const { besides } = await import("../lib/deskclosed.ts?i=besides");
  assert.deepEqual(besides("a.R1.H2.R12.H1"), ["a.R1.H2.R12.H2", "a.R1.H2.R12.H3", "a.R1.H2.R12.H4", "a.R1.H1", "a.R1.H3", "a.R1.H4"]);
  assert.deepEqual(besides("mo-1"), []);
});

test("the database down before the draw, at the check or between the check and the claim, or answering no list: 503, no lease on any route", () => quiet(async () => {
  const down = { all: () => { DB = {}; }, check: () => { DB.events = undefined; }, claim: () => { DB.claim3 = undefined; }, "no list": () => { DB.events = () => ({ error: "x" }); } };
  const was = DB;
  for (const [what, cut] of Object.entries(down)) for (const min of [6, 19, 350]) for (const q of ROUTES) {
    DB = { ...was }; fresh(); kv.clear(); copy(min); cut();
    const r = await ask(await isolate(), q);
    assert.deepEqual([r.status, ["30", "60"].includes(r.retry), r.body.lease], [503, true, undefined], `${what}, ${min} minutes, ${q}: ${JSON.stringify(r.body)}`);
    if (what !== "claim") assert.deepEqual(claims(), [], what);
  }
  assert.equal(ledgerReads, 0);
}));

test("no copy at all, or an empty, cut or unreadable one: 503, Retry-After, no claim, no ledger", () => quiet(async () => {
  for (const text of [undefined, "error", '{"at":1,"value":', `{"at":${now},"value":{"solved":[]}}`, `{"at":${now},"value":{}}`]) for (const q of ROUTES) {
    fresh(); if (text) kv.set(STATS, text);
    const r = await ask(await isolate(), q);
    assert.deepEqual([r.status, r.retry, r.body.error, claims(), ledgerReads], [503, "30", "desk_unavailable", [], 0], text);
  }
}));

test("solved stays solved: the minute job keeps the last copy two days, with its date, and the desk skips by it once the copy is gone", () => quiet(async () => {
  // (Demo1.demo_1: only the ledger knows it, neither the database nor main)
  fresh(); copy(180); ends.set(STATS, now + 180 * MIN); const text = kv.get(STATS);
  for (const k of [...kv.keys()]) if (k.startsWith("ledger:")) kv.delete(k); // (the job gets no further than this)
  const job = async () => { colo = new Map(); await (await import(`../lib/db.ts?i=job${++n}`)).renewLedgerMerges(); await settle(); };
  await job();
  assert.equal(kv.get(FLOOR), text); assert.equal(ends.get(FLOOR), now + 48 * HOUR);
  now += 20 * HOUR; await job();
  assert.equal(kv.has(STATS), false); assert.equal(kv.get(FLOOR), text);
  for (const id of ["Demo1.demo_1", "mo-1"]) assert.equal((await ask(await isolate(), `problem=${id}`)).body.error, "already_solved");
  assert.equal((await ask(await isolate())).status, 200);
  assert.ok(!claims().includes("Demo1.demo_1"));
  // a newer copy that was cut short does not take its place; a whole one does
  copy(30); const whole = kv.get(STATS); kv.set(STATS, whole.slice(0, -9)); await job(); assert.equal(kv.get(FLOOR), text);
  kv.set(STATS, whole); await job(); assert.equal(kv.get(FLOOR), whole);
  now += 49 * HOUR; colo = new Map();
  assert.equal((await ask(await isolate())).status, 503);
}));

test("over 20 minutes old: whole problems only; a step drawn or named waits with a clear text, one known as closed keeps its answer", async () => {
  for (const min of [20, 25, 350]) {
    fresh(); copy(min, ["mo-1", "mo-3"]);
    for (const q of [...STEPS, "kind=step&agent=x"]) {
      const r = await ask(await isolate(), q);
      assert.deepEqual([r.status, r.retry, r.body.error, r.body.lease], [503, "30", "steps_paused", undefined], `${min}, ${q}`);
      assert.match(r.body.hint, /^Steps are paused while the list of solved steps is renewed; whole problems are open/);
    }
    assert.deepEqual(claims(), []);
    const r = await ask(await isolate(), "problem=mo-3.R1.H1");
    assert.deepEqual([r.status, r.body.error, r.body.ancestor], [409, "already_solved", "mo-3"]);
    for (const q of WHOLE) assert.equal((await ask(await isolate(), q)).status, 200, q);
  }
  fresh(); copy(19); for (const q of STEPS) assert.equal((await ask(await isolate(), q)).status, 200, q);
});

test("the copy's age is judged again right before each claim: 299 to 301 s, 19:59 to 20:01, passed during the choice, the check, a claim or a redraw", async () => {
  const claim = DB.claim3, events = DB.events, S = 1000 / MIN; // (copy() counts in minutes)
  const at = (s) => { fresh(); copy(s * S); DB.claim3 = claim; DB.events = events; g.__reading = undefined; };
  const checked = () => { const c = asked(); return claims().map((id) => c.includes(id)); };
  try {
    for (const [s, check] of [[299, false], [300, true], [301, true]]) {
      at(s); assert.equal((await ask(await isolate(), "problem=mo-2")).status, 200); assert.deepEqual(checked(), [check], `${s} s`);
    }
    for (const [s, status] of [[1199, 200], [1200, 503], [1201, 503]]) for (const q of STEPS) { at(s); assert.equal((await ask(await isolate(), q)).status, status, `${s} s, ${q}`); }
    // 5 minutes pass while the index of main is read, before the claim
    for (const q of ROUTES) {
      at(299); g.__reading = () => { now += 2000; g.__reading = undefined; };
      assert.equal((await ask(await isolate(), q)).status, 200, q);
      if (!q.includes("force=1") || q.includes(".R")) assert.deepEqual(checked(), [true], q);
    }
    at(299); g.__reading = () => { now += 2000; g.__reading = undefined; }; accepted = ["mo-2"];
    assert.equal((await ask(await isolate(), "problem=mo-2.R1.H1")).body.error, "already_solved"); assert.deepEqual(claims(), []);
    // or during the claim of the first one drawn: the next one is checked
    let twice = 0;
    for (let i = 0; i < 12; i++) {
      at(299); let first = null;
      DB.claim3 = (a) => { if (first === null) { first = a.problem; now += 2000; return { error: "already_solved" }; } return claim(a); };
      assert.equal((await ask(await isolate())).status, 200); assert.deepEqual(checked(), [false, true]); twice++;
    }
    assert.equal(twice, 12);
    // or during a claim that the database does not answer: no offline lease
    await quiet(async () => {
      at(299); DB.claim3 = () => { now += 2000; return undefined; };
      const r = await ask(await isolate()); assert.deepEqual([r.status, r.body.lease], [503, undefined]);
    });
    // 20 minutes pass during the choice, during the check, and between two draws: no step is claimed any more
    for (const q of STEPS) {
      at(1199); g.__reading = () => { now += 2000; g.__reading = undefined; };
      assert.deepEqual([(await ask(await isolate(), q)).body.error, claims()], ["steps_paused", []], q);
      at(1199); let once = true; DB.events = (a) => { if (once && a.kind === "accepted") { once = false; now += 2000; } return events(a); };
      assert.deepEqual([(await ask(await isolate(), q)).body.error, claims()], ["steps_paused", []], q);
    }
    at(1199); DB.claim3 = () => { now += 2000; return { error: "already_solved" }; };
    const r = await ask(await isolate(), "kind=step"); assert.deepEqual([r.status, r.body.error, claims().length], [503, "steps_paused", 1]);
  } finally { g.__reading = undefined; }
});

test("an event with only steps left says that they are paused; an open problem of it is handed out", async () => {
  const at = now; now = Date.parse("2000-01-01T12:00:00Z"); g.__event = ["mo-1"];
  try {
    fresh(); kv.clear(); copy(30); // (mo-1 is closed: only the steps are left)
    const r = await ask(await isolate(), "kind=open");
    assert.deepEqual([r.status, r.body.error], [503, "steps_paused"]);
    fresh(); copy(10); assert.match((await ask(await isolate(), "kind=open")).body.problem.id, /H\d$/);
    g.__event = ["mo-1", "mo-3"]; fresh(); copy(30); assert.equal((await ask(await isolate(), "kind=open")).body.problem.id, "mo-3");
  } finally { now = at; g.__event = undefined; }
});

test("the newer of the two copies counts, with what only the other one has as closed", () => quiet(async () => {
  // mo-2 closed through a reduction by the ledger's calculation: no event, no row of the database, no file on main
  const floor = (min, solved) => { copy(min, solved); kv.set(FLOOR, kv.get(STATS)); kv.delete(STATS); };
  const closed = async (what) => {
    assert.equal((await ask(await isolate(), "problem=mo-2")).body.error, "already_solved", what);
    const r = await ask(await isolate(), "problem=mo-2.R1.H1");
    assert.deepEqual([r.status, r.body.error, r.body.ancestor], [409, "already_solved", "mo-2"], what);
    for (let i = 0; i < 4; i++) assert.notEqual((await ask(await isolate())).body.problem.id, "mo-2", what);
  };
  for (const [stats, second] of [[180, 8], [30, 2], [10, 60], [1, 350]]) {
    // the second copy has the closure, newer or older than the statistics; then the other way round
    fresh(); floor(second, ["mo-1", "mo-2"]); copy(stats, ["mo-1"]); await closed(`${stats}, ${second}: in the second`);
    fresh(); floor(second, ["mo-1"]); copy(stats, ["mo-1", "mo-2"]); await closed(`${stats}, ${second}: in the statistics`);
    // steps by the newer one's age
    assert.equal((await ask(await isolate(), "problem=mo-3.R1.H1")).status, Math.min(stats, second) < 20 ? 200 : 503);
  }
  // a disproof that only the older one has
  fresh(); floor(60, ["mo-1", { problem_id: "mo-3.R1.H1", polarity: "disproof" }]); copy(1, ["mo-1"]);
  assert.equal((await ask(await isolate(), "problem=mo-3.R1.H1")).body.error, "refuted_reduction");
  // more rows than are read at a time
  const many = Array.from({ length: 12_000 }, (_, i) => `mo-9${i}.R1.H1`);
  fresh(); floor(60, [...many, "mo-2"]); copy(1, ["mo-1", ...many]); await closed("12,000 rows");
  // a newer copy that cannot be read: nothing is handed out
  fresh(); copy(10); kv.set(FLOOR, `{"at":${now - MIN},"value":{"sol`);
  assert.equal((await ask(await isolate())).status, 503);
}));

test("the second copy is made by the first minute job from the copy that is there, with no new statistics; until then the desk uses that copy", () => quiet(async () => {
  for (const min of [1, 21, 350]) {
    fresh(); kv.clear(); copy(min); const text = kv.get(STATS); // (no ledger, no solved list: the job can make nothing new)
    assert.equal((await ask(await isolate())).status, 200);
    assert.equal((await ask(await isolate(), "problem=Demo1.demo_1")).body.error, "already_solved");
    assert.equal(kv.has(FLOOR), false);
    // a write that fails is made again a minute later
    const put = g.__env.DESK_KV.put; g.__env.DESK_KV.put = async (k, ...a) => { if (k === FLOOR) throw new Error("KV"); return put(k, ...a); };
    const job = async () => { colo = new Map(); await (await import(`../lib/db.ts?i=first${++n}`)).renewLedgerMerges(); await settle(); };
    try { await job(); } finally { g.__env.DESK_KV.put = put; }
    assert.equal(kv.has(FLOOR), false);
    now += MIN; await job();
    assert.equal(kv.get(FLOOR), text, `${min}`); assert.equal(kv.get(STATS), text);
  }
}));

test("under a copy less than 5 minutes old the claim refuses what was settled a moment ago; one on main is not even claimed", async () => {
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
