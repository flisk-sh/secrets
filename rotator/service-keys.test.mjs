// Tests for serviceKeys (ADR-0033). Run with: node --test rotator/*.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { changedIds } from "./changed-ids.mjs";
import { cloudflare, createRotator, validateConfig } from "./rotate.mjs";
import { createPublicKey, verify } from "node:crypto";

const real = JSON.parse(readFileSync(new URL("targets.json", import.meta.url), "utf8"));
const ACCOUNT = "a".repeat(32);
const DAY = 86_400_000;
const START = Date.parse("2026-12-21T09:23:00Z");
const FIRST = "202612210923";
/** The newest FS1_KEY_<time> of a Worker's secrets, as {kid, privateKey}. */
const signingKey = (secrets) => {
  const kid = Object.keys(secrets).filter((n) => /^FS1_KEY_\d{12}$/.test(n)).map((n) => n.slice(8)).sort().at(-1);
  return kid && { kid, privateKey: secrets[`FS1_KEY_${kid}`] };
};

/** GitHub Actions secrets in memory: "api .../actions/secrets/NAME" reads one, "secret set NAME --repo R" writes one. */
function ghFake(w, args, input) {
  if (args[0] === "api") {
    const name = args[1].split("/").at(-1);
    if (name in w.gh) return "{}";
    throw Object.assign(new Error("gh"), { stderr: "HTTP 404" });
  }
  if (args[0] === "secret" && args[1] === "set") {
    if (w.failGh) throw Object.assign(new Error("gh"), { stderr: "HTTP 500" });
    w.gh[args[2]] = input;
  }
  return "";
}

/** What a service does with a test call: 204 for a JWT signed with a public key it holds, else 401. */
function answerCheck(request, { secrets, aud, now }) {
  const token = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
  const [head, body, signature] = token.split(".");
  try {
    const header = JSON.parse(Buffer.from(head, "base64url"));
    const claims = JSON.parse(Buffer.from(body, "base64url"));
    const x = secrets[`FS1_PUB_${claims.iss.toUpperCase().replace(/-/g, "_")}_${header.kid}`];
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" });
    const ok =
      header.alg === "EdDSA" && header.typ === "flisk-service+jwt" && claims.aud === aud && claims.scope === "check" && claims.why === "cleanup" &&
      claims.act.sub === claims.iss && /^[a-z0-9-]+$/.test(claims.sub) && /^[A-Za-z0-9_-]{16,64}$/.test(claims.jti) &&
      claims.exp > now && claims.exp - claims.iat <= 60 && verify(null, Buffer.from(`${head}.${body}`), key, Buffer.from(signature, "base64url"));
    return new Response(null, { status: ok ? 204 : 401 });
  } catch {
    return new Response(null, { status: 401 });
  }
}

const service = (name) => ({ worker: name, url: `https://${name}.example` });
const entry = (over = {}) => ({ id: "ship-fs1", caller: "ship", worker: "flisk-ship", calls: [service("fleet")], ...over });

/** Cloudflare Workers with their secrets in memory. The services check a test call with the real code. */
function world({ entries = [entry()] } = {}) {
  const w = { now: START, tokens: [], made: 0, workers: { "flisk-ship": {}, "flisk-bot": {}, fleet: {}, host: {} }, order: [], logs: [], calls: 0, fail: () => false, answer: null, gh: {} };
  const reply = (result, status = 200) => new Response(JSON.stringify({ success: status < 400, result, errors: status < 400 ? [] : [{ code: status, message: "no" }] }), { status });
  const fetch = async (url, { method, headers, body }) => {
    const path = new URL(url).pathname.replace("/client/v4", "");
    const bearer = headers.authorization.slice(7);
    if (path.endsWith("/tokens/verify")) return reply({ status: "active" });
    const [, worker, name] = path.match(/\/workers\/scripts\/([^/]+)\/secrets(?:\/([^/]+))?$/) ?? [];
    if (worker) {
      const secrets = w.workers[worker];
      if (bearer === "parent" || !secrets) return reply(null, 404);
      if (method === "GET") return reply(Object.keys(secrets).map((n) => ({ name: n, type: "secret_text" })));
      const target = name ?? JSON.parse(body).name;
      if (w.fail(method, worker, target)) return reply(null, 500);
      w.order.push(`${method} ${worker} ${target}`);
      if (method === "PUT") secrets[target] = JSON.parse(body).text;
      else delete secrets[target];
      return reply({});
    }
    if (path.endsWith("/permission_groups")) return reply([{ id: "g", name: "Workers Scripts Write", scopes: ["com.cloudflare.api.account"] }]);
    if (method === "POST") {
      const token = { id: `t${++w.made}`, value: `SECRET-CF-${w.made}` };
      w.tokens.push(token);
      return reply(token);
    }
    w.tokens = w.tokens.filter((t) => t.id !== path.split("/").at(-1));
    return reply({});
  };
  const serviceFetch = async (url, init) => {
    w.calls++;
    if (w.answer) return w.answer(w.calls);
    const { origin, hostname } = new URL(url);
    return answerCheck(new Request(url, init), { secrets: w.workers[hostname.split(".")[0]], aud: origin, now: w.now / 1000 });
  };
  const config = { rotateAfterDays: 60, expiresAfterDays: 90, graceHours: 24, targets: [], serviceKeys: entries };
  w.run = (options) =>
    createRotator({ config, cf: cloudflare({ token: "parent", fetch }), runGh: async (args, { input } = {}) => ghFake(w, args, input), accountId: ACCOUNT, serviceFetch, now: () => w.now, wait: async () => {}, log: (l) => w.logs.push(l) }).run(options);
  w.later = (days) => (w.now += days * DAY);
  w.names = (worker) => Object.keys(w.workers[worker]).sort();
  return w;
}

