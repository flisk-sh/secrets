import { test } from "node:test";
import assert from "node:assert/strict";
import { grant, reads } from "./grants.mjs";

test("reads: only a real expression, never a comment or a longer name", () => {
  assert.equal(reads("env:\n  T: ${{ secrets.NPM_TOKEN }}", "NPM_TOKEN"), true);
  assert.equal(reads("env:\n  T: ${{ secrets.NPM_TOKEN || '' }}", "NPM_TOKEN"), true);
  assert.equal(reads("# T: ${{ secrets.NPM_TOKEN }}", "NPM_TOKEN"), false);
  assert.equal(reads("run: echo secrets.NPM_TOKEN", "NPM_TOKEN"), false);
  assert.equal(reads("T: ${{ secrets.NPM_TOKEN_OLD }}", "NPM_TOKEN"), false);
});

function fake() {
  const puts = [];
  const people = { "o/gel": ["boss"], "o/ours": ["boss"], "o/shared": ["boss", "guest"], "o/has": ["boss"], "o/quiet": ["boss"] };
  const use = "env:\n  T: ${{ secrets.NPM_TOKEN }}";
  const files = { "o/ours": use, "o/shared": use, "o/has": use, "o/quiet": "on: push", "o/fork": use };
  const repo = (n, more = {}) => ({ id: n.length, full_name: `o/${n}`, ...more });
  const runGh = async (args) => {
    if (args.includes("PUT")) { puts.push(args.at(-1)); return ""; }
    const path = args.at(-1);
    const pages = (v) => JSON.stringify([v]);
    let m;
    if ((m = path.match(/^repos\/(o\/\w+)\/collaborators/))) return pages((people[m[1]] ?? []).map((login) => ({ login, permissions: { push: true } })));
    if (path.startsWith("orgs/o/actions/secrets?")) return pages({ secrets: [{ name: "NPM_TOKEN", visibility: "selected" }, { name: "ACCOUNT", visibility: "all" }] });
    if (path.startsWith("orgs/o/repos")) return pages([repo("ours"), repo("shared"), repo("has"), repo("quiet"), repo("blocked"), repo("fork", { fork: true })]);
    if (path.startsWith("orgs/o/actions/secrets/NPM_TOKEN/repositories")) return pages({ repositories: [{ full_name: "o/has" }] });
    if (path.startsWith("repos/o/blocked/contents")) throw Object.assign(new Error("x"), { stderr: "gh: Repository access blocked (HTTP 403)" });
    if ((m = path.match(/^repos\/(o\/\w+)\/contents\/\.github\/workflows$/))) return JSON.stringify([{ type: "file", name: "a.yml", path: ".github/workflows/a.yml" }]);
    if ((m = path.match(/^repos\/(o\/\w+)\/contents\//))) return JSON.stringify({ content: Buffer.from(files[m[1]]).toString("base64") });
    throw new Error(`unexpected ${path}`);
  };
  return { runGh, puts };
}

test("grant adds only a trusted repository that reads the secret and lacks it", async () => {
  const { runGh, puts } = fake();
  const logs = [];
  const added = await grant({ org: "o", trustRepo: "o/gel", runGh, log: (l) => logs.push(l) });
  assert.deepEqual(added, [["o/ours", "NPM_TOKEN"]]);
  assert.deepEqual(puts, ["orgs/o/actions/secrets/NPM_TOKEN/repositories/4"]);
  assert.match(logs.join("\n"), /o\/blocked is blocked by GitHub/);
  assert.match(logs.join("\n"), /o\/shared reads NPM_TOKEN but 1 people/);
});

test("grant refuses when the trust list is empty", async () => {
  const { runGh, puts } = fake();
  await assert.rejects(grant({ org: "o", trustRepo: "o/none", runGh, log() {} }), /refusing/);
  assert.equal(puts.length, 0);
});
