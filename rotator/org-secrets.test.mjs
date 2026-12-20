import assert from "node:assert/strict";
import { test } from "node:test";
import { grantOrgSecrets } from "./org-secrets.mjs";

const user = (login) => ({ login, permissions: { push: true } });

function fake({ workflow = "x: ${{ secrets.NPM_TOKEN }}", writers = ["admin"], selected = [], secrets = ["NPM_TOKEN"], visibility = "selected" } = {}) {
  const puts = [];
  const runGh = async (args) => {
    if (args[1] === "-X") {
      puts.push(args[3]);
      return "";
    }
    const path = args.at(-1).replace(/[?&]per_page=.*$/, "");
    if (args[1] === "-H") return workflow;
    if (path === "orgs/o/actions/secrets") return JSON.stringify({ secrets: secrets.map((name) => ({ name, visibility })) });
    if (/actions\/secrets\/\w+\/repositories$/.test(path)) return JSON.stringify({ repositories: selected.map((id) => ({ id })) });
    if (path.startsWith("orgs/o/repos")) return JSON.stringify([{ id: 7, full_name: "o/app" }]);
    if (path.startsWith("repos/o/trust/collaborators")) return JSON.stringify([user("admin")]);
    if (path.startsWith("repos/o/app/collaborators")) return JSON.stringify(writers.map(user));
    if (path === "repos/o/app/contents/.github/workflows") return JSON.stringify([{ name: "a.yml", path: ".github/workflows/a.yml" }]);
    throw new Error(`unexpected ${path}`);
  };
  return { puts, run: (extra) => grantOrgSecrets({ org: "o", trustRepo: "o/trust", runGh, log: () => {}, ...extra }) };
}

test("adds a trusted repository that reads the secret", async () => {
  const f = fake();
  await f.run();
  assert.deepEqual(f.puts, ["orgs/o/actions/secrets/NPM_TOKEN/repositories/7"]);
});

test("refuses a repository others can push to", async () => {
  const f = fake({ writers: ["admin", "reviewer"] });
  assert.equal((await f.run()).refused.length, 1);
  assert.deepEqual(f.puts, []);
});

test("never grants the tokens a person has to grant", async () => {
  const f = fake({ secrets: ["ADMIN_TOKEN", "RELEASE_PAT"], workflow: "${{ secrets.ADMIN_TOKEN }} ${{ secrets.RELEASE_PAT }}" });
  await f.run();
  assert.deepEqual(f.puts, []);
});

test("ignores comments, longer names, repositories that have it and secrets open to all", async () => {
  for (const options of [{ workflow: "  # secrets.NPM_TOKEN" }, { workflow: "secrets.NPM_TOKEN_OLD" }, { selected: [7] }, { visibility: "all" }]) {
    const f = fake(options);
    await f.run();
    assert.deepEqual(f.puts, []);
  }
});

test("a dry run changes nothing", async () => {
  const f = fake();
  assert.equal((await f.run({ dryRun: true })).granted.length, 1);
  assert.deepEqual(f.puts, []);
});