test("a caller without a key gets one, after the service has accepted it", async () => {
  const w = world();
  await w.run();
  assert.deepEqual(w.order, [`PUT fleet FS1_PUB_SHIP_${FIRST}`, `PUT flisk-ship FS1_KEY_${FIRST}`]);
  assert.equal(signingKey(w.workers["flisk-ship"]).kid, FIRST);
  assert.equal(w.calls, 3, "three good answers in a row");
  assert.equal(w.tokens.length, 0, "the temporary Cloudflare token is deleted");
  const said = w.logs.join("\n");
  for (const secrets of Object.values(w.workers)) for (const value of Object.values(secrets)) assert.ok(!said.includes(value), "no key reaches the log");
  assert.doesNotMatch(said, /SECRET-CF|fs1\./);
});

test("nothing changes until the key is due; --force without its id does not count", async () => {
  const w = world();
  await w.run();
  w.later(59);
  await w.run();
  await w.run({ force: true });
  assert.equal(w.order.length, 2);
  assert.match(w.logs.at(-1), /ship-fs1: ok, 59 days old, next in 1 days/);
});

test("a due key is replaced, both work for a day, then the old one goes, from the caller first", async () => {
  const w = world();
  await w.run();
  w.later(60);
  const second = "202702190923";
  await w.run();
  assert.deepEqual(w.names("fleet"), [`FS1_PUB_SHIP_${FIRST}`, `FS1_PUB_SHIP_${second}`]);
  assert.equal(signingKey(w.workers["flisk-ship"]).kid, second);
  w.later(0.9);
  await w.run();
  assert.equal(w.names("fleet").length, 2, "still within the grace time");
  w.later(0.2);
  w.order.length = 0;
  await w.run();
  assert.deepEqual(w.order, [`DELETE flisk-ship FS1_KEY_${FIRST}`, `DELETE fleet FS1_PUB_SHIP_${FIRST}`]);
  assert.deepEqual(w.names("fleet"), [`FS1_PUB_SHIP_${second}`]);
});

test("when the service refuses the new key, the caller keeps the old one and the run is red", async () => {
  const w = world();
  await w.run();
  w.later(60);
  w.answer = () => new Response(null, { status: 401 });
  await assert.rejects(w.run(), /1 of 1 targets failed: ship-fs1/);
  assert.match(w.logs.at(-1), /fleet answered 401 .*it refuses the key.*ship did not get it/);
  assert.deepEqual(w.names("flisk-ship"), [`FS1_KEY_${FIRST}`]);
  assert.deepEqual(w.names("fleet"), [`FS1_PUB_SHIP_${FIRST}`]);
});

test("a service that is slow to see the key, or answers unevenly, gets more tries", async () => {
  const w = world();
  w.answer = (n) => new Response(null, { status: [401, 401, 204, 401, 204, 204, 204][n - 1] });
  await w.run();
  assert.equal(w.calls, 7);
  assert.equal(w.names("flisk-ship").length, 1);
});

