// Tests for discovery (ADR-0026). Run with: node --test rotator/*.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { configDirs, customDomain, deriveTargets, discover, environmentsOf, routeHosts, workerName } from "./discover.mjs";
import { cloudflare, createRotator, validateConfig } from "./rotate.mjs";

const real = JSON.parse(readFileSync(new URL("targets.json", import.meta.url), "utf8"));
const ZONES = ["flisk.si", "flisk.sh"];
const ANALYTICS_TOML = `name = "analytics"
# routes = [{ pattern = "commented.example" }]
routes = [
  { pattern = "analytics.flisk.si", custom_domain = true },
  { pattern = "flisk.sh/_f/e", zone_name = "flisk.sh" },
]
[[d1_databases]]
binding = "DB"
`;

test("the Wrangler config decides the permissions and zones; comments do not count", () => {
  assert.deepEqual(routeHosts(ANALYTICS_TOML), ["analytics.flisk.si", "flisk.sh"]);
  assert.equal(customDomain(ANALYTICS_TOML), "analytics.flisk.si");
  assert.equal(workerName(ANALYTICS_TOML), "analytics");
  const [t] = deriveTargets({ repo: "o/Analytics", workflows: ["run: x"], wrangler: ANALYTICS_TOML, zoneNames: ZONES, secret: "CF" });
  assert.deepEqual(t, {
    id: "analytics",
    enabled: true,
    repo: "o/Analytics",
    secret: "CF",
    permissions: ["Workers Scripts Write", "Account Settings Read", "D1 Write", "Workers Routes Write", "Zone Read"],
    zones: ["flisk.sh", "flisk.si"],
    discovered: true,
  });
  const jsonc = `{ // a Worker\n "name": "plain", "workers_dev": true, "kv_namespaces": [{ "binding": "K" }] }`;
  const [plain] = deriveTargets({ repo: "o/plain", workflows: [], wrangler: jsonc, zoneNames: ZONES, secret: "CF" });
  assert.deepEqual(plain.permissions, ["Workers Scripts Write", "Account Settings Read", "Workers KV Storage Write"]);
  assert.equal(plain.zones, undefined, "workers.dev only: no zone permissions");
  assert.deepEqual(routeHosts(`routes = ["*.flisk.si/api/*"]`), ["flisk.si"]);
  assert.throws(() => deriveTargets({ repo: "o/x", workflows: [], wrangler: `route = "x.other.com/*"`, zoneNames: ZONES, secret: "CF" }), /in no zone/);
});

test("the deploy job's environment becomes the target's; an expression is refused", () => {
  assert.deepEqual(environmentsOf(["jobs:\n  deploy:\n    environment: production\n"]), ["production"]);
  assert.deepEqual(environmentsOf(["    environment:\n      name: build-flisk-si\n      url: x\n"]), ["build-flisk-si"]);
  assert.equal(environmentsOf(["    environment: ${{ inputs.env }}\n"]), undefined);
  const [t] = deriveTargets({ repo: "o/site", workflows: ["environment: production"], wrangler: `name = "site"`, zoneNames: ZONES, secret: "CF" });
  assert.equal(t.id, "site-production");
  assert.equal(t.environment, "production");
});

