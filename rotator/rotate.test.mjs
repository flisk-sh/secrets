import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { cloudflare, createRotator, validateConfig } from "./rotate.mjs";

const DAY = 86_400_000;
const START = Date.parse("2026-12-17T00:00:00Z");
const ACCOUNT = "a".repeat(32);
const real = JSON.parse(readFileSync(new URL("targets.json", import.meta.url), "utf8"));

/** A Cloudflare account and a GitHub secret store in memory, with one clock that the tests move. */
function world({ targets, breakVerify, breakGh } = {}) {
  const state = { now: START, tokens: [], secrets: new Map(), logs: [], ghArgs: [], made: 0 };
  const config = {
    rotateAfterDays: 60,
    expiresAfterDays: 90,
    graceHours: 24,
    targets: targets ?? [
      { id: "site", enabled: true, repo: "o/site", environment: "prod", secret: "CF", permissions: ["Workers Scripts Edit", "Zone Read"], zones: ["x.si"] },
    ],
  };
  const groups = [
    { id: "g-scripts", name: "Workers Scripts Write", scopes: ["com.cloudflare.api.account"] },
    { id: "g-zone", name: "Zone Read", scopes: ["com.cloudflare.api.account.zone"] },
  ];
  const reply = (result, status = 200) => new Response(JSON.stringify({ success: status < 400, result, errors: status < 400 ? [] : [{ code: status, message: "no" }] }), { status });
  const fetch = async (url, { method, headers, body }) => {
    const { pathname, searchParams } = new URL(url);
    const path = pathname.replace("/client/v4", "");
    const bearer = headers.authorization.slice(7);
    if (path === `/accounts/${ACCOUNT}/tokens/verify`) {
      const known = bearer === "parent" || state.tokens.some((t) => t.value === bearer);
      return known && !(breakVerify && bearer !== "parent") ? reply({ status: "active" }) : reply(null, 401);
    }
    if (bearer !== "parent") return reply(null, 403);
    if (path === "/zones") return reply(searchParams.get("name").endsWith(".si") ? [{ id: "z1", account: { id: ACCOUNT } }] : []);
    if (path.endsWith("/permission_groups")) return reply(groups);
    if (path === `/accounts/${ACCOUNT}/tokens` && method === "POST") {
      const token = { ...JSON.parse(body), id: `t${++state.made}`, value: `SECRET-VALUE-${state.made}`, status: "active", issued_on: new Date(state.now).toISOString() };
      state.tokens.push(token);
      return reply(token);
    }
    if (path === `/accounts/${ACCOUNT}/tokens`) {
      const page = Number(searchParams.get("page"));
      return reply(state.tokens.slice((page - 1) * 50, page * 50).map(({ value, ...t }) => t));
    }
    if (method === "DELETE") {
      state.tokens = state.tokens.filter((t) => t.id !== path.split("/").at(-1));
      return reply({});
    }
    return reply(null, 404);
  };
  const runGh = async (args, { input } = {}) => {
    state.ghArgs.push(args.join(" "));
    if (args[0] === "api") {
      const hit = state.secrets.get(args[1]);
      if (!hit) throw Object.assign(new Error("gh"), { stderr: "gh: Not Found (HTTP 404)" });
      return JSON.stringify({ updated_at: new Date(hit.at).toISOString() });
    }
    const [, , name, , repo, , env] = args;
    if (breakGh?.(repo)) throw new Error("gh secret set: HTTP 403");
    state.secrets.set(`repos/${repo}/${env ? `environments/${env}` : "actions"}/secrets/${name}`, { value: input, at: state.now });
    return "";
  };
  const rotator = () => createRotator({ config, cf: cloudflare({ token: "parent", fetch }), runGh, now: () => state.now, wait: async () => {}, log: (line) => state.logs.push(line) });
  return { state, run: (options) => rotator().run(options), check: () => rotator().check(), secret: () => state.secrets.get("repos/o/site/environments/prod/secrets/CF")?.value };
}

test("the first run makes a narrow token that expires, and stores it", async () => {
  const w = world();
  await w.run();
  assert.equal(w.secret(), "SECRET-VALUE-1");
  const [token] = w.state.tokens;
  assert.equal(token.expires_on, "2027-03-17T00:00:00Z");
  assert.deepEqual(token.policies, [
    { effect: "allow", permission_groups: [{ id: "g-scripts" }], resources: { [`com.cloudflare.api.account.${ACCOUNT}`]: "*" } },
    { effect: "allow", permission_groups: [{ id: "g-zone" }], resources: { "com.cloudflare.api.account.zone.z1": "*" } },
  ]);
});

test("a token is kept until it is due, then replaced, and the old one goes after the grace period", async () => {
  const w = world();
  await w.run();
  w.state.now += 59 * DAY;
  await w.run();
  assert.equal(w.state.made, 1);
  w.state.now += DAY;
  await w.run();
  assert.equal(w.secret(), "SECRET-VALUE-2");
  assert.equal(w.state.tokens.length, 2, "a running deploy can still use the old token");
  w.state.now += DAY / 2;
  await w.run();
  assert.equal(w.state.tokens.length, 2);
  w.state.now += DAY / 2;
  await w.run();
  assert.deepEqual(w.state.tokens.map((t) => t.value), ["SECRET-VALUE-2"]);
});

