import assert from "node:assert/strict";
import { test } from "node:test";
import { discover } from "./discover.mjs";
import { extraBranches, lock, managedNames, onlyDefaultBranch, unsafeToStore, unusedSecrets } from "./lock.mjs";

const GEL = "flisk-sh/gel";
const config = () => ({ targets: [], discover: { org: "flisk-sh", trust_writers_of: GEL, cloudflare_secret: "CLOUDFLARE_API_TOKEN" } });
const notFound = () => Object.assign(new Error("gh: Not Found (HTTP 404)"), { stderr: "gh: Not Found (HTTP 404)" });
const person = (login, admin = false) => ({ login, permissions: { push: true, admin } });

/** One repository, flisk-sh/app, as GitHub would answer about it. `state` is changed by the writes lock() makes. */
function world({ outsider = true, repoSecret = false, envLimited = false, branches = false, merge = false, environment = "production", outsiderAdmin = false } = {}) {
  const state = { repoSecret, envLimited, branches, merge, policies: [], writes: [] };
  if (envLimited) state.policies = [{ id: 1, name: "main", type: "branch" }];
  const workflow = `jobs:\n  deploy:\n${environment ? `    environment: ${environment}\n` : ""}    env:\n      T: \${{ secrets.CLOUDFLARE_API_TOKEN }}\n`;
  const read = (path) => {
    const url = path.replace(/[?&]per_page=\d+&page=\d+$/, "");
    if (url === `repos/${GEL}/collaborators?affiliation=all`) return [person("owner", true)];
    if (url === "repos/flisk-sh/app/collaborators?affiliation=all") return [person("owner", true), ...(outsider ? [person("guest", outsiderAdmin)] : [])];
    if (url === "orgs/flisk-sh/repos?type=public" || url === "orgs/flisk-sh/repos?type=all") return [{ full_name: "flisk-sh/app", default_branch: "main" }];
    if (url === "repos/flisk-sh/app") return { default_branch: "main" };
    if (url === "repos/flisk-sh/app/contents/.github/workflows") return [{ name: "deploy.yml", path: ".github/workflows/deploy.yml" }];
    if (url === "repos/flisk-sh/app/contents/.github/workflows/deploy.yml") return workflow;
    if (url === "repos/flisk-sh/app/contents/wrangler.toml") return 'name = "app"\n';
    if (url === "repos/flisk-sh/app/actions/secrets") return { secrets: state.repoSecret ? [{ name: "CLOUDFLARE_API_TOKEN" }] : [] };
    if (url === "repos/flisk-sh/app/environments") return { environments: environment ? [{ name: environment }] : [] };
    if (url === `repos/flisk-sh/app/environments/${environment}/secrets`) return { secrets: [] };
    if (url === `repos/flisk-sh/app/environments/${environment}`) return { deployment_branch_policy: state.envLimited ? { custom_branch_policies: true } : null };
    if (url === `repos/flisk-sh/app/environments/${environment}/deployment-branch-policies`) return { branch_policies: state.policies };
    if (url.startsWith("repos/flisk-sh/app/rules/branches/")) return state.branches ? [{ type: "creation" }, { type: "update" }] : [];
    if (url === "repos/flisk-sh/app/branches/main/protection/restrictions") {
      if (!state.merge) throw notFound();
      return { users: [{ login: "owner" }], apps: [{ slug: "flisk-gel" }], teams: [] };
    }
    if (url === "repos/flisk-sh/app/rulesets") return [];
    if (url === "apps/flisk-gel") return { id: 1, node_id: "APP" };
    if (url === "users/owner") return { node_id: "OWNER" };
    throw notFound();
  };
  const runGh = async (args, { input } = {}) => {
    const body = input && JSON.parse(input);
    if (args.includes("graphql")) {
      if (body.query.startsWith("query")) return JSON.stringify({ data: { repository: { id: "R", branchProtectionRules: { nodes: [] } } } });
      state.writes.push(["protect", body.variables.input]);
      state.merge = true;
      return JSON.stringify({ data: {} });
    }
    const method = args.includes("-X") ? args[args.indexOf("-X") + 1] : "GET";
    const path = method === "GET" ? args.at(-1) : args[args.indexOf("-X") + 2];
    if (method !== "GET") {
      state.writes.push([method, path, body]);
      if (path.endsWith(`/environments/${environment}`)) state.envLimited = true;
      if (path.endsWith("/deployment-branch-policies")) state.policies.push({ id: 1, ...body });
      if (path.endsWith("/rulesets")) state.branches = true;
      return "{}";
    }
    const out = read(path);
    return typeof out === "string" ? out : JSON.stringify(out);
  };
  return { state, runGh };
}

const quiet = () => {};

