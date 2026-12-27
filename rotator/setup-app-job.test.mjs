// Runs setup-app.mjs against stand-ins for GitHub and connectors: no network, no real App.
import assert from "node:assert/strict";
import { generateKeyPairSync, publicEncrypt, constants } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { APPS, chosen, jobTokens, manifestOf, setupApps, startRotate } from "./setup-app.mjs";

const { workerApps } = JSON.parse(readFileSync(new URL("targets.json", import.meta.url), "utf8"));
const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
const START = Date.parse("2026-12-27T12:00:00Z");
const SHIP = ["SHIP_APP_SLUG", "SHIP_APP_ID", "SHIP_APP_PRIVATE_KEY"];
const CHAT = ["PROJECTS_APP_SLUG", "PROJECTS_APP_CLIENT_ID", "PROJECTS_APP_CLIENT_SECRET"];

/** `press`: which App's button the owner presses at which round. `on` answers a request instead of the stand-in. */
function world({ only = "all", saved = [], press = { "ship-app": 1, "projects-app": 2 }, answer = {}, on = () => null, failSet = () => false, rotate = async () => {} } = {}) {
  const w = { time: START, logs: [], kept: {}, gh: [], apps: [], results: {}, rotates: 0, requests: [], tokens: [], rounds: 0 };
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const fetch = async (url, { method, headers, body } = {}) => {
    const { host, pathname } = new URL(url);
    const given = body ? JSON.parse(body) : null;
    w.requests.push(`${method} ${host}${pathname}`);
    const special = on({ method, pathname, given, w });
    if (special) return special;
    if (host === "connectors.flisk.si") {
      assert.equal(headers.authorization, "Bearer job-token");
      if (pathname === "/setup/app") {
        w.publicKey = given.public_key;
        w.apps = given.apps;
        return reply({ expires: START / 1000 + 5.25 * 3600 });
      }
      if (method === "POST") return (w.results[given.app] = given.status), reply({ ok: true });
      w.rounds += 1;
      return reply({ apps: w.apps.map(({ app }) => {
        if (w.results[app]) return { app, status: w.results[app], code: null };
        if (!(press[app] <= w.rounds)) return { app, status: "open", code: null };
        return { app, status: "received", code: sealed(w.publicKey, { app: answer.sealedFor ?? app, code: `CODE-${app}` }) };
      }) });
    }
    if (pathname === "/orgs/flisk-sh/installation") return reply({ id: 7 });
    if (pathname === "/app/installations/7/access_tokens") return w.tokens.push(given), reply({ token: "SECRET-rotator" });
    const app = /^\/app-manifests\/CODE-([\w-]+)\/conversions$/.exec(pathname)[1];
    assert.equal(headers.authorization, undefined);
    const { sealedFor: _, ...change } = answer;
    return reply({ id: 42, slug: `slug-${app}`, client_id: `Iv1.${app}`, client_secret: `SECRET-client-${app}`, webhook_secret: "SECRET-hook", pem: `SECRET-pem-${app}\nline two\n`, owner: { login: "flisk-sh" }, events: [], permissions: workerApps.find((a) => a.id === app).permissions, ...change }, 201);
  };
  const gh = async (args, { token, input }) => {
    assert.equal(token, "SECRET-rotator");
    w.gh.push(args.join(" "));
    if (args[1] === "list") return `${saved.join("\n")}\n`;
    if (args[1] === "set") {
      if (failSet(args[2], w)) throw new Error("gh secret set: HTTP 403");
      w.kept[args[2]] = input;
    }
    if (args[1] === "delete") delete w.kept[args[2]];
    return "";
  };
  w.run = () => setupApps({ entries: chosen(only, workerApps), rotator: { id: "1", key: PEM }, jobToken: async () => "job-token", startRotate: async () => ((w.rotates += 1), rotate()), fetch, gh, wait: async (ms) => void (w.time += ms), now: () => w.time, log: (line) => w.logs.push(line) });
  w.text = () => w.logs.join("\n");
  return w;
}
const sealed = (key, value) =>
  publicEncrypt({ key: Buffer.from(key, "base64url"), format: "der", type: "spki", padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(JSON.stringify(value))).toString("base64url");
const noSecrets = (w) => assert.doesNotMatch(w.text() + w.gh.join("\n"), /SECRET-|CODE-|line two/, "no secret in the public log or in a command");

test("both Apps: each keeps only what its Worker needs, and rotate.yml starts", async () => {
  const w = world();
  assert.deepEqual((await w.run()).sort(), ["projects-app", "ship-app"]);
  assert.deepEqual(w.kept, {
    SHIP_APP_SLUG: "slug-ship-app", SHIP_APP_ID: "42", SHIP_APP_PRIVATE_KEY: "SECRET-pem-ship-app\nline two\n",
    PROJECTS_APP_SLUG: "slug-projects-app", PROJECTS_APP_CLIENT_ID: "Iv1.projects-app", PROJECTS_APP_CLIENT_SECRET: "SECRET-client-projects-app",
  });
  assert.deepEqual(w.results, { "ship-app": "saved", "projects-app": "saved" });
  assert.equal(w.rotates, 2);
  assert.ok(w.gh.every((c) => c.includes("--repo flisk-sh/secrets --env rotation")));
  assert.deepEqual(w.tokens[0], { repositories: ["secrets"], permissions: { secrets: "write", environments: "write" } });
  noSecrets(w);
});

test("what proves the App is saved last", async () => {
  const w = world();
  await w.run();
  const order = w.gh.filter((c) => c.startsWith("secret set ")).map((c) => c.split(" ")[2]);
  assert.deepEqual(order, ["SETUP_APP_TEST", ...SHIP, ...CHAT]);
});

test("nothing is offered before this run has proved that it can save", async () => {
  const w = world({ failSet: (name) => name === "SETUP_APP_TEST" });
  await assert.rejects(w.run(), /403/);
  assert.ok(!w.requests.some((r) => r.includes("connectors.flisk.si")));
});

test("an App that is saved is skipped; with nothing left, nobody is asked", async () => {
  const one = world({ saved: SHIP });
  assert.deepEqual(await one.run(), ["projects-app"]);
  assert.deepEqual(one.apps.map((a) => a.app), ["projects-app"]);
  const none = world({ saved: [...SHIP, ...CHAT] });
  assert.deepEqual(await none.run(), []);
  assert.ok(!none.requests.some((r) => r.includes("connectors.flisk.si")));
  const half = world({ only: "ship-app", saved: SHIP.slice(0, 2) });
  assert.deepEqual(await half.run(), ["ship-app"], "a half saved App is made again");
});

test("an App of somebody else, with other rights, or without a key is not saved, and the page says so", async () => {
  for (const answer of [{ owner: { login: "somebody" } }, { permissions: { contents: "write", metadata: "read" } }, { permissions: { contents: "read" } }, { events: ["push"] }, { pem: null }, { sealedFor: "projects-app" }]) {
    const w = world({ only: "ship-app", answer });
    await assert.rejects(w.run(), /not saved/);
    assert.deepEqual(w.kept, {}, JSON.stringify(answer));
    assert.equal(w.results["ship-app"], "failed");
    assert.equal(w.rotates, 0);
    assert.match(w.text(), /::error::ship-app: .*Delete the App/);
    noSecrets(w);
  }
});

test("a code that somebody used first is noticed, and it is not tried twice", async () => {
  const w = world({ only: "ship-app", on: ({ pathname }) => (pathname.startsWith("/app-manifests/") ? new Response("{}", { status: 404 }) : null) });
  await assert.rejects(w.run(), /not saved/);
  assert.equal(w.requests.filter((r) => r.includes("/app-manifests/")).length, 1);
  assert.match(w.text(), /they have the key/);
  noSecrets(w);
});

test("a fault at GitHub is worth another try with the same code", async () => {
  let tries = 0;
  const w = world({ only: "ship-app", on: ({ pathname }) => (pathname.startsWith("/app-manifests/") && ++tries < 3 ? new Response("{}", { status: 502 }) : null) });
  assert.deepEqual(await w.run(), ["ship-app"]);
});

test("what cannot be read is not quoted in the log", async () => {
  const w = world({ only: "ship-app", on: ({ pathname }) => (pathname.startsWith("/app-manifests/") ? new Response("SECRET-pem oops") : null) });
  await assert.rejects(w.run(), /not saved/);
  assert.match(w.text(), /GitHub's answer is not JSON/);
  noSecrets(w);
});

test("an error of several lines stays on one line", async () => {
  const w = world({ only: "ship-app", failSet: (name) => { if (name === "SHIP_APP_ID") throw new Error("one\n::warning::two\r\nthree"); } });
  await assert.rejects(w.run(), /not saved/);
  assert.match(w.text(), /^::error::ship-app: one ::warning::two three\. Delete the App/m);
});

test("a rotate run that waits already is not cancelled by ours", async () => {
  for (const [waiting, starts] of [["1\n", 0], ["0\n", 1]]) {
    const calls = [];
    await startRotate(async (args) => (calls.push(args.slice(0, 2).join(" ")), waiting));
    assert.equal(calls.filter((c) => c === "workflow run").length, starts);
  }
});

test("a slow save is not taken for silence of connectors", async () => {
  let sets = 0;
  let asks = 0;
  const w = world({ failSet: (name, world) => { if (name === "SHIP_APP_ID" && ++sets === 1) world.time += 11 * 60_000; return false; }, on: ({ pathname, method, w: own }) => (method === "GET" && pathname === "/setup/app/job" && own.kept.SHIP_APP_PRIVATE_KEY && ++asks === 1 ? new Response("{}", { status: 404 }) : null) });
  assert.deepEqual((await w.run()).sort(), ["projects-app", "ship-app"]);
});

test("one failed App does not stop the other", async () => {
  const w = world({ failSet: (name) => name === "SHIP_APP_ID" });
  await assert.rejects(w.run(), /not saved/);
  assert.deepEqual(w.results, { "ship-app": "failed", "projects-app": "saved" });
  assert.equal(w.kept.PROJECTS_APP_CLIENT_SECRET, "SECRET-client-projects-app");
  assert.ok(!SHIP.some((name) => name in w.kept), "nothing of a half saved App is left");
  assert.match(w.text(), /cancel this run/);
});

test("saving and connectors may fail for a moment", async () => {
  let sets = 0;
  let asks = 0;
  const w = world({ only: "ship-app", failSet: (name) => name === "SHIP_APP_ID" && ++sets < 3, on: ({ pathname, method }) => (method === "GET" && pathname === "/setup/app/job" && ++asks < 5 ? new Response("{}", { status: 503 }) : null) });
  assert.deepEqual(await w.run(), ["ship-app"]);
  assert.deepEqual(w.kept.SHIP_APP_ID, "42");
});

test("connectors hears later that a key is saved, and a run that saved everything never fails for that", async () => {
  let posts = 0;
  const late = world({ only: "ship-app", on: ({ pathname, method }) => (method === "POST" && pathname === "/setup/app/job" && ++posts < 4 ? new Response("{}", { status: 503 }) : null) });
  assert.deepEqual(await late.run(), ["ship-app"]);
  assert.equal(late.results["ship-app"], "saved");
  const never = world({ only: "ship-app", on: ({ pathname, w }) => (pathname === "/setup/app/job" && w.kept.SHIP_APP_PRIVATE_KEY ? new Response("{}", { status: 503 }) : null) });
  assert.deepEqual(await never.run(), ["ship-app"]);
  assert.match(never.text(), /This log is right/);
  assert.ok(never.time - START < 12 * 60_000);
});

test("the run ends when connectors is silent, when a newer run took over, and when nobody presses", async () => {
  const silent = world({ on: ({ pathname }) => (pathname === "/setup/app/job" ? new Response("{}", { status: 503 }) : null) });
  await assert.rejects(silent.run(), /does not answer/);
  assert.ok(silent.time - START < 12 * 60_000);
  const old = world({ on: ({ pathname }) => (pathname === "/setup/app/job" ? new Response("{}", { status: 404 }) : null) });
  await assert.rejects(old.run(), /no longer knows/);
  const alone = world({ press: {} });
  assert.deepEqual(await alone.run(), []);
  assert.match(alone.text(), /no code came/);
  assert.ok(alone.time >= START + 5.25 * 3_600_000);
});

test("a rotate run that does not start is no failure: it runs by itself", async () => {
  const w = world({ only: "ship-app", rotate: async () => { throw new Error("no"); } });
  assert.deepEqual(await w.run(), ["ship-app"]);
  assert.match(w.text(), /within three hours/);
});

test("the job's token is asked for with our audience, and again after three minutes", async () => {
  let time = 0;
  const asked = [];
  const token = jobTokens({ url: "https://run.example/token?v=1", bearer: "b", audience: "https://connectors.flisk.si/setup/app", now: () => time, fetch: async (url, { headers }) => (asked.push([url, headers.authorization]), Response.json({ value: `t${asked.length}` })) });
  assert.deepEqual([await token(), await token()], ["t1", "t1"]);
  time = 180_000;
  assert.equal(await token(), "t2");
  assert.deepEqual(asked[0], ["https://run.example/token?v=1&audience=https%3A%2F%2Fconnectors.flisk.si%2Fsetup%2Fapp", "Bearer b"]);
});

test("every App that people install can be made here, with a name GitHub takes", () => {
  assert.deepEqual(Object.keys(APPS).sort(), workerApps.map((a) => a.id).sort());
  for (const entry of workerApps) {
    const manifest = manifestOf(entry);
    assert.ok(manifest.name.length <= 34);
    assert.equal(manifest.public, true);
    assert.equal(manifest.hook_attributes.active, false);
    assert.equal(manifest.redirect_url, undefined, "connectors sets where GitHub sends the code");
  }
  assert.throws(() => chosen("shop", workerApps), /no App "shop"/);
});

test("the workflow and connectors agree on who may ask", () => {
  const workflow = readFileSync(new URL("../.github/workflows/setup-app.yml", import.meta.url), "utf8");
  assert.match(workflow, /^on:\n {2}workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /pull_request:|push:|schedule:/);
  assert.match(workflow, /environment: rotation/);
  const options = /options: \[([^\]]+)\]/.exec(workflow)[1].split(", ");
  assert.deepEqual(options.sort(), ["all", ...Object.keys(APPS)].sort());
});
