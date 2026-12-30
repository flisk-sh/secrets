// Tests for workerApps (ADR-0040). Run with: node --test rotator/*.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { changedIds } from "./changed-ids.mjs";
import { createRotator, validateConfig } from "./rotate.mjs";
import { giveWorkerApp } from "./worker-apps.mjs";

const real = JSON.parse(readFileSync(new URL("targets.json", import.meta.url), "utf8"));
const [projects, ship] = real.workerApps;
const VALUES = {
  GH_TOKEN: "ghs_SECRET",
  PROJECTS_APP_SLUG: "flisk-projects",
  PROJECTS_APP_CLIENT_ID: "Iv1.x",
  PROJECTS_APP_CLIENT_SECRET: "SECRET-client",
  SHIP_APP_SLUG: "flisk-ship",
  SHIP_APP_ID: "42",
  SHIP_APP_PRIVATE_KEY: "SECRET-pem",
};

/** GitHub and the Workers' secrets, in memory. */
function world({ values = VALUES, workers = {}, granted, slug, clientId, refuse = 404 } = {}) {
  const w = { logs: [], calls: [], set: [], workers };
  const fetch = async (url, { method, headers, body }) => {
    const { pathname } = new URL(url);
    w.calls.push(`${method} ${pathname}`);
    const reply = (json, status = 200) => new Response(JSON.stringify(json), { status });
    if (pathname === "/app") return headers.authorization === "Bearer jwt:42:SECRET-pem" ? reply({ slug: slug ?? "flisk-ship", permissions: granted ?? ship.permissions }) : reply({}, 401);
    if (pathname === "/applications/Iv1.x/token") {
      const right = headers.authorization === `Basic ${Buffer.from("Iv1.x:SECRET-client").toString("base64")}`;
      assert.match(JSON.parse(body).access_token, /^ghu_0+$/, "no real token is sent");
      return reply({}, right ? refuse : 401);
    }
    if (pathname === "/apps/flisk-projects") return reply({ slug: slug ?? "flisk-projects", client_id: clientId ?? "Iv1.x", permissions: granted ?? projects.permissions });
    return reply({}, 404);
  };
  const secrets = {
    list: async (worker) => Object.keys(w.workers[worker] ?? {}),
    set: async (worker, name, text) => {
      w.set.push(name);
      (w.workers[worker] ??= {})[name] = text;
    },
  };
  w.run = (entry, options = {}) =>
    giveWorkerApp(entry, { values, appJwt: async (id, pem) => `jwt:${id}:${pem}`, withSecrets: (work) => work(secrets), fetch, now: Date.now, log: (line) => w.logs.push(line), ...options });
  return w;
}

test("each Worker gets its own App's values once, the proof last, and no value reaches the log", async () => {
  const w = world();
  await w.run(projects);
  await w.run(ship);
  assert.deepEqual(w.workers, {
    "flisk-connectors": { GITHUB_CODE_APP_SLUG: "flisk-projects", GITHUB_CODE_CLIENT_ID: "Iv1.x", GITHUB_CODE_CLIENT_SECRET: "SECRET-client" },
    "flisk-ship": { GITHUB_READ_APP_SLUG: "flisk-ship", GITHUB_READ_APP_ID: "42", GITHUB_READ_APP_KEY: "SECRET-pem" },
  });
  assert.equal(w.set.at(2), "GITHUB_CODE_CLIENT_SECRET");
  assert.equal(w.set.at(5), "GITHUB_READ_APP_KEY");
  await w.run(projects);
  await w.run(ship);
  assert.equal(w.set.length, 6, "nothing is missing, so nothing is written");
  await w.run(ship, { copyAll: true });
  assert.equal(w.set.length, 9);
  assert.doesNotMatch(w.logs.join("\n"), /SECRET-/);
});

test("before the App is made there is nothing to do; half of its values is an error", async () => {
  const w = world({ values: {} });
  await w.run(ship, { copyAll: true });
  assert.match(w.logs[0], /not made yet/);
  assert.deepEqual(w.calls, []);
  await assert.rejects(world({ values: { SHIP_APP_ID: "42" } }).run(ship), /SHIP_APP_SLUG, SHIP_APP_PRIVATE_KEY not set/);
});