/** An organization on GitHub, read through `gh api`, in memory. */
function org({ repos, files = {}, writers = {}, search = [] }) {
  const calls = [];
  const notFound = () => Object.assign(new Error("gh"), { stderr: "gh: Not Found (HTTP 404)" });
  const runGh = async (args) => {
    calls.push(args.join(" "));
    const path = args.at(-1);
    const [route, query = ""] = path.split("?");
    const page = Number(new URLSearchParams(query).get("page") ?? 1);
    if (args.includes("Accept: application/vnd.github.raw")) {
      const [, owner, name, , ...rest] = route.split("/");
      const text = files[`${owner}/${name}`]?.[rest.join("/")];
      if (text === undefined) throw notFound();
      return text;
    }
    if (route === "orgs/o/repos") return JSON.stringify(page > 1 ? [] : repos);
    if (route === "search/code") return JSON.stringify({ items: search.map((full_name) => ({ repository: { full_name } })) });
    const collaborators = route.match(/^repos\/(o\/[^/]+)\/collaborators$/)?.[1];
    if (collaborators) return JSON.stringify(page > 1 ? [] : (writers[collaborators] ?? ["admin"]).map((login) => ({ login, permissions: { push: true } })));
    const workflows = route.match(/^repos\/(o\/[^/]+)\/contents\/\.github\/workflows$/)?.[1];
    if (workflows) {
      const names = Object.keys(files[workflows] ?? {}).filter((p) => p.startsWith(".github/workflows/"));
      if (!names.length) throw notFound();
      return JSON.stringify(names.map((p) => ({ name: p.split("/").at(-1), path: p })));
    }
    throw notFound();
  };
  return { runGh, calls };
}

const repo = (name, extra = {}) => ({ full_name: `o/${name}`, archived: false, private: false, fork: false, ...extra });
const deploy = (env = "") => `jobs:\n  deploy:\n${env ? `    environment: ${env}\n` : ""}    env:\n      CLOUDFLARE_API_TOKEN: \${{ secrets.CLOUDFLARE_API_TOKEN }}\n`;
const baseConfig = () =>
  structuredClone({
    rotateAfterDays: 60,
    expiresAfterDays: 90,
    graceHours: 24,
    targets: [{ id: "known", enabled: true, repo: "o/known", secret: "CLOUDFLARE_API_TOKEN", permissions: ["Workers Scripts Write"] }],
    githubApps: [{ id: "app", kind: "github-app", enabled: true, app_id_secret: "APP_ID", key_secret: "APP_KEY", copy_to: ["o/gel"], must_reach: "org:o", permissions: { contents: "write" } }],
    mcpProbeKeys: [{ id: "probe", servers: [{ url: "https://old.flisk.si/mcp", worker: "old", worker_secret: "PROBE_KEY" }], copy_to: [{ repo: "o/gel", secret: "MCP_KEYS" }] }],
    discover: { org: "o", trust_writers_of: "o/gel", cloudflare_secret: "CLOUDFLARE_API_TOKEN", github_app: "app", probe_keys: { id: "probe", worker_secret: "PROBE_KEY" } },
  });

test("a target for another secret does not end the deploy token of its repository; a disabled deploy target does", async () => {
  const files = Object.fromEntries(["stats", "off"].map((n) => [`o/${n}`, { ".github/workflows/deploy.yml": deploy(), "wrangler.toml": `name = "${n}"` }]));
  const { runGh } = org({ repos: ["stats", "off"].map((n) => repo(n)), files });
  const config = baseConfig();
  config.targets.push({ id: "stats-usage", enabled: true, repo: "o/stats", secret: "CLOUDFLARE_ANALYTICS_TOKEN", permissions: ["Account Analytics Read"] });
  config.targets.push({ id: "off", enabled: false, repo: "o/off", secret: "CLOUDFLARE_API_TOKEN", permissions: ["Workers Scripts Write"] });
  const added = await discover({ config, runGh, zoneNames: ZONES, log: () => {}, home: "o/secrets" });
  assert.deepEqual(added.targets.map((t) => [t.id, t.secret]), [["stats", "CLOUDFLARE_API_TOKEN"]]);
});