test("a secret no workflow reads is unused, unless the rotator manages it", () => {
  const workflows = ["env:\n  A: ${{ secrets.USED }}\n  B: ${{ secrets.USED_TOO_LONG_NAME }}"];
  const keep = new Set(["MANAGED"]);
  assert.deepEqual(unusedSecrets({ names: ["USED", "USED_TOO_LONG_NAME", "USED_TOO", "MANAGED", "OLD"], workflows, keep }), ["USED_TOO", "OLD"]);
});

test("nothing is called unused when a workflow passes all secrets on", () => {
  for (const text of ["jobs:\n  a:\n    uses: ./x.yml\n    secrets: inherit", "x: ${{ toJSON(secrets) }}", "x: ${{ secrets[matrix.name] }}"]) {
    assert.deepEqual(unusedSecrets({ names: ["OLD"], workflows: [text], keep: new Set() }), []);
  }
});

test("the names targets.json manages are kept", () => {
  const names = managedNames({ discover: { cloudflare_secret: "CF" }, targets: [{ secret: "TOKEN" }], githubApps: [{ app_id_secret: "APP_ID", key_secret: "APP_KEY" }], mcpProbeKeys: [{ servers: [{ worker_secret: "PROBE" }] }] });
  assert.deepEqual([...names].sort(), ["APP_ID", "APP_KEY", "CF", "PROBE", "TOKEN"]);
});

test("a repository only maintainers can write to is left alone", async () => {
  const { runGh } = world({ outsider: false, repoSecret: true });
  assert.deepEqual(await lock({ config: config(), runGh, log: quiet }), { open: [], locked: [], waiting: [], pruned: [] });
});

test("without Administration it reports what is missing and prints no names", async () => {
  const { runGh, state } = world({ repoSecret: true });
  const lines = [];
  const { open, locked } = await lock({ config: config(), runGh, log: (line) => lines.push(line) });
  assert.deepEqual(open, [{ repo: "flisk-sh/app", found: ["repository-secret", "environment production", "branches"] }]);
  assert.deepEqual(locked, []);
  assert.deepEqual(state.writes, []);
  assert.doesNotMatch(lines.join("\n"), /flisk-sh\/app|guest/);
  assert.match(lines.join("\n"), /is not checked/);
});

test("lock removes a secret nothing reads in a repository others can write to, and not in a dry run", async () => {
  const run = async (dryRun) => {
    const { runGh } = world({ outsider: true });
    const calls = [];
    const wrapped = async (args, options) => {
      if (args.includes("DELETE")) calls.push(args.at(-1));
      if (args.at(-1).startsWith("repos/flisk-sh/app/actions/secrets") && !args.includes("DELETE")) return JSON.stringify({ secrets: [{ name: "OLD_KEY" }, { name: "CLOUDFLARE_API_TOKEN" }] });
      return runGh(args, options);
    };
    const out = await lock({ config: config(), runGh: wrapped, log: quiet, dryRun });
    return { calls, pruned: out.pruned };
  };
  assert.deepEqual(await run(false), { calls: ["repos/flisk-sh/app/actions/secrets/OLD_KEY"], pruned: [{ repo: "flisk-sh/app", name: "OLD_KEY" }] });
  assert.deepEqual((await run(true)).calls, []);
});

test("a repository only maintainers can write to keeps its secrets", async () => {
  const { runGh } = world({ outsider: false });
  const calls = [];
  const wrapped = async (args, options) => {
    if (args.includes("DELETE")) calls.push(args.at(-1));
    return runGh(args, options);
  };
  await lock({ config: config(), runGh: wrapped, log: quiet });
  assert.deepEqual(calls, []);
});

test("a repository that only wants a token is counted, and does not fail the run without Administration", async () => {
  const { runGh } = world();
  const { open, waiting } = await lock({ config: config(), runGh, log: quiet });
  assert.deepEqual(open, []);
  assert.deepEqual(waiting.map((w) => w.repo), ["flisk-sh/app"]);
});

test("a repository GitHub has blocked is skipped", async () => {
  const { runGh } = world();
  const blocked = async (args, options) => {
    if (args.at(-1).startsWith("repos/flisk-sh/app/collaborators")) throw Object.assign(new Error("gh"), { stderr: "gh: Repository access blocked (HTTP 403)" });
    return runGh(args, options);
  };
  assert.deepEqual(await lock({ config: config(), runGh: blocked, log: quiet }), { open: [], locked: [], waiting: [], pruned: [] });
});

test("with Administration it locks, and only then counts the repository as locked", async () => {
  const { runGh, state } = world();
  const { open, locked } = await lock({ config: config(), runGh, admin: runGh, log: quiet });
  assert.deepEqual(open, []);
  assert.deepEqual(locked, ["flisk-sh/app"]);
  assert.deepEqual(state.policies.map((p) => p.name), ["main"]);
  const protect = state.writes.find((w) => w[0] === "protect")[1];
  assert.equal(protect.restrictsPushes, true);
  assert.deepEqual(protect.pushActorIds, ["APP", "OWNER"]);
  const ruleset = state.writes.find((w) => w[1]?.endsWith?.("/rulesets"))[2];
  assert.deepEqual(ruleset.conditions.ref_name.include, ["refs/heads/claude/**", "refs/heads/gel/**", "refs/heads/release/**", "refs/heads/bot/**"]);
});

