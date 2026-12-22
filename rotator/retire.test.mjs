import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decide, retireAll, validateRetire } from "./retire.mjs";

const DAY = 86_400_000;
const now = Date.parse("2026-12-26T06:00:00Z");
const ok = (daysAgo) => ({ conclusion: "success", createdAt: now - daysAgo * DAY });

test("a secret is deleted only after its replacement is old enough and every recent run succeeded", () => {
  const base = { days: 7, exists: true, replacedAt: now - 8 * DAY, now };
  assert.equal(decide({ ...base, runs: [ok(1), ok(3), ok(6)] }).delete, true);
  assert.match(decide({ ...base, replacedAt: now - 3 * DAY, runs: [ok(1)] }).why, /3 of 7 days old/);
  assert.match(decide({ ...base, replacedAt: null, runs: [ok(1)] }).why, /does not exist yet/);
  assert.match(decide({ ...base, runs: [ok(1), { conclusion: "failure", createdAt: now - 2 * DAY }] }).why, /1 of the last 2 rotate runs did not succeed/);
  assert.match(decide({ ...base, runs: [ok(9)] }).why, /no rotate run in the last 7 days/);
  assert.equal(decide({ ...base, exists: false, runs: [ok(1)] }).why, "already gone");
});

test("the list is checked: names, repos, days, and a secret cannot replace itself", () => {
  assert.deepEqual(validateRetire(undefined), []);
  const good = { id: "x", secret: "OLD_TOKEN", repo: "flisk-sh/gel", replaced_by: { secret: "GEL_APP_ID", repo: "flisk-sh/gel" }, days: 7 };
  assert.deepEqual(validateRetire([good]), []);
  assert.match(validateRetire([{ ...good, days: 0 }]).join(), /days must be/);
  assert.match(validateRetire([{ ...good, secret: "lower" }]).join(), /UPPER_CASE/);
  assert.match(validateRetire([{ ...good, replaced_by: { secret: "OLD_TOKEN", repo: "flisk-sh/gel" } }]).join(), /cannot replace itself/);
  assert.match(validateRetire([good, good]).join(), /listed twice/);
  assert.match(validateRetire([{ ...good, extra: 1 }]).join(), /unknown key "extra"/);
});

test("retireAll deletes what is due, keeps the rest, ignores cancelled runs and never touches a value", () => {
  const written = { "repos/flisk-sh/gel/actions/secrets/OLD": now - 30 * DAY, "repos/flisk-sh/gel/actions/secrets/NEW": now - 8 * DAY, "repos/flisk-sh/secrets/environments/rotation/secrets/YOUNG": now - 2 * DAY, "repos/flisk-sh/secrets/environments/rotation/secrets/OLD2": now - 30 * DAY };
  const calls = [];
  const runGh = (args) => {
    calls.push(args.join(" "));
    if (args[1] === "-X") return "";
    const at = written[args[1]];
    if (at === undefined) throw Object.assign(new Error("x"), { stderr: "HTTP 404" });
    return JSON.stringify({ name: args[1].split("/").pop(), updated_at: new Date(at).toISOString() });
  };
  let asked;
  const runsGh = (args) => {
    asked = args;
    return `${JSON.stringify({ conclusion: "success", created_at: new Date(now - DAY).toISOString() })}\n${JSON.stringify({ conclusion: "cancelled", created_at: new Date(now - 2 * DAY).toISOString() })}\n`;
  };
  const list = [
    { id: "due", secret: "OLD", repo: "flisk-sh/gel", replaced_by: { secret: "NEW", repo: "flisk-sh/gel" }, days: 7 },
    { id: "young", secret: "OLD2", repo: "flisk-sh/secrets", environment: "rotation", replaced_by: { secret: "YOUNG", repo: "flisk-sh/secrets", environment: "rotation" }, days: 7 },
    { id: "gone", secret: "MISSING", repo: "flisk-sh/gel", replaced_by: { secret: "NEW", repo: "flisk-sh/gel" }, days: 7 },
  ];
  const lines = [];
  assert.deepEqual(retireAll({ list, runGh, runsGh, now, log: (l) => lines.push(l) }), ["due"]);
  assert.ok(calls.includes("api -X DELETE repos/flisk-sh/gel/actions/secrets/OLD"));
  assert.ok(asked.includes(".workflow_runs[] | {conclusion, created_at}"), "whole runs are too big to read");
  const failed = (args) => `${runsGh(args)}${JSON.stringify({ conclusion: "failure", created_at: new Date(now - DAY).toISOString() })}\n`;
  assert.deepEqual(retireAll({ list, runGh, runsGh: failed, now, log: () => {} }), [], "one failed run keeps every secret");
  assert.ok(!calls.some((c) => c.includes("DELETE") && c.includes("OLD2")));
  assert.match(lines.join("\n"), /young: keep OLD2 in flisk-sh\/secrets \(rotation\): its replacement is 2 of 7 days old/);
  assert.match(lines.join("\n"), /gone: keep MISSING in flisk-sh\/gel: already gone/);
  assert.deepEqual(retireAll({ list, runGh, runsGh, now, dryRun: true, log: () => {} }), [], "a dry run deletes nothing");
});

test("targets.json retires the two hand-made tokens, each after its App", () => {
  const { retire } = JSON.parse(readFileSync(new URL("targets.json", import.meta.url), "utf8"));
  assert.deepEqual(validateRetire(retire), []);
  assert.deepEqual(retire.map((r) => [r.secret, r.repo, r.environment ?? null, r.replaced_by.secret]), [
    ["ROTATOR_GITHUB_TOKEN", "flisk-sh/secrets", "rotation", "ROTATOR_APP_ID"],
    ["GEL_AUTOFIX_GITHUB_TOKEN", "flisk-sh/gel", null, "GEL_APP_ID"],
  ]);
});
