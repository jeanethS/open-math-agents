#!/usr/bin/env node
// Compare an immutable local capture against the full LIVE_COPY renewal. No service clients.
// See docs/solved-shadow.md for the capture contract, scheduling and exit codes.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { constants, setPriority } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const root = new URL("../", import.meta.url);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const MiB = 1024 ** 2;
const stamp = (file) => {
  const s = lstatSync(file, { bigint: true });
  check(s.isFile(), "expected regular file");
  return [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs].join(":");
};
class Invalid extends Error {}
function check(ok, reason) {
  if (!ok) throw new Invalid(reason);
}

const validId = (id) => typeof id === "string" && /^[A-Za-z0-9_.'-]{1,400}$/.test(id);
function index(rows, key, valid, name) {
  check(Array.isArray(rows) && rows.length, "empty " + name);
  const byId = new Map();
  for (const row of rows) {
    const id = key(row);
    check(validId(id) && valid(row) && !byId.has(id), "invalid or duplicate " + name);
    byId.set(id, row);
  }
  return byId;
}
function solved(rows) {
  return index(rows, r => r.problem_id, r => r.polarity === "proof" || r.polarity === "disproof", "solve");
}

// Never infer a local time zone or let Date.parse roll a nonexistent day into the next month.
function withinCutoff(value, cutoff) {
  const parts = typeof value === "string" && /^(\d{4}-\d\d-\d\d)[T ]((?:[01]\d|2[0-3]):\d\d:\d\d)(?:\.(\d{1,6}))?(Z|[+-]\d\d(?::?\d\d)?)$/.exec(value);
  if (!parts) return false;
  const [, day, time, fraction = "", zone] = parts;
  const ms = Date.parse(day + "T" + time + (zone.length === 3 ? zone + ":00" : zone));
  if (!Number.isFinite(ms) || !new Date(day).toISOString().startsWith(day)) return false;
  // PostgreSQL can supply microseconds. The cutoff is an exact millisecond.
  return ms + Math.ceil(Number(fraction.padEnd(6, "0")) / 1000) <= cutoff;
}

// expandStepRow spreads the optional overrides over the compact fields before ledgerStepIndex reads them.
function validStepExtra(extra, cutoff) {
  return extra == null || (typeof extra === "object" && !Array.isArray(extra) && !("id" in extra || "reduction" in extra)
    && (!("points" in extra) || Number.isFinite(extra.points))
    && (!("created_at" in extra) || withinCutoff(extra.created_at, cutoff)));
}

// Resolve the same pure TypeScript modules as the site. Include their transitive data
// (in particular twins.json) in the cache identity, even when the capture has not changed.
async function rules() {
  const sources = new Set([import.meta.url]);
  const hooks = registerHooks({
    resolve(id, ctx, next) {
      if (id.startsWith("@/")) id = new URL(id.slice(2) + (id.endsWith(".json") ? "" : ".ts"), root).href;
      const result = next(id, ctx);
      if (result.url.startsWith(root.href)) sources.add(result.url);
      if (id.endsWith(".json")) result.importAttributes = { type: "json" };
      return result;
    },
  });
  const ledger = await import("@/lib/ledgercore");
  const steps = await import("@/lib/steps");
  const db = await import("@/lib/solvedrows");
  hooks.deregister();
  const code = sha(JSON.stringify([process.version, ...[...sources].sort().map(url => sha(readFileSync(new URL(url))))]));
  return { ledger, steps, db, code };
}

function capture(input) {
  const marker = join(input, "manifest.json");
  const initial = stamp(marker);
  check(lstatSync(marker).size <= MiB, "manifest too large");
  const m = JSON.parse(readFileSync(marker, "utf8"));
  check(m?.v === 1 && m.complete === true && m.splitClose === "0" && Number.isSafeInteger(m.at)
    && typeof m.main === "string" && /^[a-f0-9]{40}$/.test(m.main) && typeof m.db === "string" && /^[a-zA-Z0-9_.-]{1,100}$/.test(m.db), "unsupported or incomplete capture");
  check(m.files && typeof m.files === "object" && !Array.isArray(m.files), "invalid manifest files");
  const files = Object.keys(m.files).sort();
  for (const name of files) {
    check(/^(?:b?meta|[bs]\d{1,4}|catalog\.json|live\.json|(?:stats|solved_compact|steps_compact)\.db)$/.test(name), "unexpected input");
    const digest = m.files[name];
    check(typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest), "invalid manifest digest");
  }
  const inventory = () => readdirSync(input).filter(n => n !== "manifest.json").sort().join("\n");
  check(inventory() === files.join("\n"), "capture inventory");
  const seen = new Map();
  let bytes = 0;
  const read = (name, parse = true) => {
    check(Object.hasOwn(m.files, name), "missing input");
    const path = join(input, name);
    seen.set(path, stamp(path));
    const size = lstatSync(path).size;
    bytes += size;
    check(size <= 32 * MiB && bytes <= 256 * MiB, "input too large");
    const b = readFileSync(path);
    check(sha(b) === m.files[name], "input digest");
    return parse ? JSON.parse(b) : undefined;
  };
  const finish = () => {
    check(seen.size === files.length && stamp(marker) === initial && inventory() === files.join("\n"), "changed or unlisted input");
    for (const [file, before] of seen) check(stamp(file) === before, "input changed");
  };
  return { m, read, finish, sources: files.filter(n => n !== "live.json").map(n => [n, m.files[n]]) };
}