test("discovery onboards trusted repositories and nothing else", async () => {
  const files = {
    "o/new": { ".github/workflows/deploy.yml": deploy(), "wrangler.toml": ANALYTICS_TOML.replace("analytics", "new") },
    "o/known": { ".github/workflows/deploy.yml": deploy(), "wrangler.toml": `name = "known"` },
    "o/stranger": { ".github/workflows/deploy.yml": deploy() + "GEL: ${{ secrets.APP_ID }}", "wrangler.toml": `name = "stranger"` },
    "o/fixer": { ".github/workflows/gel-fix.yml": "app_id: ${{ secrets.APP_ID }}" },
    "o/nowrangler": { ".github/workflows/ci.yml": deploy() },
    "o/mcp": { "wrangler.toml": `name = "mcp"\nroutes = [{ pattern = "mcp.flisk.si", custom_domain = true }]`, "server.json": JSON.stringify({ remotes: [{ type: "streamable-http", url: "https://mcp.flisk.si/v1/mcp" }] }) },
    "o/fork": { ".github/workflows/deploy.yml": deploy(), "wrangler.toml": `name = "fork"` },
    "o/secrets": { ".github/workflows/rotate.yml": "${{ secrets.APP_ID }}" },
  };
  const repos = ["new", "known", "stranger", "fixer", "nowrangler", "mcp", "secrets"].map((n) => repo(n)).concat(repo("fork", { fork: true }), repo("old", { archived: true }));
  const { runGh } = org({ repos, files, writers: { "o/gel": ["admin", "Dev"], "o/stranger": ["admin", "member1"], "o/new": ["dev"] }, search: ["o/mcp", "o/secrets"] });
  const config = baseConfig();
  const logs = [];
  const added = await discover({ config, runGh, zoneNames: ZONES, log: (l) => logs.push(l), home: "o/secrets" });

  assert.deepEqual(added.targets.map((t) => [t.id, t.repo, t.zones]), [["new", "o/new", ["flisk.sh", "flisk.si"]]]);
  assert.deepEqual(config.targets.map((t) => t.id), ["known", "new"], "an explicit target wins, and the new one joins the run");
  assert.deepEqual(config.githubApps[0].copy_to, ["o/gel", "o/fixer"], "not the stranger's repository, not the rotator's own");
  assert.deepEqual(config.mcpProbeKeys[0].servers.at(-1), { url: "https://mcp.flisk.si/v1/mcp", worker: "mcp", worker_secret: "PROBE_KEY", discovered: true });
  const said = logs.join("\n");
  assert.match(said, /o\/stranger skipped: 1 people can push to it who cannot push to o\/gel/);
  assert.doesNotMatch(said, /member1/, "people are counted, never named");
  assert.match(said, /o\/nowrangler reads CLOUDFLARE_API_TOKEN but has no Wrangler config/);
  assert.doesNotMatch(said, /o\/fork|o\/old/);
});

test("a private repository is onboarded too, and its name is masked before any line can name it", async () => {
  const files = {
    "o/hush": { ".github/workflows/deploy.yml": deploy(), "wrangler.toml": `name = "hush-worker"` },
    "o/quiet": { ".github/workflows/deploy.yml": deploy(), "wrangler.toml": `name = "quiet"` },
    "o/open": { ".github/workflows/deploy.yml": deploy(), "wrangler.toml": `name = "open"` },
  };
  const repos = [repo("hush", { private: true }), repo("quiet", { private: true }), repo("open"), repo("gone", { private: true, archived: true })];
  const { runGh, calls } = org({ repos, files, writers: { "o/quiet": ["admin", "outsider"] } });
  const events = [];
  const added = await discover({ config: baseConfig(), runGh, zoneNames: ZONES, log: (l) => events.push(["log", l]), mask: (v) => events.push(["mask", v]), home: "o/secrets" });

  assert.ok(calls.some((c) => c.endsWith("orgs/o/repos?type=all&per_page=100&page=1")), "private repositories are listed");
  assert.deepEqual(added.targets.map((t) => [t.id, t.repo]), [["hush", "o/hush"], ["open", "o/open"]], "trusted, private or not");
  const masked = events.filter(([kind]) => kind === "mask").map(([, v]) => v);
  assert.deepEqual(masked, ["o/hush", "hush", "o/quiet", "quiet"], "not the public one, not the archived one");
  const firstLog = events.findIndex(([kind]) => kind === "log");
  assert.ok(events.slice(firstLog).every(([kind]) => kind === "log"), "every mask is set before the first line is logged");
  const said = events.filter(([kind]) => kind === "log").map(([, l]) => l).join("\n");
  assert.match(said, /o\/quiet skipped: 1 people can push to it/, "the line is written, and Actions shows *** for the name");
  assert.match(said, /1 public and 2 private repositories read/);
});

