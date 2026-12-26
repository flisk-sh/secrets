// Tests for providerKeys (ADR-0036). Run with: node --test rotator/*.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { changedIds } from "./changed-ids.mjs";
import { cloudflare, createRotator, validateConfig } from "./rotate.mjs";

const real = JSON.parse(readFileSync(new URL("targets.json", import.meta.url), "utf8"));
const DAY = 86_400_000;
const START = Date.parse("2026-12-24T09:23:00Z");
const FIRST = "202612240923";
const entry = (over = {}) => ({
  id: "openrouter", provider: "openrouter", from: "OPENROUTER_MANAGEMENT_KEY", monthlyLimitUsd: 1,
  copies: [{ worker: "flisk-chat", secret: "OPENROUTER_KEY" }, { worker: "flisk-inference", secret: "OPENROUTER_API_KEY" }], ...over,
});

/** Cloudflare Workers and OpenRouter's key list, both in memory. `fail(what)` breaks one call: "POST /keys", "PUT flisk-chat". */
function world(entries = [entry()]) {
  const w = {
    now: START, logs: [], made: 0, cfTokens: 0, fail: () => false, manager: { is_management_key: true, expires_at: null }, managerStatus: 200, keys: [],
    workers: { "flisk-chat": { OPENROUTER_KEY: "SECRET-BY-HAND" }, "flisk-inference": {}, "flisk-other": {} }, env: { OPENROUTER_MANAGEMENT_KEY: "SECRET-MANAGER" }, repos: { "flisk-sh/chat": {} },
  };
  const cfReply = (result, status = 200) => new Response(JSON.stringify({ success: status < 400, result, errors: [] }), { status });
  const cfFetch = async (url, { method, body }) => {
    const path = new URL(url).pathname.replace("/client/v4", "");
    if (path.endsWith("/tokens/verify")) return cfReply({ status: "active" });
    if (path.endsWith("/permission_groups")) return cfReply([{ id: "g", name: "Workers Scripts Write", scopes: ["com.cloudflare.api.account"] }]);
    if (path.endsWith("/workers/scripts")) return cfReply(Object.keys(w.workers).map((id) => ({ id })));
    const worker = path.match(/\/workers\/scripts\/([^/]+)\/secrets$/)?.[1];
    if (worker) {
      if (w.fail(`${method} ${worker}`)) return cfReply(null, 500);
      if (method === "GET") return cfReply(Object.keys(w.workers[worker]).map((name) => ({ name })));
      const { name, text } = JSON.parse(body);
      w.workers[worker][name] = text;
      return cfReply({});
    }
    w.cfTokens += method === "POST" ? 1 : -1;
    return cfReply({ id: "t", value: "SECRET-CF" });
  };
  const serviceFetch = async (url, { method, headers, body }) => {
    const { hostname, pathname, searchParams } = new URL(url);
    assert.equal(hostname, "openrouter.ai");
    const path = pathname.replace("/api/v1", "");
    const bearer = headers.authorization.slice(7);
    const reply = (data, status = 200, more = {}) => new Response(JSON.stringify({ data, ...more }), { status });
    if (w.fail(`${method} ${path.replace(/^\/keys\/.+/, "/keys/*")}`)) return reply(null, 500);
    if (path === "/key") {
      if (bearer === "SECRET-MANAGER") return reply(w.manager, w.managerStatus);
      return reply({}, w.keys.some((k) => k.value === bearer) ? 200 : 401);
    }
    assert.equal(bearer, "SECRET-MANAGER", "only the management key manages keys");
    if (path === "/keys" && method === "GET") {
      const from = Number(searchParams.get("offset"));
      return reply(w.keys.slice(from, from + 100).map(({ value: _value, ...k }) => k));
    }
    if (path === "/keys") {
      const asked = JSON.parse(body);
      const key = { hash: `h${++w.made}`, disabled: false, ...asked, value: `SECRET-OR-${w.made}` };
      w.keys.push(key);
      return reply({ hash: key.hash }, 201, { key: key.value });
    }
    const hash = path.slice("/keys/".length);
    if (method === "PATCH") Object.assign(w.keys.find((k) => k.hash === hash), JSON.parse(body));
    else w.keys = w.keys.filter((k) => k.hash !== hash);
    return reply({});
  };
  const runGh = async (args, { input } = {}) => {
    if (w.fail(`gh ${args[0]}`)) throw new Error("gh failed");
    if (args[0] === "secret") return void (w.repos[args[args.indexOf("--repo") + 1]][args[2]] = input);
    const [, repo, name] = args[1].match(/^repos\/([^/]+\/[^/]+)\/actions\/secrets\/(.+)$/);
    if (!(name in w.repos[repo])) throw Object.assign(new Error("not found"), { stderr: "HTTP 404" });
    return "{}";
  };
  const config = { rotateAfterDays: 60, expiresAfterDays: 90, graceHours: 24, targets: [], providerKeys: entries };
  w.run = (options) => createRotator({ config, runGh, cf: cloudflare({ token: "parent", fetch: cfFetch }), accountId: "a".repeat(32), githubTokens: w.env, serviceFetch, now: () => w.now, wait: async () => {}, log: (l) => w.logs.push(l) }).run(options);
  w.names = () => w.keys.map((k) => k.name).sort();
  w.later = (days) => (w.now += days * DAY);
  /** The key a Worker holds is one OpenRouter still knows. */
  w.works = (worker, secret) => w.keys.some((k) => k.value === w.workers[worker][secret]);
  return w;
}
const bothWork = (w) => assert.ok(w.works("flisk-chat", "OPENROUTER_KEY") && w.works("flisk-inference", "OPENROUTER_API_KEY"));

