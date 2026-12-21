// Tests for targets of kind github-app (ADR-0024). Run with: node --test rotator/*.test.mjs
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { appJwt, createRotator, pemToPkcs8, validateConfig, weakerPermissions } from "./rotate.mjs";

const real = JSON.parse(readFileSync(new URL("targets.json", import.meta.url), "utf8"));
const START = Date.parse("2026-12-18T00:00:00Z");
// GitHub hands out PKCS#1 keys; the rotator must read them with WebCrypto, which only reads PKCS#8.
const { privateKey: KEY, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const DECLARED = { contents: "write", pull_requests: "write", workflows: "write", checks: "write", actions: "read", metadata: "read", administration: "write" };
const app = (over = {}) => ({
  id: "gel-app",
  kind: "github-app",
  enabled: true,
  app_id_secret: "APP_ID",
  key_secret: "APP_KEY",
  copy_to: ["o/gel"],
  must_reach: "org:o",
  permissions: DECLARED,
  ...over,
});
const repo = (name, extra = {}) => ({ full_name: `o/${name}`, archived: false, private: false, ...extra });

/** api.github.com and the GitHub secrets of the copy_to repositories, in memory. */
function world({ entry = app(), granted = DECLARED, selection = "all", org = [repo("gel"), repo("site")], covered, secrets = {} } = {}) {
  const state = { logs: [], ghArgs: [], secrets: new Map(Object.entries(secrets)), minted: [], revoked: [], jwts: [] };
  const reply = (body, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status });
  const github = async (url, { method, headers }) => {
    const { pathname, searchParams } = new URL(url);
    const bearer = headers.authorization.slice(7);
    const page = Number(searchParams.get("page") ?? 1);
    if (pathname.startsWith("/app/")) {
      const [header, claims, signature] = bearer.split(".");
      const signed = verify("sha256", Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, "base64url"));
      if (!signed) return reply({}, 401);
      state.jwts.push(JSON.parse(Buffer.from(claims, "base64url")));
      if (pathname === "/app/installations") {
        return reply(page > 1 ? [] : [{ id: 7, account: { login: "o" }, permissions: granted, repository_selection: selection }]);
      }
      if (pathname === "/app/installations/7/access_tokens" && method === "POST") {
        const token = `ghs_SECRET-VALUE-${state.minted.length + 1}`;
        state.minted.push(token);
        return reply({ token }, 201);
      }
    }
    if (!state.minted.includes(bearer) || state.revoked.includes(bearer)) return reply({}, 401);
    if (pathname === "/installation/token" && method === "DELETE") {
      state.revoked.push(bearer);
      return reply(null, 204);
    }
    const slice = (list) => list.slice((page - 1) * 100, page * 100);
    if (pathname === "/installation/repositories") return reply({ repositories: slice(covered ?? org) });
    if (pathname === "/orgs/o/repos") return reply(slice(org));
    return reply({}, 404);
  };
  const runGh = async (args, { input } = {}) => {
    state.ghArgs.push(args.join(" "));
    if (args[0] === "api") {
      if (!state.secrets.has(args[1])) throw Object.assign(new Error("gh"), { stderr: "gh: Not Found (HTTP 404)" });
      return "{}";
    }
    const [, , name, , target] = args;
    const environment = args.includes("--env") ? args[args.indexOf("--env") + 1] : null;
    state.secrets.set(`repos/${target}/${environment ? `environments/${environment}` : "actions"}/secrets/${name}`, input);
    return "";
  };
  const config = { rotateAfterDays: 60, expiresAfterDays: 90, graceHours: 24, targets: [], githubApps: [entry] };
  const cf = async () => {
    throw new Error("a github-app target must not call Cloudflare");
  };
  const rotator = () =>
    createRotator({ config, cf, runGh, accountId: "a", githubTokens: { APP_ID: "123", APP_KEY: KEY }, githubFetch: github, now: () => START, log: (line) => state.logs.push(line) });
  return { state, githubFetch: github, run: (options) => rotator().run(options) };
}

