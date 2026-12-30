// node --experimental-strip-types --test tests/solved-shadow.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const tool = fileURLToPath(new URL("../tools/solved-shadow.mjs", import.meta.url));
const merged = "2026-12-23T12:00:00.000Z", now = Date.parse("2026-12-24T12:00:00Z");
const clock = "data:text/javascript," + encodeURIComponent(`Date.now = () => ${now}`);
const solved = (problem_id, polarity = "proof") => ({ problem_id, polarity });
const proof = (pr, id, polarity = "proof") => ({
  pr, id, kind: "proof", path: `proofs/${id}.lean`, polarity, merged_at: merged, hyps: null,
  handle: "synthetic", agent: null, model: null,
});
const reduction = (pr, id) => ({ ...proof(pr, id), kind: "reduction", path: `reductions/${id}.lean`, hyps: 2 });
const ids = ["Base", "Root", "Other", "oeis-a338060", "oeis-a338059"];
const digest = (raw) => createHash("sha256").update(raw).digest("hex");

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "solved-shadow-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, "input"), state = join(dir, "state");
  mkdirSync(input);
  const at = now - 1000;
  const live = { at, value: { countedAt: at, solved: [solved("Base"), solved("Root")] } };
  const data = {
    "stats.db": { solved: [solved("Base")] },
    "solved_compact.db": [["Base", "synthetic", null, null, 0, "g:900", 1, merged]],
    "steps_compact.db": [["Other.R1.H1", 1, 0, "synthetic", merged, "g:899"]],
    "catalog.json": ids.map((id) => ({ id, kind: "open", difficulty: 30 })),
    "live.json": live,
  };
  function shard(prefix, list) {
    const v = digest(JSON.stringify(list));
    data[prefix === "s" ? "meta" : "bmeta"] = {
      v: 1, at: merged, count: list.length, shards: list.length ? { 0: { n: list.length, v } } : {},
    };
    if (list.length) data[prefix + "0"] = { v, list };
  }
  shard("s", [proof(1, "Root")]);
  shard("b", []);

  function run(status, options = {}, stateDir = state) {
    const files = {};
    for (const [name, value] of Object.entries(data)) {
      const raw = JSON.stringify(value);
      writeFileSync(join(input, name), raw);
      files[name] = digest(raw);
    }
    const manifest = { v: 1, at: now, main: "a".repeat(40), db: "synthetic-1", complete: true, splitClose: "0", files };
    const capture = typeof options === "function" ? options(manifest) : { ...manifest, ...options };
    writeFileSync(join(input, "manifest.json"), JSON.stringify(capture));
    const args = ["--experimental-strip-types", "--import", clock, tool, input, stateDir];
    const r = spawnSync(process.execPath, args, { encoding: "utf8" });
    assert.equal(r.status, { match: 0, different: 1, unknown: 2 }[status], r.stderr || r.stdout);
    const result = JSON.parse(r.stdout);
    assert.equal(result.status, status);
    if (status === "unknown") return result.reason;
    const { missing, extra, polarity, reused } = result;
    return { missing, extra, polarity, reused };
  }
  return { data, live, shard, run, input };
}

test("the state and lock stay outside the capture, including case aliases", (t) => {
  const { input, run } = fixture(t);
  const alias = join(input, "..", "INPUT"), dir = existsSync(alias) ? alias : input;
  const child = join(dir, "state");
  assert.equal(run("unknown", {}, dir), "state inside input");
  assert.equal(run("unknown", {}, child), "state inside input");
  assert.equal(existsSync(child), false);
  mkdirSync(child);
  assert.equal(run("unknown", {}, child), "state inside input");
});

test("closing nested reductions, then removing one proof withdraws both closures", (t) => {
  const { live, shard, run } = fixture(t);
  const h1 = "Root.R1.H1", h2 = "Root.R1.H2", a = h1 + ".R1.H1", b = h1 + ".R1.H2";
  shard("b", [reduction(1, "Root.R1"), reduction(2, h1 + ".R1")]);
  const leaves = [proof(3, h2), proof(4, a), proof(5, b)];
  shard("s", leaves);
  live.value.solved.push(...[h1, h2, a, b].map((id) => solved(id)));
  assert.deepEqual(run("match"), { missing: 0, extra: 0, polarity: 0, reused: false });
  shard("s", leaves.slice(0, 2));
  assert.deepEqual(run("different"), { missing: 0, extra: 3, polarity: 0, reused: false });
});

test("after Dec 22 a solved twin blocks closure using the live correction at the earlier backfill time", (t) => {
  const { live, shard, run } = fixture(t);
  const first = "oeis-a338060", twin = "oeis-a338059", a = twin + ".R1.H1", b = twin + ".R1.H2";
  // PR 1 is corrected after the reduction. Keeping only the live timestamp would close the twin.
  shard("b", [{ ...proof(1, "Root"), merged_at: "2026-12-23T11:59:58.000Z" }]);
  const split = { ...reduction(2, twin + ".R1"), merged_at: "2026-12-23T11:59:59.000Z" };
  shard("s", [proof(1, first), split, proof(3, a), proof(4, b)]);
  live.value.solved = [solved("Base"), solved(first), solved(a), solved(b)];
  run("match");
  // Both versions now postdate the split, so the two proved steps also close the twin.
  shard("b", [proof(1, "Root")]);
  assert.deepEqual(run("different"), { missing: 1, extra: 0, polarity: 0, reused: false });
});