test("a service that is down does not stop the other callers", async () => {
  const w = world({ entries: [entry({ calls: [service("host")] }), entry({ id: "bot-fs1", caller: "bot", worker: "flisk-bot" })] });
  w.fail = (method, worker) => worker === "host";
  await assert.rejects(w.run(), /1 of 2 targets failed: ship-fs1/);
  assert.deepEqual(w.names("flisk-bot"), [`FS1_KEY_${FIRST}`]);
  assert.equal(w.tokens.length, 0);
});

test("when giving the caller its key fails, the public key stays and the next run cleans up", async () => {
  const w = world();
  w.fail = (method, worker) => worker === "flisk-ship";
  await assert.rejects(w.run());
  assert.deepEqual(w.names("fleet"), [`FS1_PUB_SHIP_${FIRST}`], "Cloudflare may have stored the private key all the same");
  w.fail = () => false;
  w.later(1);
  await w.run();
  assert.deepEqual(w.names("fleet"), ["FS1_PUB_SHIP_202612220923"]);
  assert.deepEqual(w.names("flisk-ship"), ["FS1_KEY_202612220923"]);
});

test("a service added later gets a key too, and the caller never signs with one it does not know", async () => {
  const entries = [entry()];
  const w = world({ entries });
  await w.run();
  entries[0].calls.push(service("host"));
  w.later(1);
  await w.run();
  assert.match(w.logs.join("\n"), /accepted by fleet, host \(host does not know its key\)/);
  assert.deepEqual(w.names("host"), ["FS1_PUB_SHIP_202612220923"]);
});

test("--leaked replaces the key and removes the old one at once, from the service first", async () => {
  const w = world();
  await w.run();
  w.later(1);
  w.order.length = 0;
  await w.run({ only: "ship-fs1", leaked: true });
  const next = "202612220923";
  assert.deepEqual(w.order, [`PUT fleet FS1_PUB_SHIP_${next}`, `PUT flisk-ship FS1_KEY_${next}`, `DELETE fleet FS1_PUB_SHIP_${FIRST}`, `DELETE flisk-ship FS1_KEY_${FIRST}`]);
  w.later(1);
  w.answer = () => new Response(null, { status: 500 });
  await assert.rejects(w.run({ only: "ship-fs1", leaked: true }));
  assert.match(w.logs.at(-1), /THE LEAKED KEY STILL WORKS/);
  await assert.rejects(w.run({ leaked: true }), /needs --only/);
});

test("one caller's keys are never taken for another's, and other secrets are left alone", async () => {
  const w = world({ entries: [entry(), entry({ id: "bot-fs1", caller: "bot", worker: "flisk-bot" })] });
  Object.assign(w.workers.fleet, { PROVIDER_KEYS_SECRET: "x", SERVICE_SECRET_SHIP: "x", FS1_PUB_SHIP_TEST_202501010000: "x" });
  await w.run();
  w.later(61);
  await w.run();
  w.later(2);
  await w.run();
  const time = "202702200923";
  assert.deepEqual(w.names("fleet"), [`FS1_PUB_BOT_${time}`, `FS1_PUB_SHIP_${time}`, "FS1_PUB_SHIP_TEST_202501010000", "PROVIDER_KEYS_SECRET", "SERVICE_SECRET_SHIP"]);
});

test("plan changes no key", async () => {
  const w = world();
  await w.run({ dryRun: true });
  assert.equal(w.order.length, 0);
  assert.match(w.logs.at(-1), /would make a new key for ship \(it has no key yet\)/);
});

