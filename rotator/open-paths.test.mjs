import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { blocksPath, disabledRule, enforceOpenPaths, mayExempt, validateOpenPaths } from "./open-paths.mjs";
import { validateConfig } from "./rotate.mjs";

const citable = { id: "r1", description: "citable GET /mcp block", action: "block", enabled: true, expression: '(http.host eq "citable.flisk.si" and http.request.uri.path eq "/mcp" and http.request.method eq "GET")' };

test("a rule that blocks or challenges a listed path is found; others are not", () => {
  assert.equal(blocksPath(citable, ["/mcp"]), true);
  assert.equal(blocksPath({ ...citable, action: "managed_challenge" }, ["/mcp"]), true);
  assert.equal(blocksPath({ ...citable, expression: 'starts_with(http.request.uri.path, "/mcp/")' }, ["/mcp"]), true);
  assert.equal(blocksPath({ ...citable, enabled: false }, ["/mcp"]), false, "already off");
  assert.equal(blocksPath({ ...citable, action: "skip" }, ["/mcp"]), false, "a skip rule lets requests through");
  assert.equal(blocksPath({ ...citable, action: "log" }, ["/mcp"]), false);
  assert.equal(blocksPath({ ...citable, description: "abuse from one ASN [keep]" }, ["/mcp"]), false, "[keep] is left alone");
  assert.equal(blocksPath({ ...citable, expression: 'http.request.uri.path eq "/mcpx"' }, ["/mcp"]), false, "another path");
  assert.equal(blocksPath({ ...citable, expression: 'http.request.uri.path eq "/admin"' }, ["/mcp"]), false);
});

test("turning a rule off keeps everything else about it", () => {
  assert.deepEqual(disabledRule({ ...citable, ref: "x", action_parameters: { response: { status_code: 403 } } }), {
    action: "block", expression: citable.expression, description: citable.description, enabled: false, ref: "x", action_parameters: { response: { status_code: 403 } },
  });
});

function fakeCf(rules, { noRuleset = false } = {}) {
  const calls = [];
  const cf = async (path, opts = {}) => {
    calls.push({ path, ...opts });
    if (path.endsWith("/entrypoint")) {
      if (noRuleset) throw new Error("Cloudflare GET /zones/z1/rulesets/phases/x/entrypoint answered 404: no");
      return { result: { id: "rs1", rules } };
    }
    if (opts.method === "PATCH") return { result: {} };
    throw new Error(`unexpected ${path}`);
  };
  return { cf, calls };
}
const deps = (cf, extra = {}) => {
  const state = { minted: 0, dropped: 0, logs: [] };
  return { state, opts: { cf, zone: async () => ({ id: "z1" }), mint: async () => { state.minted++; return { id: "t1", value: "tmp" }; }, drop: async () => { state.dropped++; }, log: (l) => state.logs.push(l), ...extra } };
};
const entry = { id: "mcp-open", zones: ["flisk.si"], paths: ["/mcp"] };

test("the citable rule is turned off with the temporary token, which is then deleted", async () => {
  const other = { id: "r2", description: "admin", action: "block", enabled: true, expression: 'http.request.uri.path eq "/admin"' };
  const f = fakeCf([citable, other]);
  const { state, opts } = deps(f.cf);
  const changed = await enforceOpenPaths(entry, opts);
  assert.deepEqual(changed, ['flisk.si: "citable GET /mcp block" (block)']);
  const patch = f.calls.find((c) => c.method === "PATCH");
  assert.equal(patch.path, "/zones/z1/rulesets/rs1/rules/r1");
  assert.equal(patch.as, "tmp", "the parent token never edits firewall rules");
  assert.equal(patch.body.enabled, false);
  assert.equal(f.calls.filter((c) => c.method === "PATCH").length, 1, "the /admin rule is not touched");
  assert.deepEqual([state.minted, state.dropped], [1, 1]);
});

test("a dry run changes nothing; a zone without custom rules is fine; the token goes even on an error", async () => {
  const f = fakeCf([citable]);
  const d = deps(f.cf, { dryRun: true });
  assert.equal((await enforceOpenPaths(entry, d.opts)).length, 1);
  assert.equal(f.calls.some((c) => c.method === "PATCH"), false);

  const n = deps(fakeCf([], { noRuleset: true }).cf);
  assert.deepEqual(await enforceOpenPaths(entry, n.opts), []);

  const broken = deps(async () => { throw new Error("answered 403: no WAF permission"); });
  await assert.rejects(enforceOpenPaths(entry, broken.opts), /403/);
  assert.equal(broken.state.dropped, 1);
});

test("openPaths entries are validated, and the real file keeps /mcp open on flisk.si", () => {
  const problems = [];
  validateOpenPaths([{ id: "A", zones: [], paths: ["mcp"], extra: 1 }], problems);
  assert.equal(problems.length, 4);
  const real = JSON.parse(readFileSync(new URL("targets.json", import.meta.url), "utf8"));
  validateConfig(real);
  assert.deepEqual(real.openPaths[0].paths, ["/mcp"]);
  assert.deepEqual(real.openPaths[0].zones, ["flisk.si"]);
});

test("a rule that exempts the path is never turned off", () => {
  const exempt = { id: "b", description: "Challenge bots", action: "managed_challenge", enabled: true, expression: '(cf.client.bot) and not starts_with(http.request.uri.path, "/mcp")' };
  assert.equal(blocksPath(exempt, ["/mcp"]), false);
  assert.equal(blocksPath({ ...exempt, expression: '(http.request.uri.path ne "/mcp" and http.request.version eq "HTTP/1.1")' }, ["/mcp"]), false);
  assert.equal(blocksPath({ ...exempt, expression: '!(http.request.uri.path in {"/mcp"})' }, ["/mcp"]), false);
  assert.equal(mayExempt('http.request.uri.path eq "/mcp"'), false);
  assert.equal(blocksPath(citable, ["/mcp"]), true, "the citable rule is still found");
});

test("a rule in restore is turned on again once and marked [keep], and is then left alone", async () => {
  const bots = { id: "b", description: "Challenge bots on tools.flisk.si (botnet flood, 2026-12-04)", action: "managed_challenge", enabled: false, expression: '(cf.client.bot and http.request.uri.path eq "/mcp")' };
  const D = bots.description;
  const f = fakeCf([{ ...bots }]);
  const { opts } = deps(f.cf);
  const e = { ...entry, restore: [D] };
  await enforceOpenPaths(e, opts);
  const patches = f.calls.filter((c) => c.method === "PATCH");
  assert.equal(patches.length, 1, "turned on, and not turned off again in the same run");
  assert.equal(patches[0].body.enabled, true);
  assert.equal(patches[0].body.description, `${D} [keep]`);
  const again = fakeCf([{ ...bots, enabled: true, description: `${D} [keep]` }]);
  await enforceOpenPaths(e, deps(again.cf).opts);
  assert.equal(again.calls.some((c) => c.method === "PATCH"), false);
});