test("a secret that was deleted, or never stored, is made again", async () => {
  const w = world();
  await w.run();
  w.state.secrets.clear();
  await w.run();
  assert.equal(w.secret(), "SECRET-VALUE-2");
  w.state.now += DAY;
  w.state.tokens.push({ id: "crash", name: "rotator/site/crash", status: "active", value: "lost", issued_on: new Date(w.state.now).toISOString() });
  await w.run();
  assert.equal(w.secret(), "SECRET-VALUE-3");
});

test("when storing or checking fails, the unused token is deleted and the old secret stays", async () => {
  let broken = false;
  const w = world({ breakGh: () => broken });
  await w.run();
  broken = true;
  await assert.rejects(w.run({ force: true }), /1 of 1 targets failed: site/);
  assert.equal(w.secret(), "SECRET-VALUE-1");
  assert.deepEqual(w.state.tokens.map((t) => t.id), ["t1"]);

  const v = world({ breakVerify: true });
  await assert.rejects(v.run());
  assert.equal(v.state.tokens.length, 0);
  assert.equal(v.secret(), undefined);
});

test("one broken target does not stop the next one", async () => {
  const target = (id) => ({ id, enabled: true, repo: `o/${id}`, secret: "CF", permissions: ["Workers Scripts Write"] });
  const w = world({ targets: [target("bad"), target("good")], breakGh: (repo) => repo === "o/bad" });
  // No zones here, so the account cannot be derived.
  await assert.rejects(w.run(), /CLOUDFLARE_ACCOUNT_ID/);
  const z = world({ targets: [target("bad"), { ...target("good"), zones: ["x.si"] }], breakGh: (repo) => repo === "o/bad" });
  await assert.rejects(z.run(), /1 of 2 targets failed: bad/);
  assert.equal(z.state.secrets.get("repos/o/good/actions/secrets/CF").value, "SECRET-VALUE-2");
});

test("tokens made by hand, or for another target, are never touched, also past the first page", async () => {
  const w = world();
  const others = Array.from({ length: 60 }, (_, i) => ({ id: `hand${i}`, name: i ? `deploy ${i}` : "rotator/site-two/x", status: "active", issued_on: "2020-01-01T00:00:00Z" }));
  w.state.tokens.push(...others);
  await w.run();
  w.state.now += 61 * DAY;
  await w.run();
  w.state.now += 2 * DAY;
  await w.run();
  assert.equal(w.state.tokens.length, 61);
  assert.equal(w.state.made, 2, "its own token is found on page two");
});

test("plan changes nothing, and a target that is off is left alone", async () => {
  const w = world();
  await w.run({ dryRun: true });
  assert.equal(w.state.made, 0);
  assert.equal(w.state.secrets.size, 0);
  const off = world({ targets: [{ id: "site", enabled: false, repo: "o/site", secret: "CF", permissions: ["Zone Read"], zones: ["x.si"] }] });
  await off.run();
  assert.equal(off.state.made, 0);
  await assert.rejects(off.run({ only: "site" }), /is off/);
});

test("no token value reaches the log or a command argument", async () => {
  const w = world();
  await w.run();
  await w.run({ force: true });
  assert.doesNotMatch([...w.state.logs, ...w.state.ghArgs].join("\n"), /SECRET-VALUE|parent/);
});

test("check fails on a permission or zone that does not exist", async () => {
  const t = (over) => [{ id: "a", enabled: true, repo: "o/a", secret: "CF", permissions: ["Zone Read"], zones: ["x.si"], ...over }];
  await world({ targets: t({}) }).check();
  await assert.rejects(world({ targets: t({ permissions: ["Zone Reed"] }) }).check(), /no account or zone permission called "Zone Reed"/);
  await assert.rejects(world({ targets: t({ zones: ["x.nope"] }) }).check(), /Zone x.nope: expected one match, found 0/);
});

test("targets.json is valid, and bad configs are refused", () => {
  validateConfig(real);
  const [first] = real.targets;
  assert.throws(() => validateConfig({ ...real, rotateAfterDays: 90 }), /must be below/);
  assert.throws(() => validateConfig({ ...real, targets: [first, { ...first, id: "copy" }] }), /same secret/);
  assert.throws(() => validateConfig({ ...real, targets: [{ ...first, enviroment: "x" }] }), /unknown field "enviroment"/);
});

test("the schema, the code and the example in AGENTS.md agree", () => {
  const schema = JSON.parse(readFileSync(new URL("targets.schema.json", import.meta.url), "utf8"));
  const target = schema.properties.targets.items;
  const example = JSON.parse(readFileSync(new URL("../AGENTS.md", import.meta.url), "utf8").match(/```json\n([\s\S]*?)```/)[1]);
  // The example uses every field, so this fails when the code or the schema gains or loses one.
  assert.deepEqual(Object.keys(example).sort(), Object.keys(target.properties).sort());
  validateConfig({ ...real, targets: [example] });
  for (const key of target.required) {
    const { [key]: _, ...without } = example;
    assert.throws(() => validateConfig({ ...real, targets: [without] }), `${key} is required`);
  }
  const { environment, zones, ...minimal } = example;
  validateConfig({ ...real, targets: [minimal] });
  assert.deepEqual(Object.keys(real).sort(), Object.keys(schema.properties).sort());
});