test("a key made by hand and a missing one are both replaced, each Worker with its own key", async () => {
  const w = world();
  await w.run();
  assert.deepEqual(w.names(), [`rotator/openrouter/flisk-chat/${FIRST}`, `rotator/openrouter/flisk-inference/${FIRST}`]);
  bothWork(w);
  assert.notEqual(w.workers["flisk-chat"].OPENROUTER_KEY, w.workers["flisk-inference"].OPENROUTER_API_KEY);
  assert.deepEqual([w.keys[0].expires_at, w.keys[0].limit, w.keys[0].limit_reset], ["2027-03-24T09:23:00Z", 1, "monthly"]);
  assert.equal(w.cfTokens, 0, "the temporary Cloudflare token is deleted");
  assert.doesNotMatch(w.logs.join("\n"), /SECRET/, "no key reaches the log");
});

test("nothing changes until it is due; then both keys work for a day before the old one goes", async () => {
  const w = world();
  await w.run();
  w.later(59);
  await w.run();
  assert.equal(w.made, 2);
  w.later(1);
  await w.run();
  assert.equal(w.keys.length, 4, "old and new");
  bothWork(w);
  w.later(0.5);
  await w.run();
  assert.equal(w.keys.length, 4, "still within the grace time");
  w.later(0.6);
  await w.run();
  assert.equal(w.keys.length, 2);
  bothWork(w);
});

test("a key that was disabled, deleted at OpenRouter, or lost by its Worker is replaced at once", async () => {
  for (const harm of [(w) => (w.keys[0].disabled = true), (w) => w.keys.shift(), (w) => delete w.workers["flisk-chat"].OPENROUTER_KEY]) {
    const w = world();
    await w.run();
    harm(w);
    w.later(1);
    await w.run();
    assert.equal(w.made, 3);
    bothWork(w);
  }
});