test("a repository with an admin outside the maintainers never counts as locked", async () => {
  const { runGh } = world({ envLimited: true, branches: true, merge: true, outsiderAdmin: true });
  assert.deepEqual((await lock({ config: config(), runGh, admin: runGh, log: quiet })).locked, []);
});

test("no token is stored where people outside the maintainers could read it", async () => {
  const why = (options, target) => unsafeToStore({ runGh: world(options).runGh, target: { repo: "flisk-sh/app", ...target }, trustWritersOf: GEL });
  assert.equal(await why({ outsider: false }, {}), "");
  assert.match(await why({}, {}), /needs an environment/);
  assert.match(await why({}, { environment: "production" }), /not limited to main/);
  assert.equal(await why({ envLimited: true }, { environment: "production" }), "");
});

test("discovery gives a token to a locked repository only when its deploy job names an environment", async () => {
  const found = async (options, locked) => {
    const c = config();
    await discover({ config: c, runGh: world(options).runGh, zoneNames: [], log: quiet, locked });
    return c.targets.map((t) => t.environment);
  };
  assert.deepEqual(await found({}, []), []);
  assert.deepEqual(await found({}, ["flisk-sh/app"]), ["production"]);
  assert.deepEqual(await found({ environment: "" }, ["flisk-sh/app"]), []);
});

test("an environment that holds a GitHub App key is limited to the default branch, even with no deploy workflow", async () => {
  const c = config();
  c.githubApps = [{ id: "app", enabled: true, copy_to: ["flisk-sh/other", { repo: "flisk-sh/app", environment: "release" }] }];
  const { runGh, state } = world({ environment: "release" });
  const noWorkflow = async (args, options) => {
    if (args.at(-1) === "repos/flisk-sh/app/contents/.github/workflows") return JSON.stringify([]);
    return runGh(args, options);
  };
  const { locked } = await lock({ config: c, runGh: noWorkflow, admin: noWorkflow, log: quiet });
  assert.deepEqual(locked, ["flisk-sh/app"]);
  assert.deepEqual(state.policies.map((p) => p.name), ["main"]);
  assert.ok(state.writes.some((w) => w[0] === "PUT" && w[1] === "repos/flisk-sh/app/environments/release"), "the environment is created first");

  // Off, or a plain repository secret copy: nothing to look at in a repository with no deploy workflow.
  for (const entry of [{ id: "app", enabled: false, copy_to: [{ repo: "flisk-sh/app", environment: "release" }] }, { id: "app", enabled: true, copy_to: ["flisk-sh/app"] }]) {
    const quietWorld = world({ environment: "release" });
    const skip = async (args, options) => (args.at(-1) === "repos/flisk-sh/app/contents/.github/workflows" ? JSON.stringify([]) : quietWorld.runGh(args, options));
    const out = await lock({ config: { ...config(), githubApps: [entry] }, runGh: skip, admin: skip, log: quiet });
    assert.deepEqual([out.locked, out.open], [[], []]);
    assert.deepEqual(quietWorld.state.writes, []);
  }
});

test("an environment may also allow release/* when targets.json says so, and nothing else", async () => {
  const c = config();
  c.githubApps = [{ id: "app", enabled: true, copy_to: [{ repo: "flisk-sh/app", environment: "release", branches: ["release/*", "main", "feature/*"] }] }];
  assert.deepEqual(extraBranches(c, "flisk-sh/app", "release"), ["release/*"], "only branches the ruleset limits to maintainers count");
  assert.deepEqual(extraBranches(c, "flisk-sh/app", "other"), []);

  const { runGh, state } = world({ environment: "release" });
  const noWorkflow = async (args, options) => (args.at(-1) === "repos/flisk-sh/app/contents/.github/workflows" ? JSON.stringify([]) : runGh(args, options));
  const { locked } = await lock({ config: c, runGh: noWorkflow, admin: noWorkflow, log: quiet });
  assert.deepEqual(locked, ["flisk-sh/app"]);
  assert.deepEqual(state.policies.map((p) => p.name).sort(), ["main", "release/*"]);

  // The extra pattern is accepted only where targets.json names it, and anything else on the environment is removed.
  const read = (also) => onlyDefaultBranch(runGh, "flisk-sh/app", "release", "main", also);
  assert.equal(await read(["release/*"]), true);
  assert.equal(await read([]), false);
  state.policies.push({ id: 9, name: "feature/*", type: "branch" });
  assert.equal(await read(["release/*"]), false);
  const why = (target) => unsafeToStore({ runGh, target: { repo: "flisk-sh/app", ...target }, trustWritersOf: GEL });
  assert.match(await why({ environment: "release", branches: ["release/*"] }), /not limited to main, release\/\*/);
});