test("a valid App: installed everywhere, enough permissions, test token made and revoked, secrets copied once", async () => {
  const w = world();
  await w.run();
  assert.match(w.state.logs.join("\n"), /gel-app: ok, installed on 2 repositories/);
  assert.equal(w.state.minted.length, 1);
  assert.deepEqual(w.state.revoked, w.state.minted, "the test token is revoked");
  assert.deepEqual(w.state.jwts[0], { iat: START / 1000 - 60, exp: START / 1000 + 540, iss: "123" });
  assert.equal(w.state.secrets.get("repos/o/gel/actions/secrets/APP_ID"), "123");
  assert.equal(w.state.secrets.get("repos/o/gel/actions/secrets/APP_KEY"), KEY);
  // The next daily run finds both secrets and writes nothing.
  const writes = () => w.state.ghArgs.filter((a) => a.startsWith("secret set")).length;
  assert.equal(writes(), 2);
  await w.run();
  assert.equal(writes(), 2);
  assert.doesNotMatch([...w.state.logs, ...w.state.ghArgs].join("\n"), /SECRET-VALUE|PRIVATE KEY/);
});

test("a repository the App does not reach makes the run red and is named, unless it is private or archived", async () => {
  const org = [repo("gel"), repo("site"), repo("forgotten"), repo("hidden", { private: true }), repo("old", { archived: true })];
  const w = world({ org, covered: [repo("gel"), repo("site")], selection: "selected" });
  await assert.rejects(w.run(), /1 of 1 targets failed: gel-app/);
  const line = w.state.logs.at(-1);
  assert.match(line, /does not reach every repository of o: o\/forgotten, 1 private\. Set its installation to "All repositories"/);
  assert.doesNotMatch(line, /hidden|old/);
  assert.deepEqual(w.state.revoked, w.state.minted, "the test token is revoked also when the check fails");
  assert.equal(w.state.secrets.size, 0, "nothing is copied from a failed check");

  const selected = world({ selection: "selected" });
  await assert.rejects(selected.run(), /failed: gel-app/);
  assert.match(selected.state.logs.at(-1), /"All repositories"/, "selected repositories are red even when they are all picked today");
});

test("an installation with fewer permissions than declared makes the run red", async () => {
  const w = world({ granted: { ...DECLARED, workflows: "read", checks: undefined } });
  // An App made before actions: read was declared lacks it until an owner accepts the change.
  const old = world({ granted: { ...DECLARED, actions: undefined } });
  await assert.rejects(old.run(), /failed: gel-app/);
  assert.match(old.state.logs.at(-1), /actions: none \(needs read\)/);
  await assert.rejects(w.run(), /failed: gel-app/);
  assert.match(w.state.logs.at(-1), /fewer permissions than targets.json declares: workflows: read \(needs write\), checks: none \(needs write\)/);
  assert.equal(w.state.minted.length, 0, "no token is made with a broken installation");

  // Administration nobody declared in targets.json is still caught.
  const { administration, ...plain } = DECLARED;
  const admin = world({ entry: { ...app(), permissions: plain }, granted: DECLARED });
  await assert.rejects(admin.run(), /failed: gel-app/);
  assert.match(admin.state.logs.at(-1), /administration permission, which targets.json does not declare/);

  assert.deepEqual(weakerPermissions({ contents: "read" }, { contents: "write" }), [], "more than declared is enough");
});

test("existing secrets are copied again only when the run names the App", async () => {
  const secrets = { "repos/o/gel/actions/secrets/APP_ID": "old", "repos/o/gel/actions/secrets/APP_KEY": "old" };
  const w = world({ secrets });
  await w.run();
  await w.run({ force: true });
  assert.equal(w.state.secrets.get("repos/o/gel/actions/secrets/APP_ID"), "old", "neither the daily run nor --force overwrites");
  await w.run({ only: "gel-app", dryRun: true });
  assert.equal(w.state.secrets.get("repos/o/gel/actions/secrets/APP_ID"), "old", "plan changes nothing");
  await w.run({ only: "gel-app" });
  assert.equal(w.state.secrets.get("repos/o/gel/actions/secrets/APP_ID"), "123");
  assert.equal(w.state.secrets.get("repos/o/gel/actions/secrets/APP_KEY"), KEY);
});