function replay({ ledger: L, steps: S, db }, { m, read }) {
  const entries = new Map();
  for (const [prefix, meta] of [["b", read("bmeta")], ["s", read("meta")]]) {
    check(meta.v === 1 && withinCutoff(meta.at, m.at) && meta.shards && typeof meta.shards === "object" && !Array.isArray(meta.shards), "bad ledger manifest");
    const family = new Set();
    for (const [k, ref] of Object.entries(meta.shards)) {
      check(/^(0|[1-9]\d{0,3})$/.test(k) && typeof ref.v === "string" && ref.v, "bad shard key");
      const shard = read(prefix + k);
      check(shard.v === ref.v && Array.isArray(shard.list) && shard.list.length === ref.n && ref.n <= L.LEDGER_SHARD, "shard mismatch");
      for (const e of shard.list) {
        const row = L.normalizeEntry(e);
        check(row && row.pr === e.pr && row.id === e.id && row.kind === e.kind && row.polarity === e.polarity &&
          row.hyps === e.hyps && row.merged_at === e.merged_at && Date.parse(row.merged_at) <= m.at && Math.floor(e.pr / L.LEDGER_SHARD) === Number(k)
          && !family.has(e.pr), "bad ledger entry");
        family.add(e.pr);
        entries.set(e.pr, L.upsertEntry(entries.get(e.pr), row));
      }
    }
    check(family.size === meta.count, "ledger count");
  }
  check(entries.size, "empty ledger");
  const catalog = index(read("catalog.json"), r => r.id, r =>
    ["open", "known", "warmup", "unformalized"].includes(r.kind) && Number.isFinite(r.difficulty), "catalogue");
  const steps = read("steps_compact.db");
  index(steps, r => r[0], r => Array.isArray(r) && r.length >= 6 && r.length <= 7 && withinCutoff(r[4], m.at) &&
    S.STEP_RE.test(r[0]) && Number.isFinite(r[1]) && (r[2] === 0 || r[2] === 1) && validStepExtra(r[6], m.at), "step");
  const compact = read("solved_compact.db");
  index(compact, r => r[0], r => Array.isArray(r) && r.length >= 8 && r.length <= 9 && [0, 1, "proof", "disproof"].includes(r[4]) &&
    typeof r[5] === "string" && r[5] && Number.isFinite(r[6]) && withinCutoff(r[7], m.at), "DB solution");
  const stats = read("stats.db");
  solved(stats.solved);
  // lib/db.ts statsOf, SPLIT_CLOSE=0. The separate DB solution list suppresses
  // ledger credits by PR as well as by problem. It cannot replace stats.solved.
  const world = L.computeWorld([...entries.values()], id => catalog.get(id), S.ledgerStepIndex(steps), "lefttosolve2/open-math-agents");
  const extra = L.extraCredits(world, db.expandSolvedList(compact));
  const rows = L.mergeStats(stats, extra, world, m.at).solved.map(({ problem_id, polarity }) => ({ problem_id, polarity }));
  return { rows, validatedAt: m.at, entries: entries.size, steps: steps.length, dbRows: compact.length };
}

