import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { changedIds } from "./changed-ids.mjs";
import { lock } from "./lock.mjs";
import { createRotator, validateConfig } from "./rotate.mjs";
import { copyEnvironments, copySecret } from "./secret-copies.mjs";

const entry = { id: "npm", from: "NPM_TOKEN", copy_to: [{ repo: "o/tool", environment: "npm" }] };
const base = { rotateAfterDays: 60, expiresAfterDays: 90, graceHours: 24, targets: [], discover: { org: "o", trust_writers_of: "o/gel", cloudflare_secret: "CF" } };
const VALUE = "npm_SECRET-VALUE";
const notFound = () => Object.assign(new Error("gh"), { stderr: "gh: Not Found (HTTP 404)" });
const person = (login) => ({ login, permissions: { push: true, admin: login === "owner" } });

/** o/tool, which a guest can write to. Its environment runs on `policies`, or does not exist when that is null. */
function world(policies) {
  const state = { sets: [], logs: [], writes: [] };
  const read = (path) => {
    const url = path.replace(/[?&]per_page=\d+&page=\d+$/, "");
    if (url.startsWith("orgs/o/repos")) return [{ full_name: "o/tool", default_branch: "main" }];
    if (url.startsWith("repos/o/gel/collaborators")) return [person("owner")];
    if (url.startsWith("repos/o/tool/collaborators")) return [person("owner"), person("guest")];
    if (url === "repos/o/tool") return { default_branch: "main" };
    if (url === "repos/o/tool/actions/secrets") return { secrets: [] };
    if (url === "repos/o/tool/environments") return { environments: policies ? [{ name: "npm" }] : [] };
    if (url === "repos/o/tool/environments/npm/secrets") return { secrets: [] };
    if (url === "repos/o/tool/environments/npm" && policies) return { deployment_branch_policy: { custom_branch_policies: true } };
    if (url === "repos/o/tool/environments/npm/deployment-branch-policies" && policies) return { branch_policies: policies };
    if (url.startsWith("repos/o/tool/rules/branches/")) return [{ type: "creation" }, { type: "update" }];
    if (url === "repos/o/tool/branches/main/protection/restrictions") return { users: [{ login: "owner" }], apps: [{ slug: "flisk-gel" }], teams: [] };
    if (url === "apps/flisk-gel") return { id: 1, node_id: "APP" };
    throw notFound();
  };
  const runGh = async (args, { input } = {}) => {
    if (args[0] === "secret") { state.sets.push([args.join(" "), input]); return ""; }
    if (args.includes("-X")) {
      const [method, path] = args.slice(args.indexOf("-X") + 1);
      state.writes.push(`${method} ${path}`);
      policies ??= [];
      if (method === "POST") policies.push({ id: 1, ...JSON.parse(input) });
      return "{}";
    }
    return JSON.stringify(read(args.at(-1)));
  };
  return { state, runGh, log: (line) => state.logs.push(line) };
}
const main = [{ name: "main", type: "branch" }];

test("it is copied to the environment, on stdin, and the value is in no argument or log line", async () => {
  const w = world(main);
  await copySecret(entry, { value: VALUE, trustWritersOf: "o/gel", ...w });
  assert.deepEqual(w.state.sets, [["secret set NPM_TOKEN --repo o/tool --env npm", VALUE]]);
  assert.doesNotMatch(w.state.logs.join("\n"), /SECRET-VALUE/);
  const dry = world(main);
  await copySecret(entry, { value: VALUE, trustWritersOf: "o/gel", dryRun: true, ...dry });
  assert.deepEqual(dry.state.sets, []);
});

test("it is not copied to an environment that is missing or that another branch or a tag can use", async () => {
  for (const policies of [null, [], [...main, { name: "feature", type: "branch" }], [{ name: "main", type: "tag" }]]) {
    const w = world(policies);
    await assert.rejects(copySecret(entry, { value: VALUE, trustWritersOf: "o/gel", ...w }), /not copied to the environment npm of o\/tool: .*not limited to main/);
    assert.deepEqual(w.state.sets, []);
  }
});

test("the lock step makes the environment and limits it to the default branch, though no workflow reads the deploy token", async () => {
  const w = world(null);
  const { open, locked } = await lock({ config: { ...base, secretCopies: [entry] }, admin: w.runGh, home: "o/secrets", ...w });
  assert.deepEqual(open, []);
  assert.deepEqual(locked, ["o/tool"]);
  assert.deepEqual(w.state.writes, ["PUT repos/o/tool/environments/npm", "POST repos/o/tool/environments/npm/deployment-branch-policies"]);
  await copySecret(entry, { value: VALUE, trustWritersOf: "o/gel", ...w });
  assert.equal(w.state.sets.length, 1);
  assert.deepEqual(copyEnvironments({ secretCopies: [entry] }, "O/Tool"), ["npm"]);
  assert.deepEqual(copyEnvironments({}, "o/tool"), []);
});

test("a run copies it, and only warns while this repository cannot read the organization secret yet", async () => {
  const run = async (githubTokens, policies = [...main]) => {
    const w = world(policies);
    const config = { ...base, secretCopies: [entry] };
    const rotator = createRotator({ config, cf: async () => ({ result: [] }), runGh: w.runGh, accountId: "a", githubTokens, log: w.log });
    return { ...w.state, result: await rotator.run({ only: "npm", force: true }).then(() => "ok", (e) => e.message) };
  };
  const good = await run({ NPM_TOKEN: VALUE });
  assert.equal(good.result, "ok");
  assert.equal(good.sets.length, 1);
  const waiting = await run({});
  assert.equal(waiting.result, "ok");
  assert.match(waiting.logs.join("\n"), /::warning::npm: NPM_TOKEN is not readable here yet/);
  const open = await run({ NPM_TOKEN: VALUE }, []);
  assert.match(open.result, /failed: npm/);
  assert.deepEqual(open.sets, []);
});

test("entries are validated, a merge runs a new one, and rotate.yml passes every secret the real file copies", () => {
  const check = (change, rest = {}) => () => validateConfig({ ...base, secretCopies: [{ ...entry, ...change }], ...rest });
  assert.doesNotThrow(check({}));
  assert.throws(check({ copy_to: [{ repo: "o/tool" }] }), /needs an environment/);
  assert.throws(check({ copy_to: [{ ...entry.copy_to[0], branches: ["x"] }] }), /unknown field "branches"/);
  assert.throws(check({ copy_to: [] }), /needs copy_to/);
  assert.throws(check({ copy_to: [entry.copy_to[0], entry.copy_to[0]] }), /same secret twice/);
  assert.throws(check({ from: "npm" }), /CAPITALS/);
  assert.throws(check({}, { discover: undefined }), /trust_writers_of/);
  assert.deepEqual(changedIds({}, { secretCopies: [entry] }), ["npm"]);
  const real = JSON.parse(readFileSync(new URL("./targets.json", import.meta.url), "utf8"));
  const workflow = readFileSync(new URL("../.github/workflows/rotate.yml", import.meta.url), "utf8");
  for (const { from } of real.secretCopies) assert.ok(workflow.includes(`${from}: \${{ secrets.${from} }}`), `rotate.yml does not pass ${from}`);
});
