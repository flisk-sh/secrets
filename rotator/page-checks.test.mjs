import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { blocksPath } from "./open-paths.mjs";
import { changedIds } from "./changed-ids.mjs";
import { clauseOf, enforcePageCheck, joined, parted, validatePageChecks } from "./page-checks.mjs";
import { createRotator, validateConfig } from "./rotate.mjs";

const entry = { id: "videos-pages", zone: "flisk.si", host: "videos.flisk.si", pages: ["/watch", "/search/*"], queries: ["q"], join: "Challenge fake" };
const clause = clauseOf(entry);
const old = () => ({ id: "r5", description: "Challenge fake browsers (HTTP/1.1)", action: "managed_challenge", enabled: true, expression: 'a eq "b" or c eq "d"' });
const filler = (n) => Array.from({ length: n }, (_, i) => ({ id: `f${i}`, description: `rule ${i}`, action: "block", enabled: true, expression: "x" }));

// A zone that keeps what it is told, unless `deaf`.
function zoneWith(rules, { deaf = false } = {}) {
  const calls = [], logs = [];
  let dropped = 0;
  const cf = async (path, { method = "GET", as, body } = {}) => {
    assert.equal(as, "tmp", "the parent token never edits firewall rules");
    if (path.endsWith("/entrypoint")) return { result: { id: "rs1", rules: structuredClone(rules) } };
    calls.push({ path, method, body });
    if (deaf) return { result: {} };
    const id = path.split("/rules/")[1];
    if (method === "POST") rules.push({ id: "new", ...body });
    if (method === "PATCH") Object.assign(rules.find((r) => r.id === id), body);
    if (method === "DELETE") rules.splice(rules.findIndex((r) => r.id === id), 1);
    return { result: {} };
  };
  return { rules, calls, logs, dropped: () => dropped, deps: { cf, zone: async () => ({ id: "z1" }), mint: async () => ({ id: "t", value: "tmp" }), drop: async () => { dropped++; }, log: (l) => logs.push(l) } };
}

