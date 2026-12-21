// Tests for mcpProbeKeys (ADR-0025). Run with: node --test rotator/*.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { cloudflare, createRotator, validateConfig } from "./rotate.mjs";

const real = JSON.parse(readFileSync(new URL("targets.json", import.meta.url), "utf8"));
const ACCOUNT = "a".repeat(32);
const entry = (over = {}) => ({
  id: "probe",
  servers: [
    { url: "https://one.example/mcp", worker: "one", worker_secret: "PROBE_KEY" },
    { url: "https://two.example/mcp", worker: "two", worker_secret: "PROBE_KEY" },
  ],
  copy_to: [{ repo: "o/gel", secret: "MCP_KEYS" }],
  ...over,
});

/** Cloudflare (tokens, Worker secrets) and GitHub secrets in memory. */
function world({ probe = entry(), secrets = {}, missingWorker } = {}) {
  const state = { tokens: [], made: 0, workers: new Map(), secrets: new Map(Object.entries(secrets)), logs: [], ghArgs: [] };
  const reply = (result, status = 200) => new Response(JSON.stringify({ success: status < 400, result, errors: status < 400 ? [] : [{ code: status, message: "no" }] }), { status });
  const fetch = async (url, { method, headers, body }) => {
    const path = new URL(url).pathname.replace("/client/v4", "");
    const bearer = headers.authorization.slice(7);
    if (path === `/accounts/${ACCOUNT}/tokens/verify`) return state.tokens.some((t) => t.value === bearer) || bearer === "parent" ? reply({ status: "active" }) : reply(null, 401);
    const worker = path.match(/\/workers\/scripts\/([^/]+)\/secrets$/)?.[1];
    if (worker && method === "PUT") {
      if (bearer === "parent" || worker === missingWorker) return reply(null, 404);
      const { name, text, type } = JSON.parse(body);
      state.workers.set(`${worker}/${name}`, { text, type });
      return reply({});
    }
    if (bearer !== "parent") return reply(null, 403);
    if (path.endsWith("/permission_groups")) return reply([{ id: "g-scripts", name: "Workers Scripts Write", scopes: ["com.cloudflare.api.account"] }]);
    if (path === `/accounts/${ACCOUNT}/tokens` && method === "POST") {
      const token = { ...JSON.parse(body), id: `t${++state.made}`, value: `SECRET-CF-${state.made}`, status: "active" };
      state.tokens.push(token);
      return reply(token);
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
      if (!state.secrets.has(args[1])) throw Object.assign(new Error("gh"), { stderr: "gh: Not Found (HTTP 404)" });
      return "{}";
    }
    const [, , name, , repo] = args;
    state.secrets.set(`repos/${repo}/actions/secrets/${name}`, input);
    return "";
  };
  const config = { rotateAfterDays: 60, expiresAfterDays: 90, graceHours: 24, targets: [], mcpProbeKeys: [probe] };
  const rotator = () => createRotator({ config, cf: cloudflare({ token: "parent", fetch }), runGh, accountId: ACCOUNT, now: () => Date.parse("2026-12-19T00:00:00Z"), wait: async () => {}, log: (line) => state.logs.push(line) });
  const copy = () => state.secrets.get("repos/o/gel/actions/secrets/MCP_KEYS");
  return { state, copy, run: (options) => rotator().run(options) };
}

test("a missing copy makes a new key for every server, sets it in each Worker, and writes one map", async () => {
  const w = world();
  await w.run();
  const map = JSON.parse(w.copy());
  assert.deepEqual(Object.keys(map), ["https://one.example/mcp", "https://two.example/mcp"]);
  for (const key of Object.values(map)) assert.match(key, /^gelp_[0-9a-f]{32}$/);
  assert.notEqual(map["https://one.example/mcp"], map["https://two.example/mcp"], "each server has its own key");
  assert.deepEqual(w.state.workers.get("one/PROBE_KEY"), { text: map["https://one.example/mcp"], type: "secret_text" });
  assert.deepEqual(w.state.workers.get("two/PROBE_KEY"), { text: map["https://two.example/mcp"], type: "secret_text" });
  assert.equal(w.state.tokens.length, 0, "the temporary Cloudflare token is deleted");
  const said = [...w.state.logs, ...w.state.ghArgs].join("\n");
  for (const key of Object.values(map)) assert.ok(!said.includes(key), "no key reaches the log or a command argument");
  assert.doesNotMatch(said, /SECRET-CF/);
});