test("a new key that does not work is deleted, the Worker keeps the old one, the others go on, the run is red", async () => {
  const w = world();
  let checks = 0;
  w.fail = (what) => what === "GET /key" && ++checks > 1 && checks < 7; // the manager's check passes, then five for the first key
  await assert.rejects(w.run(), /openrouter/);
  assert.equal(w.workers["flisk-chat"].OPENROUTER_KEY, "SECRET-BY-HAND");
  assert.deepEqual(w.names(), [`rotator/openrouter/flisk-inference/${FIRST}`]);
  assert.match(w.logs.join("\n"), /FAILED, flisk-chat: the new key does not work .* so the old one stays/);
});

test("a run that stops right after the Worker got its key never deletes a key in use", async () => {
  const w = world();
  w.fail = (what) => what === "PATCH /keys/*";
  await assert.rejects(w.run(), /openrouter/);
  bothWork(w);
  w.fail = () => false;
  w.later(0.2);
  await w.run();
  bothWork(w);
  assert.equal(w.keys.length, 2, "the unfinished ones are gone, after the new ones were stored");
  assert.ok(w.names().every((n) => !n.endsWith("/pending")));
});

test("the management key: missing is a warning, refused or ordinary is red, and ending soon is red after the work is done", async () => {
  let w = world();
  w.env = {};
  await w.run();
  assert.match(w.logs.join("\n"), /::warning::openrouter: OPENROUTER_MANAGEMENT_KEY is not set/);
  w = world();
  w.managerStatus = 401;
  await assert.rejects(w.run());
  assert.match(w.logs.join("\n"), /refuses the management key/);
  w = world();
  w.manager = { is_management_key: false };
  await assert.rejects(w.run());
  assert.match(w.logs.join("\n"), /not a management key/);
  w = world();
  w.manager.expires_at = new Date(START + 10 * DAY).toISOString();
  await assert.rejects(w.run());
  assert.match(w.logs.join("\n"), /ends in 10 days/);
  bothWork(w);
});

test("a Worker nobody listed that holds the same secret is reported, not changed", async () => {
  const w = world();
  w.workers["flisk-other"].OPENROUTER_KEY = "SECRET-OTHER";
  await w.run();
  assert.equal(w.workers["flisk-other"].OPENROUTER_KEY, "SECRET-OTHER");
  const said = w.logs.join("\n");
  assert.match(said, /::warning::openrouter: a Worker that is not in its copies has OPENROUTER_KEY/);
  assert.doesNotMatch(said, /flisk-other/, "it may belong to a private repository, and this log is public");
});

test("a dry run changes nothing, more than a page of keys is read, and --force needs the id", async () => {
  const w = world();
  await w.run({ dryRun: true });
  assert.deepEqual([w.made, w.workers["flisk-chat"].OPENROUTER_KEY], [0, "SECRET-BY-HAND"]);
  for (let i = 0; i < 150; i++) w.keys.push({ hash: `x${i}`, name: `someone else ${i}`, disabled: false });
  await w.run();
  w.later(1);
  await w.run({ force: true });
  assert.equal(w.made, 2, "the keys behind the first page were found");
  await w.run({ only: "openrouter", force: true });
  assert.equal(w.made, 4);
  assert.equal(w.keys.filter((k) => k.name.startsWith("someone else")).length, 150, "keys of other people are never touched");
});

test("targets.json lists chat and inference, a merge that changes the entry runs it, and mistakes are named", () => {
  validateConfig(real);
  assert.deepEqual(real.providerKeys[0].copies.map((c) => c.worker), ["flisk-chat", "flisk-inference"]);
  assert.deepEqual(changedIds({}, { providerKeys: [entry()] }), ["openrouter"]);
  const bad = (over) => () => validateConfig({ rotateAfterDays: 60, expiresAfterDays: 90, graceHours: 24, providerKeys: [entry(over)] });
  assert.throws(bad({ provider: "acme" }), /needs provider as one of openrouter/);
  assert.throws(bad({ monthlyLimitUsd: undefined }), /monthlyLimitUsd above 0/);
  assert.throws(bad({ copies: [] }), /at least one Worker/);
  assert.throws(bad({ copies: [{ worker: "a", secret: "K" }, { worker: "a", secret: "L" }] }), /lists a twice/);
  assert.throws(bad({ copies: [{ worker: "a", githubRepo: "b/c", secret: "K" }] }), /exactly one of worker and githubRepo/);
  assert.throws(bad({ copies: [{ secret: "K" }] }), /exactly one of worker and githubRepo/);
  assert.throws(bad({ copies: [{ githubRepo: "chat", secret: "K" }] }), /githubRepo as owner\/name/);
});

