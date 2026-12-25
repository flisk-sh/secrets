import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decide, quiet, readUsage, runBrakes, validateBrakes } from "./brake.mjs";
import { blocksPath } from "./open-paths.mjs";
import { clauseOf } from "./page-checks.mjs";

const brake = { id: "videos-brake", worker: "flisk-videos", zone: "flisk.si", host: "videos.flisk.si", pages: ["/watch/archive/*"], join: "Challenge" };
const WEEK = [900, 1000, 1100, 1000, 950, 40000, 59000]; // two scraper days in it

function world(rules = []) {
  const minted = [], logs = [];
  let dropped = 0, sent = 0;
  const cf = async (path, { method = "GET", as, body } = {}) => {
    assert.equal(as, "tmp", "the parent token never edits firewall rules");
    if (method !== "GET") sent++;
    const id = path.split("/rules/")[1];
    if (method === "POST") rules.push({ id: "new", ...body });
    if (method === "DELETE") rules.splice(rules.findIndex((r) => r.id === id), 1);
    return { result: { id: "rs", rules: structuredClone(rules) } };
  };
  const deps = (today, hour = 2000) => ({
    cf, zone: async () => ({ id: "z1" }), drop: async () => { dropped++; }, log: (l) => logs.push(l),
    mint: async (permissions, zones) => { minted.push({ permissions, zones }); return { id: "t", value: "tmp" }; },
    usage: async () => ({ "flisk-videos": { today, hour, before: WEEK } }),
  });
  return { rules, minted, logs, deps, sent: () => sent, dropped: () => dropped };
}

test("the line is 5,000 requests and three quiet days, and days with a scraper do not raise it", () => {
  assert.equal(quiet(WEEK), 950);
  const hour = 2000;
  assert.equal(decide({ today: 4999, before: WEEK, hour }), "off");
  assert.equal(decide({ today: 5000, before: WEEK, hour }), "on");
  assert.equal(decide({ today: 5000, before: [2000, 2000, 2000], hour }), "off", "a Worker that is always busy");
  assert.equal(decide({ today: 6000, before: [], hour }), "on");
});

test("it turns the check on past the line, leaves it on, and takes it away on the new day", async () => {
  const w = world();
  await runBrakes([brake], w.deps(4000));
  assert.equal(w.sent(), 0);
  await runBrakes([brake], w.deps(5200));
  assert.deepEqual(w.rules.map((r) => [r.description, r.action, r.enabled]), [["Page check: videos-brake", "managed_challenge", true]]);
  await runBrakes([brake], w.deps(5400, 3)); // quiet, because the check works
  assert.equal(w.sent(), 1);
  assert.equal(w.rules.length, 1);
  await runBrakes([brake], w.deps(12));
  assert.deepEqual(w.rules, []);
  assert.equal(w.dropped(), 4, "each run deletes its token");
  assert.deepEqual(w.minted[0], { permissions: ["Account Analytics Read", "Zone WAF Write"], zones: ["flisk.si"] });
});

test("a jump that is over puts no check in front of people", async () => {
  const w = world();
  await runBrakes([brake], w.deps(67000, 12));
  assert.equal(w.sent(), 0);
});

test("enabled false takes the check away also while the Worker is over the line", async () => {
  const w = world();
  await runBrakes([brake], w.deps(9000));
  await runBrakes([{ ...brake, enabled: false }], w.deps(9000));
  assert.deepEqual(w.rules, []);
});

test("report mode changes nothing and asks for no right to edit rules", async () => {
  const w = world();
  await runBrakes([{ ...brake, report: true }], w.deps(9000));
  assert.equal(w.sent(), 0);
  assert.deepEqual(w.minted, [{ permissions: ["Account Analytics Read"], zones: [] }]);
  assert.match(w.logs[0], /would be on/);
});

test("without numbers nothing changes, and the token is deleted", async () => {
  const w = world();
  await assert.rejects(runBrakes([brake], { ...w.deps(0), usage: async () => { throw new Error("no numbers"); } }), /no numbers/);
  assert.equal(w.sent(), 0);
  assert.equal(w.dropped(), 1);
});

test("the counts are of UTC days, and an error never shows the account", async () => {
  const asked = [];
  const fetch = async (_url, { body }) => {
    const { variables: v } = JSON.parse(body);
    asked.push(`${v.from} ${v.to}`);
    return Response.json({ data: { viewer: { accounts: [{ r: [{ sum: { requests: 7 }, dimensions: { scriptName: "a" } }, { sum: { requests: 3 }, dimensions: { scriptName: "a" } }] }] } } });
  };
  const args = { token: "t", account: "ACCOUNT", workers: ["a", "b"], now: Date.parse("2026-12-26T00:20:00Z") };
  const got = await readUsage({ ...args, fetch });
  assert.deepEqual(got.b, { today: 0, hour: 0, before: Array(7).fill(0) });
  assert.equal(got.a.today, 10);
  assert.equal(asked[0], "2026-12-26T00:00:00.000Z 2026-12-26T00:20:00.000Z");
  assert.equal(asked[8], "2026-12-19T00:00:00.000Z 2026-12-20T00:00:00.000Z");
  await assert.rejects(readUsage({ ...args, fetch: async () => Response.json({ errors: [{ message: "ACCOUNT refused" }] }) }), (e) => !e.message.includes("ACCOUNT"));
});

test("the entries in targets.json: valid, and never /mcp, the hand-picked films or the API", () => {
  const { brakes, pageChecks } = JSON.parse(readFileSync(new URL("./targets.json", import.meta.url), "utf8"));
  const problems = [];
  validateBrakes(brakes, problems, pageChecks);
  assert.deepEqual(problems, []);
  for (const b of brakes) {
    const expression = clauseOf(b);
    for (const p of ["/mcp", "/api/search"]) assert.equal(blocksPath({ action: "managed_challenge", expression }, [p]), false);
    assert.ok(!expression.includes("vimeo") && !b.pages.includes("/watch/*"));
  }
  validateBrakes([{ ...brake, worker: undefined }, { ...brake, id: "x", pages: ["/mcp"] }], problems, []);
  assert.equal(problems.length, 2);
});
