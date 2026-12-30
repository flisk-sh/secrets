import assert from "node:assert/strict";
import { test } from "node:test";
import { changedIds } from "./changed-ids.mjs";
import { makeOnce } from "./once-keys.mjs";
import { validateConfig } from "./rotate.mjs";

const entry = { id: "seal", worker: "app", secret: "SEAL_KEY" };
const world = (has) => {
  const sets = [], logs = [];
  return { sets, logs, secrets: { list: async () => has, set: async (...a) => { sets.push(a); } }, log: (l) => logs.push(l) };
};

test("a missing secret is made, is random, and is not printed", async () => {
  const a = world(["OTHER"]), b = world([]);
  assert.equal(await makeOnce(entry, a), true);
  await makeOnce(entry, b);
  const [worker, name, value] = a.sets[0];
  assert.deepEqual([worker, name], ["app", "SEAL_KEY"]);
  assert.match(value, /^[\w-]{43}$/);
  assert.notEqual(value, b.sets[0][2]);
  assert.ok(!a.logs.join().includes(value));
});

test("one that exists is never replaced, and a plan changes nothing", async () => {
  const has = world(["SEAL_KEY"]), plan = world([]);
  assert.equal(await makeOnce(entry, has), false);
  await makeOnce(entry, { ...plan, dryRun: true });
  assert.deepEqual([has.sets, plan.sets], [[], []]);
});

test("a list that cannot be read makes nothing", async () => {
  const w = world([]);
  w.secrets.list = async () => { throw new Error("404"); };
  await assert.rejects(makeOnce(entry, w));
  assert.deepEqual(w.sets, []);
});

test("targets.json is checked, and a merge that adds an entry runs it", () => {
  const base = { rotateAfterDays: 60, expiresAfterDays: 90, graceHours: 24, targets: [] };
  const check = (onceKeys) => validateConfig({ ...base, onceKeys });
  assert.doesNotThrow(() => check([entry]));
  for (const bad of [{ ...entry, secret: "seal" }, { ...entry, worker: "" }, { ...entry, more: 1 }]) assert.throws(() => check([bad]), /seal/);
  assert.throws(() => check([entry, { ...entry, id: "again" }]), /twice/);
  assert.deepEqual(changedIds({ ...base }, { ...base, onceKeys: [entry] }), ["seal"]);
});