// Recheck every staged byte on a hit. Changing only live.json repeats the
// comparison without replaying the ledger. The cache is never a desk input.
function cached(file, key, at) {
  try {
    const s = lstatSync(file);
    if (!s.isFile() || s.size > 32 * MiB) return;
    const c = JSON.parse(readFileSync(file, "utf8"));
    if (c.value.validatedAt <= at && c.digest === sha(key + JSON.stringify(c.value))) return c.value;
  } catch { /* Missing or torn cache. Rebuild from the complete capture. */ }
}

async function compare(input, state) {
  const { m, read, finish, sources } = capture(input);
  const live = read("live.json");
  const counted = live.value.countedAt;
  check(Number.isSafeInteger(live.at) && Number.isSafeInteger(counted) && counted <= live.at &&
    live.at <= m.at && m.at <= start, "invalid timestamp");
  const actual = solved(live.value.solved);
  const modules = await rules();
  const key = sha(JSON.stringify([modules.code, sources]));
  const file = join(state, "cache.json");
  const hit = cached(file, key, m.at);
  if (hit) for (const [name] of sources) read(name, false);
  const value = hit ?? replay(modules, { m, read });
  const expected = solved(value.rows);
  let missing = 0, polarity = 0;
  for (const [id, row] of expected) {
    if (!actual.has(id)) missing++;
    else if (actual.get(id).polarity !== row.polarity) polarity++;
  }
  let extra = 0;
  for (const id of actual.keys()) if (!expected.has(id)) extra++;
  const tmp = join(state, "lock", "cache");
  if (!hit) {
    const data = JSON.stringify({ digest: sha(key + JSON.stringify(value)), value });
    check(Buffer.byteLength(data) <= 32 * MiB, "cache too large");
    writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
  }
  finish();
  check(realpathSync(process.argv[2]) === input, "capture switched");
  if (!hit) renameSync(tmp, file);
  const now = Date.now(), age = now - m.at, liveAge = now - counted;
  const stale = age < 0 || age >= 300000 || liveAge < 0 || liveAge >= 300000;
  return {
    status: stale ? "unknown" : missing || extra || polarity ? "different" : "match",
    ...(stale && { reason: "stale or future capture" }),
    capturedAt: m.at, countedAt: counted, main: m.main, db: sha(m.db), inputs: key, code: modules.code, reference: m.files["live.json"],
    ageMs: age, liveAgeMs: liveAge, reused: !!hit, entries: value.entries, steps: value.steps, dbRows: value.dbRows,
    computed: expected.size, live: actual.size, missing, extra, polarity,
  };
}

async function run() {
  check(process.argv.length === 4, "usage: node tools/solved-shadow.mjs INPUT_DIR STATE_DIR");
  setPriority(0, constants.priority.PRIORITY_LOW);
  const input = realpathSync(process.argv[2]);
  const arg = resolve(process.argv[3]);
  const state = join(realpathSync(dirname(arg)), basename(arg));
  // realpath may preserve a different spelling of the same directory on a case-insensitive volume.
  const source = lstatSync(input, { bigint: true });
  const existing = lstatSync(state, { throwIfNoEntry: false });
  check(!existing || existing.isDirectory(), "invalid state");
  for (let dir = existing ? state : dirname(state); ; dir = dirname(dir)) {
    const here = lstatSync(dir, { bigint: true });
    check(here.dev !== source.dev || here.ino !== source.ino, "state inside input");
    if (dirname(dir) === dir) break;
  }
  if (!existing) mkdirSync(state, { mode: 0o700 });
  const lock = join(state, "lock");
  try { mkdirSync(lock, { mode: 0o700 }); }
  catch (e) { if (e.code === "EEXIST") throw new Invalid("locked"); throw e; }
  try { return await compare(input, state); }
  finally {
    rmSync(join(lock, "cache"), { force: true });
    rmdirSync(lock);
  }
}

const start = Date.now();
try {
  const result = await run();
  console.log(JSON.stringify({ ...result, elapsedMs: Date.now() - start }));
  process.exitCode = { match: 0, different: 1, unknown: 2 }[result.status];
} catch (e) {
  // Native errors may contain file names or pieces of a source row.
  console.log(JSON.stringify({ status: "unknown", reason: e instanceof Invalid ? e.message : "read or format error" }));
  process.exitCode = 2;
}