test("a repository GitHub will not show is skipped, not fatal", async () => {
  const { runGh: inner } = org({ repos: [repo("blocked"), repo("fixer")], files: { "o/fixer": { ".github/workflows/x.yml": "${{ secrets.APP_ID }}" } } });
  const runGh = async (args) => {
    if (args.at(-1).startsWith("repos/o/blocked/")) throw Object.assign(new Error("gh api: Repository access blocked (HTTP 403)"), { stderr: "HTTP 403" });
    return inner(args);
  };
  const config = baseConfig();
  const logs = [];
  await discover({ config, runGh, zoneNames: ZONES, log: (l) => logs.push(l), home: "o/secrets" });
  assert.deepEqual(config.githubApps[0].copy_to, ["o/gel", "o/fixer"]);
  assert.match(logs.join("\n"), /o\/blocked not read/);
});

/** The rotator with discovery, against an in-memory Cloudflare and GitHub. */
function rotatorWorld({ files, secrets = {}, workerSecrets = {}, privates = [] }) {
  const ACCOUNT = "a".repeat(32);
  const state = { tokens: [], made: 0, put: [], secrets: new Map(Object.entries(secrets)), logs: [] };
  const reply = (result, status = 200) => new Response(JSON.stringify({ success: status < 400, result, errors: status < 400 ? [] : [{ code: status, message: "no" }] }), { status });
  const fetch = async (url, { method, headers, body }) => {
    const { pathname, searchParams } = new URL(url);
    const path = pathname.replace("/client/v4", "");
    const bearer = headers.authorization.slice(7);
    if (path === `/accounts/${ACCOUNT}/tokens/verify`) return reply({ status: "active" });
    const worker = path.match(/\/workers\/scripts\/([^/]+)\/secrets$/)?.[1];
    if (worker) {
      if (bearer === "parent") return reply(null, 403);
      if (!(worker in workerSecrets)) return reply(null, 404);
      if (method === "PUT") {
        state.put.push(worker);
        workerSecrets[worker].push(JSON.parse(body).name);
        return reply({});
      }
      return reply(workerSecrets[worker].map((name) => ({ name })));
    }
    if (path === "/zones") return reply(searchParams.get("name") ? [{ id: `z-${searchParams.get("name")}`, account: { id: ACCOUNT } }] : ZONES.map((name) => ({ name })));
    if (path.endsWith("/permission_groups"))
      return reply(["Workers Scripts Write", "Account Settings Read", "Workers Routes Write", "D1 Write"].map((name, i) => ({ id: `g${i}`, name, scopes: ["com.cloudflare.api.account"] })).concat({ id: "gz", name: "Zone Read", scopes: ["com.cloudflare.api.account.zone"] }));
    if (path === `/accounts/${ACCOUNT}/tokens` && method === "POST") {
      const token = { ...JSON.parse(body), id: `t${++state.made}`, value: `SECRET-CF-${state.made}`, status: "active", issued_on: "2026-12-19T00:00:00Z" };
      state.tokens.push(token);
      return reply(token);
    }
    if (path === `/accounts/${ACCOUNT}/tokens`) return reply(state.tokens.map(({ value, ...t }) => t));
    if (method === "DELETE") {
      state.tokens = state.tokens.filter((t) => t.id !== path.split("/").at(-1));
      return reply({});
    }
    return reply(null, 404);
  };
  const repos = Object.keys(files).map((full) => repo(full.split("/")[1], { private: privates.includes(full) }));
  const { runGh: read } = org({ repos, files, search: Object.keys(files) });
  const runGh = async (args, { input } = {}) => {
    if (args[0] === "secret") {
      state.secrets.set(`repos/${args[4]}/actions/secrets/${args[2]}`, input);
      return "";
    }
    const path = args.at(-1);
    if (/\/secrets\/[A-Z_]+$/.test(path)) {
      if (!state.secrets.has(path)) throw Object.assign(new Error("gh"), { stderr: "HTTP 404" });
      return JSON.stringify({ updated_at: "2026-12-19T00:00:00Z" });
    }
    return read(args);
  };
  const config = baseConfig();
  config.targets = [];
  config.githubApps = [];
  delete config.discover.github_app;
  const rotator = createRotator({ config, cf: cloudflare({ token: "parent", fetch }), runGh, accountId: ACCOUNT, now: () => Date.parse("2026-12-19T00:00:00Z"), wait: async () => {}, log: (l) => state.logs.push(l) });
  return { state, run: (o) => rotator.run(o) };
}