test("the daily run only checks that the copy exists: no new keys, also not with --force alone", async () => {
  const w = world({ secrets: { "repos/o/gel/actions/secrets/MCP_KEYS": "old" } });
  await w.run();
  await w.run({ force: true });
  await w.run({ only: "probe" });
  assert.equal(w.copy(), "old");
  assert.equal(w.state.workers.size + w.state.made, 0);
  assert.match(w.state.logs.at(-1), /probe: ok, 1 copies exist, 2 servers/);
});

test("--only <id> --force makes new keys for every server, and plan changes nothing", async () => {
  const w = world({ secrets: { "repos/o/gel/actions/secrets/MCP_KEYS": "old" } });
  await w.run({ only: "probe", force: true, dryRun: true });
  assert.equal(w.copy(), "old");
  await w.run({ only: "probe", force: true });
  assert.notEqual(w.copy(), "old");
  assert.equal(w.state.workers.size, 2);
  assert.match(w.state.logs.at(-1), /made new keys \(--force\)/);
});

test("when a Worker cannot take its key, nothing is written to GitHub and the run is red", async () => {
  const w = world({ missingWorker: "two" });
  await assert.rejects(w.run(), /1 of 1 targets failed: probe/);
  assert.equal(w.copy(), undefined, "the copy stays missing, so the next run tries again with new keys");
  assert.equal(w.state.tokens.length, 0);
});

test("targets.json declares gel-probe-keys with its servers and analytics, and bad entries are refused", () => {
  validateConfig(real);
  const [probe] = real.mcpProbeKeys;
  assert.deepEqual(probe, {
    id: "gel-probe-keys",
    servers: [
      { url: "https://analytics.flisk.si/mcp", worker: "analytics", worker_secret: "GEL_PROBE_KEY" },
      { url: "https://fleet.flisk.si/mcp", worker: "fleet", worker_secret: "GEL_PROBE_KEY" },
      { url: "https://connectors.flisk.si/mcp", worker: "flisk-connectors", worker_secret: "GEL_PROBE_KEY" },
    ],
    copy_to: [{ repo: "flisk-sh/gel", secret: "GEL_MCP_KEYS" }],
  });
  const analytics = real.targets.find((t) => t.id === "analytics");
  assert.deepEqual(analytics.zones, ["flisk.si", "flisk.sh"], "wrangler.toml routes flisk.sh/_f/e");
  assert.ok(analytics.permissions.includes("D1 Write"), "deploy.yml runs wrangler d1");
  const bad = (over) => () => validateConfig({ ...real, mcpProbeKeys: [{ ...probe, ...over }] });
  assert.throws(bad({ servers: [] }), /at least one server/);
  assert.throws(bad({ servers: [{ ...probe.servers[0], url: "http://x/mcp" }] }), /https:\/\/host\/path/);
  assert.throws(bad({ servers: [probe.servers[0], probe.servers[0]] }), /url twice/);
  assert.throws(bad({ copy_to: [{ repo: "flisk-sh/gel", secret: "lower" }] }), /CAPITALS/);
  assert.throws(bad({ rotateAfterDays: 30 }), /unknown field "rotateAfterDays"/);
  assert.throws(bad({ id: "analytics" }), /used twice/);
  const schema = JSON.parse(readFileSync(new URL("targets.schema.json", import.meta.url), "utf8"));
  const items = schema.properties.mcpProbeKeys.items;
  assert.deepEqual(Object.keys(probe).sort(), Object.keys(items.properties).sort());
  assert.deepEqual(Object.keys(probe.servers[0]).sort(), Object.keys(items.properties.servers.items.properties).sort());
  assert.deepEqual(Object.keys(probe.copy_to[0]).sort(), Object.keys(items.properties.copy_to.items.properties).sort());
});
