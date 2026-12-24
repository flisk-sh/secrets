import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkGitHubToken, cloudflare, createRotator, validateConfig } from "./rotate.mjs";

const DAY = 86_400_000;
const START = Date.parse("2026-12-17T00:00:00Z");
const ACCOUNT = "a".repeat(32);
const real = JSON.parse(readFileSync(new URL("targets.json", import.meta.url), "utf8"));

/** A Cloudflare account and a GitHub secret store in memory, with one clock that the tests move. */
function world({ targets, breakVerify, breakGh, githubTokens, githubApps, github, values, mangle } = {}) {
  const state = { now: START, tokens: [], secrets: new Map(), logs: [], ghArgs: [], made: 0, workers: new Map() };
  const config = {
    rotateAfterDays: 60,
    expiresAfterDays: 90,
    graceHours: 24,
    targets: targets ?? [
      { id: "site", enabled: true, repo: "o/site", environment: "prod", secret: "CF", permissions: ["Workers Scripts Edit", "Zone Read"], zones: ["x.si"] },
    ],
    ...(githubTokens && { githubTokens }),
    ...(githubApps && { githubApps }),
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
    const worker = path.match(/\/workers\/scripts\/([^/]+)\/secrets$/)?.[1];
    if (worker && method === "PUT") {
      if (bearer === "parent" || worker === "gone") return reply(null, 404);
      state.workers.set(worker, JSON.parse(body));
      return reply({});
    }
    if (bearer !== "parent") return reply(null, 403);
    if (path === "/zones") return reply(searchParams.get("name").endsWith(".si") ? [{ id: "z1", account: { id: ACCOUNT } }] : []);
    if (path.endsWith("/permission_groups")) return reply(groups);
    if (path === `/accounts/${ACCOUNT}/tokens` && method === "POST") {
      const token = { ...JSON.parse(body), id: `t${++state.made}`, value: `SECRET-VALUE-${state.made}`, status: "active", issued_on: new Date(state.now).toISOString() };
      if (mangle) token.policies = mangle(token.policies);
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
  const rotator = () => createRotator({ config, cf: cloudflare({ token: "parent", fetch }), runGh, githubTokens: values, githubFetch: github, now: () => state.now, wait: async (ms) => { state.now += ms; }, log: (line) => state.logs.push(line) });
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

// A repository that starts to need one more right: its target changes, as discovery would change it.
const grow = async (w) => {
  await w.run();
  w.state.tokens[0].policies = w.state.tokens[0].policies.slice(0, 1);
  w.state.now += DAY;
};

test("a token that lacks a right is replaced once, and the log says which", async () => {
  const w = world();
  await grow(w);
  await w.run();
  assert.equal(w.secret(), "SECRET-VALUE-2");
  assert.ok(w.state.logs.some((l) => l.includes("(the rights changed: missing Zone Read)")));
  await w.run();
  assert.equal(w.state.made, 2);
});

test("order and extra fields in Cloudflare's answer are no change", async () => {
  const w = world({ mangle: (p) => [...p].reverse().map((x, i) => ({ id: `p${i}`, ...x, permission_groups: x.permission_groups.map((g) => ({ ...g, name: "n", meta: {} })) })) });
  await w.run();
  await w.run();
  assert.equal(w.state.made, 1);
});

test("rights that never compare as equal replace nothing: the run is red and the old token stays", async () => {
  const other = world({ mangle: (p) => p.map((x) => ({ ...x, resources: {} })) });
  await other.run();
  await assert.rejects(other.run());
  assert.equal(other.secret(), "SECRET-VALUE-1");
  assert.deepEqual(other.state.tokens.map((t) => t.id), ["t1"]);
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

const PAT = "github_pat_SECRET-VALUE";
const answer = (status, end) => async () => new Response("{}", { status, headers: end ? { "github-authentication-token-expiration": end } : {} });
const shared = (workers = ["reader"]) => [{ id: "public", from: "PAT", secret: "GITHUB_TOKEN", workers }];

test("the daily run only checks the GitHub token; asking for it by id copies it to the Workers", async () => {
  const w = world({ githubTokens: shared(["reader", "other"]), values: { PAT }, github: answer(200, "2027-12-17 00:00:00 UTC") });
  await w.run();
  assert.equal(w.state.workers.size, 0);
  assert.match(w.state.logs.at(-1), /public: ok, 365 days left/);
  await w.run({ only: "public" });
  assert.deepEqual([...w.state.workers], ["reader", "other"].map((name) => [name, { name: "GITHUB_TOKEN", text: PAT, type: "secret_text" }]));
  assert.deepEqual(w.state.tokens.map((t) => t.name.split("/")[1]), ["site"], "the temporary Cloudflare token is gone");
  assert.doesNotMatch([...w.state.logs, ...w.state.ghArgs].join("\n"), /SECRET-VALUE/);
});

test("a GitHub token that is dead, about to expire or too broad is never copied", async () => {
  const cases = [
    [PAT, answer(401), /GitHub refuses it/],
    [PAT, answer(200, "2026-12-27 00:00:00 +0000"), /expires in 10 days/],
    ["ghp_classic", answer(200), /not a fine-grained/],
    [undefined, answer(200), /PAT is not set/],
  ];
  for (const [value, github, reason] of cases) {
    const w = world({ githubTokens: shared(), values: { PAT: value }, github });
    await assert.rejects(w.run({ only: "public" }), /1 of 1 targets failed: public/);
    assert.match(w.state.logs.at(-1), reason);
    assert.equal(w.state.workers.size, 0);
  }
  assert.equal(await checkGitHubToken(PAT, { fetch: answer(200) }), "no end date");
});

test("a GitHub token nobody made yet does not make the daily run red", async () => {
  const w = world({ githubTokens: shared(), values: {}, github: answer(200) });
  await w.run();
  assert.match(w.state.logs.at(-1), /not set yet/);
});

test("when a Worker does not exist, the run fails and the temporary token is still deleted", async () => {
  const w = world({ githubTokens: shared(["gone"]), values: { PAT }, github: answer(200) });
  await assert.rejects(w.run({ only: "public" }), /failed: public/);
  assert.equal(w.state.tokens.length, 0);
});

test("targets.json is valid, and bad configs are refused", () => {
  validateConfig(real);
  const [first] = real.targets;
  assert.throws(() => validateConfig({ ...real, rotateAfterDays: 90 }), /must be below/);
  assert.throws(() => validateConfig({ ...real, targets: [first, { ...first, id: "copy" }] }), /same secret/);
  assert.throws(() => validateConfig({ ...real, targets: [{ ...first, enviroment: "x" }] }), /unknown field "enviroment"/);
  const [token] = real.githubTokens;
  assert.throws(() => validateConfig({ ...real, githubTokens: [{ ...token, id: first.id }] }), /used twice/);
  assert.throws(() => validateConfig({ ...real, githubTokens: [{ ...token, workers: [] }] }), /list of Worker names/);
});

test("Traces reads the Workers' logs with a key that can do nothing else, and keeps its deploy token", () => {
  // A repository with any target here is left out by discovery (discover.mjs), so its deploy token must be listed too.
  const traces = real.targets.filter((t) => t.repo === "flisk-sh/traces");
  assert.deepEqual(traces.map((t) => t.secret).sort(), ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_LOGS_TOKEN"]);
  assert.deepEqual(traces.find((t) => t.secret === "CLOUDFLARE_LOGS_TOKEN").permissions, ["Workers Observability Read"]);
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
  assert.deepEqual(Object.keys(real.githubTokens[0]).sort(), Object.keys(schema.properties.githubTokens.items.properties).sort());
  assert.deepEqual(Object.keys(real).sort(), Object.keys(schema.properties).sort());
});

// ADR-0028: a new deploy token starts the deploy it is for, and that deploy decides whether the run is green.
const { generateKeyPairSync } = await import("node:crypto");
const { privateKey: APP_KEY } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const GEL = { id: "gel-app", kind: "github-app", enabled: true, app_id_secret: "GEL_ID", key_secret: "GEL_KEY", copy_to: [], must_reach: "org:o", permissions: { contents: "write", metadata: "read" } };

/** api.github.com for the deploy: a dispatch starts the runs `runs(state)` returns, which finish as the clock moves. */
function deployGithub({ runs = () => [{ id: 1, status: "completed", conclusion: "success", html_url: "https://github.com/o/site/actions/runs/1" }], jobs = () => [{ name: "deploy", conclusion: "success" }], startsAfterMs = 0 } = {}) {
  const gh = { dispatches: [], minted: [], revoked: [], dispatchedAt: null, scope: null };
  const reply = (body, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status });
  gh.fetch = (clock) => async (url, { method, body }) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === "/app/installations") return reply(Number(searchParams.get("page")) > 1 ? [] : [{ id: 9, account: { login: "o" }, permissions: GEL.permissions, repository_selection: "all" }]);
    if (pathname === "/app/installations/9/access_tokens" && method === "POST") {
      if (body) gh.scope = JSON.parse(body); // the check of the App asks without a body
      gh.minted.push(`ghs_${gh.minted.length}`);
      return reply({ token: gh.minted.at(-1) }, 201);
    }
    if (pathname === "/repos/o/site/dispatches" && method === "POST") {
      gh.dispatches.push(JSON.parse(body));
      gh.dispatchedAt = clock();
      return reply(null, 204);
    }
    const jobsOf = pathname.match(/^\/repos\/o\/site\/actions\/runs\/(\d+)\/jobs$/);
    if (jobsOf) return reply({ jobs: jobs(Number(jobsOf[1])) });
    if (pathname === "/repos/o/site/actions/runs") {
      assert.equal(searchParams.get("event"), "repository_dispatch");
      assert.match(searchParams.get("created"), /^>=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
      const started = gh.dispatchedAt !== null && clock() - gh.dispatchedAt >= startsAfterMs;
      return reply({ workflow_runs: started ? runs(clock() - gh.dispatchedAt) : [] });
    }
    // The daily check of the App itself (ADR-0024), not part of the deploy.
    if (pathname === "/installation/repositories") return reply({ repositories: [{ full_name: "o/site" }] });
    if (pathname === "/orgs/o/repos") return reply([]);
    if (pathname === "/installation/token" && method === "DELETE") {
      gh.revoked.push(1);
      return reply(null, 204);
    }
    return reply({}, 404);
  };
  return gh;
}

function deployWorld(options) {
  const gh = deployGithub(options);
  let clock = () => 0;
  const w = world({ githubApps: [GEL], values: { GEL_ID: "1", GEL_KEY: APP_KEY }, github: (...args) => gh.fetch(clock)(...args) });
  clock = () => w.state.now;
  return { ...w, gh };
}

test("a new token starts the repository's deploy as the GEL App, and a passing deploy keeps the run green", async () => {
  const w = deployWorld();
  await w.run();
  assert.equal(w.secret(), "SECRET-VALUE-1");
  assert.deepEqual(w.gh.dispatches, [{ event_type: "deploy-token-rotated", client_payload: { target: "site", secret: "CF" } }]);
  // The token reaches only that repository, and can only start and read its runs.
  assert.deepEqual(w.gh.scope, { repositories: ["site"], permissions: { contents: "write", actions: "read", metadata: "read" } });
  assert.ok(w.state.logs.some((l) => l.includes("the deploy of o/site passed with the new CF")));
  assert.ok(w.gh.revoked.length >= 2, "the deploy token and the check token are both revoked");
});

test("a failing deploy makes the run red, and names the run", async () => {
  const w = deployWorld({ runs: () => [{ status: "completed", conclusion: "failure", html_url: "https://github.com/o/site/actions/runs/2" }] });
  await assert.rejects(w.run(), /site deploy/);
  assert.equal(w.secret(), "SECRET-VALUE-1", "the token is stored either way: the old one may already be gone");
  assert.ok(w.state.logs.some((l) => l.includes("runs/2")));
});

test("the rotator waits while the deploy runs, then judges it", async () => {
  const w = deployWorld({ startsAfterMs: 30_000, runs: (age) => [{ id: 1, status: age < 5 * 60_000 ? "in_progress" : "completed", conclusion: age < 5 * 60_000 ? null : "success", html_url: "u" }] });
  await w.run();
  assert.ok(w.state.logs.some((l) => l.includes("passed with the new CF")));
});

test("a deploy that never finishes makes the run red", async () => {
  const w = deployWorld({ runs: () => [{ status: "in_progress", conclusion: null, html_url: "u" }] });
  await assert.rejects(w.run(), /site deploy/);
  assert.ok(w.state.logs.some((l) => l.includes("did not finish within 20 minutes")));
});

test("a repository with no workflow on the event gets a warning, not a red run", async () => {
  const w = deployWorld({ runs: () => [] });
  await w.run();
  assert.ok(w.state.logs.some((l) => l.startsWith("::warning::site: no workflow in o/site runs on repository_dispatch deploy-token-rotated")));
});

test("no deploy starts when nothing was replaced, on a plan, or before the GEL App exists", async () => {
  const w = deployWorld();
  await w.run({ dryRun: true });
  assert.equal(w.gh.dispatches.length, 0);
  await w.run();
  await w.run();
  assert.equal(w.gh.dispatches.length, 1, "a token that is not due starts nothing");
  const bare = world();
  await bare.run();
  assert.ok(bare.state.logs.some((l) => l.includes("gel-app is not set, so no deploy was started")));
});

test("a green run whose deploy job was skipped makes the run red: it proved nothing", async () => {
  const w = deployWorld({ jobs: () => [{ name: "lint", conclusion: "success" }, { name: "deploy-website", conclusion: "skipped" }] });
  await assert.rejects(w.run(), /site deploy/);
  assert.ok(w.state.logs.some((l) => l.includes("skipped its deploy job")));
});

test("a run with no job named deploy counts when its jobs passed and none was skipped", async () => {
  const passed = deployWorld({ jobs: () => [{ name: "ship", conclusion: "success" }] });
  await passed.run();
  const skipped = deployWorld({ jobs: () => [{ name: "test", conclusion: "success" }, { name: "ship", conclusion: "skipped" }] });
  await assert.rejects(skipped.run(), /site deploy/);
});