test("an App that is off, or not made yet, is never checked or copied, and only a run asking for it goes red", async () => {
  const off = world({ entry: app({ enabled: false }) });
  await off.run();
  assert.match(off.state.logs.at(-1), /gel-app: off/);
  await assert.rejects(off.run({ only: "gel-app" }), /is off/);
  assert.equal(off.state.minted.length + off.state.secrets.size, 0);

  const w = world({ entry: app({ app_id_secret: "UNSET" }) });
  await w.run();
  assert.match(w.state.logs.at(-1), /UNSET and APP_KEY are not set yet\. Run rotator\/setup-app\.sh once/);
  assert.equal(w.state.jwts.length + w.state.secrets.size, 0);
  await assert.rejects(w.run({ only: "gel-app" }), /failed: gel-app/);
  assert.match(w.state.logs.at(-1), /UNSET or APP_KEY is not set\. Run rotator\/setup-app\.sh/);
});

test("the JWT is signed with WebCrypto from a PKCS#1 or a PKCS#8 key", async () => {
  const pkcs8 = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" } }).privateKey;
  assert.equal((await appJwt(1, pkcs8, () => START)).split(".").length, 3);
  assert.equal(pemToPkcs8(KEY)[0], 0x30);
  assert.throws(() => pemToPkcs8("not a key"), /not a PEM key/);
});