test("a discovered repository gets a token, unless it already has one made by hand", async () => {
  const files = {
    "o/fresh": { ".github/workflows/deploy.yml": deploy(), "wrangler.toml": `name = "fresh"` },
    "o/handmade": { ".github/workflows/deploy.yml": deploy(), "wrangler.toml": `name = "handmade"` },
  };
  const w = rotatorWorld({ files, secrets: { "repos/o/handmade/actions/secrets/CLOUDFLARE_API_TOKEN": "by hand", "repos/o/gel/actions/secrets/MCP_KEYS": "x" }, workerSecrets: { old: ["PROBE_KEY"] } });
  await w.run();
  assert.equal(w.state.secrets.get("repos/o/fresh/actions/secrets/CLOUDFLARE_API_TOKEN"), "SECRET-CF-1");
  assert.equal(w.state.secrets.get("repos/o/handmade/actions/secrets/CLOUDFLARE_API_TOKEN"), "by hand");
  assert.match(w.state.logs.join("\n"), /handmade: o\/handmade keeps its own CLOUDFLARE_API_TOKEN/);
});

test("a private repository also gets the account ID, even when it keeps its own token; a public one does not", async () => {
  const toml = (name) => ({ ".github/workflows/deploy.yml": deploy(), "wrangler.toml": `name = "${name}"` });
  const files = { "o/hush": toml("hush"), "o/handmade": toml("handmade"), "o/set": toml("set"), "o/open": toml("open") };
  const at = (name, secret) => `repos/o/${name}/actions/secrets/${secret}`;
  const secrets = { [at("handmade", "CLOUDFLARE_API_TOKEN")]: "by hand", [at("set", "CLOUDFLARE_ACCOUNT_ID")]: "theirs", [at("gel", "MCP_KEYS")]: "x" };
  const w = rotatorWorld({ files, secrets, workerSecrets: { old: ["PROBE_KEY"] }, privates: ["o/hush", "o/handmade", "o/set"] });
  await w.run();
  assert.equal(w.state.secrets.get(at("hush", "CLOUDFLARE_ACCOUNT_ID")), "a".repeat(32));
  assert.equal(w.state.secrets.get(at("handmade", "CLOUDFLARE_ACCOUNT_ID")), "a".repeat(32));
  assert.equal(w.state.secrets.get(at("set", "CLOUDFLARE_ACCOUNT_ID")), "theirs", "one already there is left alone");
  assert.equal(w.state.secrets.has(at("open", "CLOUDFLARE_ACCOUNT_ID")), false, "public repositories have the organization secret");
  assert.ok(!w.state.logs.join("\n").includes("a".repeat(32)));
});

test("a discovered MCP server without its key makes new keys for all; one not deployed yet is left out", async () => {
  const files = {
    "o/mcp": { "wrangler.toml": `name = "mcp"\nroutes = [{ pattern = "mcp.flisk.si", custom_domain = true }]` },
    "o/later": { "wrangler.toml": `name = "later"\nroutes = [{ pattern = "later.flisk.si", custom_domain = true }]` },
  };
  const w = rotatorWorld({ files, secrets: { "repos/o/gel/actions/secrets/MCP_KEYS": "old map" }, workerSecrets: { old: ["PROBE_KEY"], mcp: [] } });
  await w.run();
  const map = JSON.parse(w.state.secrets.get("repos/o/gel/actions/secrets/MCP_KEYS"));
  assert.deepEqual(Object.keys(map), ["https://old.flisk.si/mcp", "https://mcp.flisk.si/mcp"]);
  assert.deepEqual(w.state.put, ["old", "mcp"]);
  const said = w.state.logs.join("\n");
  assert.match(said, /new server: https:\/\/mcp\.flisk\.si\/mcp/);
  assert.match(said, /https:\/\/later\.flisk\.si\/mcp left out: the Worker later is not deployed yet/);
  for (const key of Object.values(map)) assert.ok(!said.includes(key));
  // The next run finds every key in place and changes nothing.
  const before = w.state.secrets.get("repos/o/gel/actions/secrets/MCP_KEYS");
  await w.run();
  assert.equal(w.state.secrets.get("repos/o/gel/actions/secrets/MCP_KEYS"), before);
});