test("a line break in an error from outside does not start a new line in the log", async () => {
  const w = world();
  w.fail = () => {
    throw new Error("bad\n::error::forged");
  };
  await assert.rejects(w.run());
  assert.match(w.logs.join("\n"), /bad ::error::forged/);
  assert.ok(w.logs.every((l) => !/[\r\n]/.test(l)));
});

const tests = () => entry({ id: "openrouter-tests", copies: [{ githubRepo: "flisk-sh/chat", secret: "CODE_EVAL_OPENROUTER_KEY" }] });
const repoWorks = (w) => assert.ok(w.keys.some((k) => k.value === w.repos["flisk-sh/chat"].CODE_EVAL_OPENROUTER_KEY));

test("a repository gets a key of its own for a test, and the keys of the Workers stay as they are", async () => {
  const w = world([entry(), tests()]);
  await w.run({ only: "openrouter" });
  const live = structuredClone(w.workers);
  await w.run({ only: "openrouter-tests", force: true });
  repoWorks(w);
  assert.deepEqual(w.workers, live);
  assert.deepEqual(w.names(), [`rotator/openrouter-tests/github:flisk-sh/chat/${FIRST}`, `rotator/openrouter/flisk-chat/${FIRST}`, `rotator/openrouter/flisk-inference/${FIRST}`]);
  assert.equal(w.keys.at(-1).limit, 1);
  await w.run();
  assert.equal(w.made, 3, "nothing is due");
  assert.doesNotMatch(w.logs.join("\n"), /SECRET/, "no key reaches the log");
});

test("a repository's key is replaced when it is due or its secret is gone, and a failed write is repaired by the next run", async () => {
  const w = world([tests()]);
  await w.run();
  w.later(60);
  await w.run();
  assert.equal(w.made, 2);
  repoWorks(w);
  w.later(2);
  await w.run();
  assert.equal(w.keys.length, 1, "the old one goes after a day");
  delete w.repos["flisk-sh/chat"].CODE_EVAL_OPENROUTER_KEY;
  w.fail = (what) => what === "gh secret";
  await assert.rejects(w.run(), /openrouter-tests/);
  assert.match(w.logs.at(-1), /github:flisk-sh\/chat: gh failed/);
  w.fail = () => false;
  w.later(1);
  await w.run();
  repoWorks(w);
  assert.ok(w.names().every((name) => !name.endsWith("/pending")));
});

test("the real entry gives chat's test a key, apart from the live Workers", () => {
  assert.deepEqual(real.providerKeys.map((e) => e.id), ["openrouter", "openrouter-tests", "openrouter-agents"]);
  assert.deepEqual(real.providerKeys[1].copies, [{ githubRepo: "flisk-sh/chat", secret: "CODE_EVAL_OPENROUTER_KEY" }]);
});

test("the agents share one key, under a name no other entry uses, so no run calls it made by hand", () => {
  const agents = real.providerKeys.find((e) => e.id === "openrouter-agents");
  assert.deepEqual(agents.copies, [{ worker: "flisk-bot", secret: "AGENT_OPENROUTER_KEY" }]);
  const others = real.providerKeys.filter((e) => e !== agents).flatMap((e) => e.copies.map((c) => c.secret));
  assert.ok(!others.includes("AGENT_OPENROUTER_KEY"));
});