test("targets.json declares gel-app as ADR-0024 says, and bad entries are refused", () => {
  validateConfig(real);
  const gel = real.githubApps.find((a) => a.id === "gel-app");
  assert.deepEqual(gel.permissions, DECLARED);
  // gel itself, and the MCP autofix pilots, whose gel-fix.yml calls gel's reusable fixer with their own secrets.
  assert.deepEqual(gel.copy_to, ["flisk-sh/gel", "flisk-sh/real-package", "flisk-sh/pin-check", "flisk-sh/link-preview", "flisk-sh/mail-score", "flisk-sh/eol-check", { repo: "flisk-sh/flisk-cli", environment: "release", branches: ["release/*"] }]);
  // setup-app.sh asks GitHub for exactly what targets.json declares, so a new App passes its first check.
  const script = readFileSync(new URL("setup-app.sh", import.meta.url), "utf8");
  assert.deepEqual(JSON.parse(script.match(/make_app flisk-gel [\s\S]*?'(\{.*?\})'/)[1]), gel.permissions);
  const rotatorEntry = real.githubApps.find((a) => a.id === "rotator-app");
  assert.deepEqual(JSON.parse(script.match(/make_app flisk-rotator [\s\S]*?'(\{.*?\})'/)[1]), rotatorEntry.permissions);
  assert.equal(gel.must_reach, "org:flisk-sh");
  const rotatorApp = real.githubApps.find((a) => a.id === "rotator-app");
  assert.deepEqual(rotatorApp.permissions, { contents: "read", secrets: "write", environments: "write", metadata: "read" });
  assert.deepEqual(rotatorApp.copy_to, [], "the rotator's key stays in this repository");
  assert.ok(!Object.keys(gel.permissions).includes("secrets"), "GEL's App cannot write secrets");
  const bad = (over) => () => validateConfig({ ...real, githubApps: [{ ...gel, ...over }] });
  assert.doesNotThrow(bad({ permissions: { ...DECLARED, administration: "read" } }), "declared administration is allowed");
  assert.throws(bad({ kind: "cloudflare" }), /needs kind: "github-app"/);
  assert.throws(bad({ must_reach: "flisk-sh" }), /must_reach as org/);
  assert.throws(bad({ copyTo: [] }), /unknown field "copyTo"/);
  assert.doesNotThrow(bad({ copy_to: [{ repo: "o/x", environment: "release" }] }));
  assert.throws(bad({ copy_to: [{ repo: "o/x" }] }), /needs copy_to as a list/);
  assert.doesNotThrow(bad({ copy_to: [{ repo: "o/x", environment: "release", branches: ["release/*"] }] }));
  for (const branches of [["main"], ["*"], ["feature/*"], ["release/a/b"], [], "release/*"]) {
    assert.throws(bad({ copy_to: [{ repo: "o/x", environment: "release", branches }] }), /needs branches in a copy_to/, JSON.stringify(branches));
  }
  assert.throws(bad({ copy_to: [{ repo: "o/x", environment: "release", secret: "A" }] }), /unknown field "secret"/);
  assert.throws(bad({ id: real.targets[0].id }), /used twice/);
  const schema = JSON.parse(readFileSync(new URL("targets.schema.json", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(gel).sort(), Object.keys(schema.properties.githubApps.items.properties).sort());
  assert.deepEqual(schema.properties.githubApps.items.required.sort(), Object.keys(gel).sort());
});

test("a copy_to with an environment puts the App ID and key only in that environment, and only once it is limited to the default branch", async () => {
  const entry = app({ copy_to: [{ repo: "o/gel", environment: "release" }] });
  // Without `discover` there is nobody to compare writers with, so the copy is made as written.
  const w = world({ entry });
  await w.run();
  assert.equal(w.state.secrets.get("repos/o/gel/environments/release/secrets/APP_ID"), "123");
  assert.equal(w.state.secrets.get("repos/o/gel/environments/release/secrets/APP_KEY"), KEY);
  assert.ok(![...w.state.secrets.keys()].some((k) => k.includes("/actions/secrets/")), "never a repository secret");
  const writes = () => w.state.ghArgs.filter((a) => a.startsWith("secret set")).length;
  assert.equal(writes(), 2);
  assert.ok(w.state.ghArgs.includes("secret set APP_KEY --repo o/gel --env release"));
  await w.run();
  assert.equal(writes(), 2, "the next run finds both and writes nothing");
  assert.doesNotMatch([...w.state.logs, ...w.state.ghArgs].join("\n"), /SECRET-VALUE|PRIVATE KEY/);
});

test("the key is not copied to an environment that other branches can use", async () => {
  const run = async (limited) => {
    const state = { sets: [], logs: [] };
    const person = (login) => ({ login, permissions: { push: true } });
    const runGh = async (args, { input } = {}) => {
      const path = args.at(-1);
      const notFound = () => Object.assign(new Error("gh"), { stderr: "gh: Not Found (HTTP 404)" });
      if (args[0] === "secret") {
        state.sets.push(args.join(" "));
        return "";
      }
      if (path.startsWith("orgs/o/repos")) return "[]";
      if (path.startsWith("repos/o/gel/collaborators")) return JSON.stringify([person("owner")]);
      if (path.startsWith("repos/o/site/collaborators")) return JSON.stringify([person("owner"), person("guest")]);
      if (path === "repos/o/site") return JSON.stringify({ default_branch: "main" });
      if (path === "repos/o/site/environments/release") return JSON.stringify({ deployment_branch_policy: limited ? { custom_branch_policies: true } : null });
      if (path === "repos/o/site/environments/release/deployment-branch-policies") return JSON.stringify({ branch_policies: limited ? [{ name: "main", type: "branch" }] : [] });
      throw notFound();
    };
    const w = world({ entry: app({ copy_to: [{ repo: "o/site", environment: "release" }] }) });
    const config = { rotateAfterDays: 60, expiresAfterDays: 90, graceHours: 24, targets: [], githubApps: [app({ copy_to: [{ repo: "o/site", environment: "release" }] })], discover: { org: "o", trust_writers_of: "o/gel", cloudflare_secret: "CLOUDFLARE_API_TOKEN" } };
    const rotator = createRotator({ config, cf: async () => ({ result: [] }), runGh, accountId: "a", githubTokens: { APP_ID: "123", APP_KEY: KEY }, githubFetch: w.githubFetch, now: () => START, log: (line) => state.logs.push(line) });
    const result = await rotator.run().then(() => "ok", (error) => error.message);
    return { ...state, result };
  };
  const open = await run(false);
  assert.deepEqual(open.sets, []);
  assert.match(open.logs.join("\n"), /not copied to the environment release of o\/site: .*is not limited to main/);
  assert.match(open.result, /failed: gel-app/);
  const limited = await run(true);
  assert.equal(limited.sets.length, 2);
  assert.ok(limited.sets.every((line) => line.endsWith("--repo o/site --env release")));
});