test("targets.json turns discovery on for flisk-sh, trusting the writers of flisk-sh/gel", () => {
  validateConfig(real);
  assert.deepEqual(real.discover, {
    org: "flisk-sh",
    trust_writers_of: "flisk-sh/gel",
    cloudflare_secret: "CLOUDFLARE_API_TOKEN",
    github_app: "gel-app",
    probe_keys: { id: "gel-probe-keys", worker_secret: "GEL_PROBE_KEY" },
  });
  assert.throws(() => validateConfig({ ...real, discover: { ...real.discover, github_app: "nope" } }), /not in githubApps/);
  assert.throws(() => validateConfig({ ...real, discover: { ...real.discover, trust: "x" } }), /unknown field "trust"/);
});

test("a repository that gets the App key in an environment is not added again as a plain copy_to", async () => {
  const { runGh } = org({ repos: [repo("fixer")], files: { "o/fixer": { ".github/workflows/x.yml": "${{ secrets.APP_ID }}" } } });
  const config = baseConfig();
  config.githubApps[0].copy_to.push({ repo: "o/fixer", environment: "release" });
  await discover({ config, runGh, zoneNames: ZONES, log: () => {}, home: "o/secrets" });
  assert.deepEqual(config.githubApps[0].copy_to, ["o/gel", { repo: "o/fixer", environment: "release" }]);
});

test("a Worker in a folder is found through the directory its deploy workflow names", async () => {
  const sub = (dir) => `jobs:\n  deploy:\n    uses: o/.github/.github/workflows/deploy-worker.yml@main\n    with:\n      url: https://sub.flisk.si\n      directory: ${dir}\n    secrets:\n      CLOUDFLARE_API_TOKEN: \${{ secrets.CLOUDFLARE_API_TOKEN }}\n`;
  const files = {
    "o/sub": { ".github/workflows/deploy.yml": sub("services/app/web"), "services/app/web/wrangler.toml": `name = "sub"\nroutes = [{ pattern = "sub.flisk.si", custom_domain = true }]` },
    "o/escape": { ".github/workflows/deploy.yml": sub("../other"), "../other/wrangler.toml": `name = "escape"` },
  };
  const { runGh } = org({ repos: [repo("sub"), repo("escape")], files, writers: { "o/gel": ["admin"] } });
  const logs = [];
  const added = await discover({ config: baseConfig(), runGh, zoneNames: ZONES, log: (l) => logs.push(l), home: "o/secrets" });
  assert.deepEqual(added.targets.map((t) => [t.id, t.repo, t.zones]), [["sub", "o/sub", ["flisk.si"]]]);
  assert.match(logs.join("\n"), /o\/escape reads CLOUDFLARE_API_TOKEN but has no Wrangler config/);
  assert.deepEqual(configDirs(["      directory: ./a/b/ # c", "directory: /abs", "directory: x/../y"]), ["a/b"]);
});

test("the rotator token in rotate.yml may read repository contents, which private repositories need (ADR-0032)", () => {
  const workflow = readFileSync(new URL("../.github/workflows/rotate.yml", import.meta.url), "utf8");
  const step = workflow.split("- name: Token of the flisk-rotator App")[1].split("- name:")[0];
  assert.match(step, /permission-contents: read/);
});