test("the rule names the pages, leaves known bots and /mcp alone, and takes in what is below a page only when it says so", () => {
  assert.match(clause, /^\(http\.host eq "videos\.flisk\.si" and http\.request\.method eq "GET" and not cf\.client\.bot and \(/);
  assert.ok(clause.includes('(http.request.uri.path eq "/watch" or starts_with(http.request.uri.path, "/search/") or ('));
  assert.equal(blocksPath({ action: "managed_challenge", expression: clause }, ["/mcp"]), false);
});

test("with a free slot it gets its own rule, a second run changes nothing, and turning it off removes it", async () => {
  const z = zoneWith([...filler(3), old()]);
  await enforcePageCheck(entry, z.deps);
  assert.deepEqual(z.calls.map((c) => c.method), ["POST"]);
  await enforcePageCheck(entry, z.deps);
  assert.equal(z.calls.length, 1);
  await enforcePageCheck({ ...entry, enabled: false }, z.deps);
  assert.deepEqual(z.rules.map((r) => r.id), ["f0", "f1", "f2", "r5"]);
  assert.equal(z.dropped(), 3, "each run deletes its token");
});

test("with five rules it joins the existing challenge, and turning it off gives that rule back as it was", async () => {
  const z = zoneWith([...filler(4), old()]);
  await enforcePageCheck(entry, z.deps);
  assert.equal(z.rules[4].expression, `(${old().expression}) or ${clause}`);
  await enforcePageCheck(entry, z.deps);
  assert.equal(z.calls.length, 1);
  await enforcePageCheck({ ...entry, enabled: false }, z.deps);
  assert.deepEqual(z.rules[4], old());
});

test("what a person added to the joined rule since then stays", () => {
  assert.equal(parted(`${joined("a", clause)} or b`, clause), "(a) or b");
  assert.equal(joined(joined("a", clause), clause), joined("a", clause));
});

test("it says so when nothing can be joined, when the rule is too long and when Cloudflare did not keep it", async () => {
  await assert.rejects(enforcePageCheck(entry, zoneWith(filler(5)).deps), /all 5 rules/);
  await assert.rejects(enforcePageCheck(entry, zoneWith([...filler(4), { ...old(), expression: "x".repeat(4000) }]).deps), /over 4096/);
  const deaf = zoneWith(filler(1), { deaf: true });
  await assert.rejects(enforcePageCheck(entry, deaf.deps), /did not keep/);
  assert.equal(deaf.dropped(), 1);
});

test("a dry run changes nothing", async () => {
  const z = zoneWith([...filler(4), old()]);
  await enforcePageCheck(entry, { ...z.deps, dryRun: true });
  assert.equal(z.calls.length, 0);
});

test("entries are validated: never the whole site, /mcp, /api or sign-in", () => {
  const problems = (e) => { const p = []; validatePageChecks([{ ...entry, ...e }], p); return p.length; };
  assert.equal(problems({}), 0);
  for (const pages of [["/"], ["/mcp"], ["/api/search"], ["/auth/x"], ["/watch/"], ["/*"], ["/mcp/*"], ["/api/*"], ["/watch*"], []]) assert.equal(problems({ pages }), 1, String(pages));
  assert.equal(problems({ host: "videos.example.com" }), 1);
  const real = JSON.parse(readFileSync(new URL("./targets.json", import.meta.url), "utf8"));
  validateConfig(real);
  // Film pages stay open to link previews and search engines: only the old addresses are checked.
  assert.deepEqual(real.pageChecks.map((e) => [e.host, e.pages, e.queries]), [["videos.flisk.si", ["/watch"], ["q"]]]);
});

test("a merge that adds a check or turns it off runs it at once", () => {
  assert.deepEqual(changedIds({}, { pageChecks: [entry] }), ["videos-pages"]);
  assert.deepEqual(changedIds({ pageChecks: [entry] }, { pageChecks: [{ ...entry, enabled: false }] }), ["videos-pages"]);
});

test("a run with only its id mints one token for that zone, adds the rule and deletes the token", async () => {
  const account = "a".repeat(32), rules = [], tokens = [], deleted = [];
  const cf = async (path, { method = "GET", as, body } = {}) => {
    if (path.includes("/rulesets/")) {
      assert.equal(as, "tmp");
      if (method === "POST") rules.push({ id: "r1", ...body });
      return { result: { id: "rs1", rules: [...rules] } };
    }
    if (path.startsWith("/zones")) return { result: [{ id: "z1", account: { id: account } }] };
    if (path.includes("/permission_groups")) return { result: [{ id: "g-waf", name: "Zone WAF Write", scopes: ["com.cloudflare.api.account.zone"] }] };
    if (path.endsWith("/tokens") && method === "POST") { tokens.push(body); return { result: { ...body, id: "t1", value: "tmp", status: "active" } }; }
    if (method === "DELETE") { deleted.push(path.split("/").at(-1)); return { result: {} }; }
    return { result: path.includes("/verify") ? { status: "active" } : [] };
  };
  const config = { rotateAfterDays: 60, expiresAfterDays: 90, graceHours: 24, targets: [{ id: "site", enabled: true, repo: "o/site", secret: "CF", permissions: ["Zone WAF Write"], zones: ["flisk.si"] }], pageChecks: [entry] };
  await createRotator({ config, cf, runGh: async () => "", accountId: account, wait: async () => {}, log: () => {} }).run({ only: "videos-pages", force: true });
  assert.equal(tokens.length, 1);
  assert.deepEqual(Object.keys(tokens[0].policies[0].resources), ["com.cloudflare.api.account.zone.z1"]);
  assert.equal(rules[0].description, "Page check: videos-pages");
  assert.deepEqual(deleted, ["t1"]);
});