test("targets.json lists every caller, a merge runs a changed one, and bad entries are refused", () => {
  validateConfig(real);
  assert.deepEqual(real.serviceKeys.map((k) => k.caller), ["connectors", "chat", "ship", "learn", "bot", "platform", "account", "business", "analytics", "search", "code", "chat-e2e"]);
  // Code starts one computer per signed-in person for code.flisk.si (flisk-sh/code ADR-186) and makes their free key (ADR-189).
  assert.deepEqual(real.serviceKeys.find((k) => k.caller === "code").calls.map((c) => c.worker), ["fleet", "flisk-inference"]);
  // Inference: the key of an app a person signed in (flisk-sh/connectors ADR 0156).
  assert.deepEqual(real.serviceKeys.find((k) => k.caller === "connectors").calls.map((c) => c.worker), ["fleet", "analytics", "flisk-ship", "flisk-inference"]);
  // Connectors: a person sees their own agents in Platform, read only (flisk-sh/connectors ADR 0170).
  assert.deepEqual(real.serviceKeys.find((k) => k.caller === "platform").calls.map((c) => c.worker), ["flisk-ship", "flisk-inference", "analytics", "fleet", "flisk-connectors", "flisk-search", "flisk-usage"]);
  assert.deepEqual(real.serviceKeys.find((k) => k.caller === "account").calls.map((c) => c.worker), ["flisk-platform", "flisk-ship", "flisk-connectors", "flisk-chat", "fleet", "flisk-login", "host", "flisk-inference", "flisk-search", "flisk-usage"]);
  assert.deepEqual(real.serviceKeys.find((k) => k.caller === "business").calls.map((c) => c.worker), ["analytics"]);
  // Ship and Analytics list and add a person's projects at the platform (flisk-sh/connectors ADR 0151).
  assert.deepEqual(real.serviceKeys.find((k) => k.caller === "ship").calls.map((c) => c.worker), ["fleet", "flisk-platform", "flisk-search"]);
  // Ship tells Search which apps are up, and Search asks Ship for the list once a day (flisk-sh/connectors ADR 0171). Inference writes answers for it (ADR 0172).
  assert.deepEqual(real.serviceKeys.find((k) => k.caller === "search").calls.map((c) => c.worker), ["flisk-ship", "flisk-inference"]);
  // Analytics asks Login which teams a person is in (flisk-sh/connectors ADR 0176).
  assert.deepEqual(real.serviceKeys.find((k) => k.caller === "analytics").calls.map((c) => c.worker), ["flisk-platform", "flisk-login"]);
  // Learn starts a practice session at the platform, with no person (flisk-sh/connectors ADR 0151, lane B).
  assert.deepEqual(real.serviceKeys.find((k) => k.caller === "learn").calls.map((c) => c.worker), ["fleet", "flisk-platform"]);
  assert.equal(real.serviceKeys.find((k) => k.caller === "analytics").worker, "analytics");
  assert.deepEqual(changedIds({ serviceKeys: [entry()] }, { serviceKeys: [entry({ calls: [service("host")] })] }), ["ship-fs1"]);
  const bad = (serviceKeys) => () => validateConfig({ ...real, serviceKeys });
  assert.throws(bad([entry(), entry({ id: "again" })]), /caller "ship" is used twice/);
  assert.throws(bad([entry({ id: real.targets[0].id })]), /used twice/);
  assert.throws(bad([entry({ calls: [] })]), /at least one service/);
  assert.throws(bad([entry({ calls: [{ worker: "fleet", url: "http://fleet.example" }] })]), /https:\/\/host/);
  assert.throws(bad([entry({ secret: "x" })]), /unknown field "secret"/);
});

const e2e = () => entry({ id: "chat-e2e-fs1", caller: "chat-e2e", worker: undefined, githubRepo: "flisk-sh/chat", githubSecrets: { kid: "E2E_FS1_KID", key: "E2E_FS1_KEY" } });

test("a test in GitHub Actions gets its key as repository secrets, after the service has accepted it", async () => {
  const w = world({ entries: [e2e()] });
  await w.run();
  assert.deepEqual(w.order, [`PUT fleet FS1_PUB_CHAT_E2E_${FIRST}`]);
  assert.equal(w.gh.E2E_FS1_KID, FIRST);
  assert.ok(w.gh.E2E_FS1_KEY);
  assert.ok(!w.logs.join("\n").includes(w.gh.E2E_FS1_KEY), "no key reaches the log");
  w.later(30);
  await w.run();
  assert.equal(w.order.length, 1, "not due yet");
  w.later(31);
  await w.run();
  assert.equal(w.gh.E2E_FS1_KID, "202702200923");
  assert.equal(w.names("fleet").length, 2);
  w.later(1.1);
  await w.run();
  assert.deepEqual(w.names("fleet"), ["FS1_PUB_CHAT_E2E_202702200923"], "the old public key goes after the grace time");
});

test("a missing repository secret gets a new key, and a failed write leaves fleet without the new public key", async () => {
  const w = world({ entries: [e2e()] });
  await w.run();
  delete w.gh.E2E_FS1_KEY;
  w.later(1);
  await w.run();
  assert.ok(w.gh.E2E_FS1_KEY, "made again");
  assert.deepEqual(w.names("fleet").length, 1, "the unusable public key was removed");
  w.later(61);
  w.failGh = true;
  await assert.rejects(w.run());
  assert.equal(w.names("fleet").length, 1, "the new public key is removed again");
});