test("an App with other permissions than declared reaches no Worker", async () => {
  const wider = world({ granted: { ...ship.permissions, contents: "write" } });
  await assert.rejects(wider.run(ship), /contents: write \(declared read\)/);
  const more = world({ granted: { ...projects.permissions, administration: "write" } });
  await assert.rejects(more.run(projects), /administration: write \(declared none\)/);
  const less = world({ granted: { metadata: "read" } });
  await assert.rejects(less.run(ship), /contents: none \(declared read\)/);
  for (const w of [wider, more, less]) assert.deepEqual(w.set, []);
});

test("values GitHub refuses, or that belong to another App, reach no Worker", async () => {
  const wrong = (over) => world({ values: { ...VALUES, ...over } });
  for (const [w, entry, message] of [
    [wrong({ SHIP_APP_PRIVATE_KEY: "SECRET-old" }), ship, /refuses the App ID or the private key/],
    [wrong({ PROJECTS_APP_CLIENT_SECRET: "SECRET-old" }), projects, /refuses the client ID or the client secret \(401\)/],
    [world({ slug: "other" }), ship, /not the name GitHub has/],
    [world({ clientId: "Iv1.other" }), projects, /belongs to another App/],
    [world({ refuse: 500 }), projects, /\(500\)/],
  ]) {
    await assert.rejects(w.run(entry), (error) => message.test(error.message) && !/SECRET/.test(error.message));
    assert.deepEqual(w.set, []);
  }
});

test("a plan writes nothing", async () => {
  const w = world();
  await w.run(ship, { dryRun: true });
  assert.deepEqual(w.set, []);
  assert.match(w.logs.join("\n"), /would copy GITHUB_READ_APP_KEY/);
});

test("Ship's App can only read, only Chat Projects may touch workflows, and neither App administration or secrets", () => {
  assert.deepEqual(ship.permissions, { contents: "read", metadata: "read" });
  assert.equal(ship.worker, "flisk-ship");
  assert.ok(real.workerApps.filter((a) => a.worker !== "flisk-ship").every((a) => a.from !== ship.from), "Ship's key goes to Ship only");
  for (const a of real.workerApps) for (const right of ["administration", "secrets"]) assert.ok(!(right in a.permissions), `${a.id} ${right}`);
  // The owner gave this one right on 2026-12-30, for the one GEL file (connectors ADR 0177).
  assert.deepEqual(real.workerApps.filter((a) => "workflows" in a.permissions).map((a) => a.id), ["projects-app"]);
});

test("rotate.yml passes every value, and a merge runs a changed entry", () => {
  const workflow = readFileSync(new URL("../.github/workflows/rotate.yml", import.meta.url), "utf8");
  for (const a of real.workerApps) {
    for (const field of Object.keys(a.secrets)) {
      const name = `${a.from}_${field.toUpperCase()}`;
      assert.ok(workflow.includes(`${name}: \${{ secrets.${name} }}`), name);
    }
  }
  assert.deepEqual(changedIds({ ...real, workerApps: [projects] }, real), ["ship-app"]);
});

test("a wrong entry is refused, and a run with an App that is not made stays green", async () => {
  const base = { rotateAfterDays: 60, expiresAfterDays: 90, graceHours: 24, targets: [] };
  const bad = (over) => () => validateConfig({ ...base, workerApps: [{ ...ship, ...over }] });
  assert.throws(bad({ from: "GITHUB_APP" }), /not starting with GITHUB_/);
  assert.throws(bad({ proof: "password" }), /needs proof as one of/);
  assert.throws(bad({ secrets: { ...ship.secrets, client_secret: "X" } }), /unknown field "client_secret"/);
  assert.throws(bad({ secrets: { id: "A", slug: "B" } }), /needs secrets\.private_key/);
  assert.throws(bad({ permissions: {} }), /needs permissions/);
  assert.throws(() => validateConfig({ ...base, workerApps: [ship, { ...ship, id: "again" }] }), /writes GITHUB_READ_APP_KEY of flisk-ship twice/);
  const logs = [];
  const cf = async () => assert.fail("nothing to ask Cloudflare");
  const rotator = createRotator({ config: { ...base, workerApps: [ship] }, cf, accountId: "a", githubTokens: {}, log: (line) => logs.push(line) });
  await rotator.run({ only: "ship-app", force: true });
  assert.match(logs.join("\n"), /ship-app: the App is not made yet/);
});