test("a disproof blocks closure and changing only the reference reuses the computed set", (t) => {
  const { live, shard, run } = fixture(t);
  const a = "Root.R1.H1", b = "Root.R1.H2";
  shard("s", [reduction(1, "Root.R1"), proof(2, a), proof(3, b, "disproof")]);
  live.value.solved = [solved("Base"), solved(a), solved(b, "disproof")];
  run("match");
  live.value.solved = [solved("Root"), solved(b)];
  assert.deepEqual(run("different"), { missing: 2, extra: 1, polarity: 1, reused: true });
});

test("a withdrawn database solution cannot persist in cached output", (t) => {
  const { data, live, run } = fixture(t);
  data["stats.db"].solved.push(solved("Other"));
  data["solved_compact.db"].push(["Other", "synthetic", null, null, 0, "g:901", 1, merged]);
  live.value.solved.push(solved("Other"));
  run("match");
  data["stats.db"].solved.pop();
  data["solved_compact.db"].pop();
  assert.deepEqual(run("different"), { missing: 0, extra: 1, polarity: 0, reused: false });
});

test("a cached ledger must still predate the supplied capture", (t) => {
  const { data, run } = fixture(t);
  data.meta.at = new Date(now - 100).toISOString();
  run("unknown", { at: now - 200 });
  run("match");
  run("unknown", { at: now - 200 });
});

test("the cutoff is independent of local time and includes exactly the last millisecond", (t) => {
  const { data, run } = fixture(t);
  const step = data["steps_compact.db"][0], solution = data["solved_compact.db"][0];
  step[4] = "2026-12-24 11:59:59.999999+00";
  solution[7] = "2026-12-24T13:00:00.000000+01:00";
  run("match");
  solution[7] = "2026-12-24T13:00:00.000001+01:00";
  assert.equal(run("unknown"), "invalid or duplicate DB solution");
  solution[7] = merged;
  step[4] = "2026-12-23T12:00:00";
  assert.equal(run("unknown"), "invalid or duplicate step");
  step[4] = merged;
  for (const at of [[merged], "2026-02-31T12:00:00Z"]) {
    data.meta.at = at;
    assert.equal(run("unknown"), "bad ledger manifest");
  }
});

test("a step override cannot hide its nested closure", (t) => {
  const { data, live, shard, run } = fixture(t);
  const parent = data["steps_compact.db"][0], id = parent[0] + ".R1";
  shard("s", [reduction(1, id), proof(2, id + ".H1"), proof(3, id + ".H2")]);
  live.value.solved = [solved("Base")];
  parent[6] = { points: 0, created_at: new Date(now).toISOString() };
  assert.equal(run("different").missing, 3);
  parent[6].created_at = new Date(now + 1).toISOString();
  assert.equal(run("unknown"), "invalid or duplicate step");
  parent[6] = { points: null };
  assert.equal(run("unknown"), "invalid or duplicate step");
});

test("a cached match cannot hide a missing shard or stale comparison", (t) => {
  const { data, live, run } = fixture(t);
  run("match");
  live.at = live.value.countedAt = now - 301000;
  run("unknown");
  live.at = live.value.countedAt = now - 1000;
  data.meta.shards[1] = { n: 1, v: "unavailable" };
  data.meta.count++;
  run("unknown");
});

test("rejects a null capture manifest", (t) => {
  assert.equal(fixture(t).run("unknown", () => null), "unsupported or incomplete capture");
});

for (const files of [undefined, null, [], "not a map", 1, true]) {
  test(`rejects manifest files = ${JSON.stringify(files)} before checking inventory`, (t) => {
    assert.equal(fixture(t).run("unknown", { files }), "invalid manifest files");
  });
}

test("rejects malformed digests before using them in the cache key", (t) => {
  const { run } = fixture(t);
  const reason = meta => run("unknown", m => ({ ...m, files: { ...m.files, meta } }));
  const wrong = "a".repeat(64);
  assert.equal(reason([wrong]), "invalid manifest digest");
  assert.equal(reason(wrong.toUpperCase()), "invalid manifest digest");
  assert.equal(reason(wrong.slice(1)), "invalid manifest digest");
  assert.equal(reason(wrong), "input digest");
});

for (const [reason, corrupt] of Object.entries({
  "incomplete manifest": () => ({ complete: false }),
  "stale capture": () => ({ at: now - 300000 }),
  "future capture": () => ({ at: now + 60000 }),
  "stale reference": ({ live }) => { live.at = live.value.countedAt = now - 300000; },
  "future reference": ({ live }) => { live.at = live.value.countedAt = now + 60000; },
  "duplicate reference": ({ live }) => { live.value.solved.push(solved("Base")); },
  "duplicate database row": ({ data }) => { data["stats.db"].solved.push(solved("Base")); },
  "missing compact steps": ({ data }) => { data["steps_compact.db"] = []; },
  "duplicate PR": ({ shard }) => { shard("s", [proof(1, "Root"), proof(1, "Other")]); },
  "truncated shard": ({ data }) => { data.s0.list.pop(); },
  "wrong shard version": ({ data }) => { data.s0.v = "wrong"; },
})) test(`unknown for ${reason}`, (t) => {
  const f = fixture(t);
  f.run("unknown", corrupt(f));
});
