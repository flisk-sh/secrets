// Approves organization-secret access by rule, so nobody adds a repository to a secret by hand (rotate.yml, every three hours).
// Organization secrets are limited to selected repositories. A repository is added to one only when all of these hold:
//   - a workflow on its DEFAULT branch reads the secret in an expression (${{ secrets.NAME }}): a branch never counts;
//   - it is public, not a fork and not archived;
//   - everyone who can push to it can also push to discover.trust_writers_of (the trust rule of ADR-0026).
// It only ever adds. Removing access stays a person's decision.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Pure: does this workflow read the secret inside a ${{ }} expression? A comment or a longer name does not count. */
export function reads(workflow, name) {
  const code = workflow.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  const use = new RegExp(`secrets\\.${name}(?![A-Za-z0-9_])`);
  return [...code.matchAll(/\$\{\{([^}]*)\}\}/g)].some((m) => use.test(m[1]));
}

export async function grant({ org, trustRepo, runGh, log }) {
  const json = async (args) => JSON.parse(await runGh(["api", ...args]));
  const all = async (path, key) => (await json(["--paginate", "--slurp", path])).flatMap((page) => (key ? page[key] : page));
  const writers = async (repo) =>
    (await all(`repos/${repo}/collaborators?affiliation=all&per_page=100`)).filter((c) => c.permissions?.push).map((c) => c.login.toLowerCase());
  const trusted = new Set(await writers(trustRepo));
  if (!trusted.size) throw new Error(`nobody can push to ${trustRepo}: refusing to grant anything`);
  const secrets = (await all(`orgs/${org}/actions/secrets?per_page=100`, "secrets")).filter((s) => s.visibility === "selected");
  const repos = (await all(`orgs/${org}/repos?type=public&per_page=100`)).filter((r) => !r.fork && !r.archived && !r.private);
  const workflows = new Map();
  for (const repo of repos) {
    let files = [];
    try { files = await json([`repos/${repo.full_name}/contents/.github/workflows`]); }
    catch (e) {
      const why = String(e.stderr ?? e.message);
      if (/Repository access blocked/.test(why)) log(`grants: ${repo.full_name} is blocked by GitHub: skipped`);
      else if (!/404|Not Found/.test(why)) throw e;
    }
    const texts = [];
    for (const f of files.filter((x) => x.type === "file" && /\.ya?ml$/.test(x.name))) {
      texts.push(Buffer.from((await json([`repos/${repo.full_name}/contents/${f.path}`])).content, "base64").toString("utf8"));
    }
    workflows.set(repo.full_name, texts);
  }
  const added = [];
  for (const { name } of secrets) {
    const have = new Set((await all(`orgs/${org}/actions/secrets/${name}/repositories?per_page=100`, "repositories")).map((r) => r.full_name));
    for (const repo of repos) {
      if (have.has(repo.full_name) || !workflows.get(repo.full_name).some((w) => reads(w, name))) continue;
      const others = (await writers(repo.full_name)).filter((login) => !trusted.has(login));
      if (others.length) { log(`grants: ${repo.full_name} reads ${name} but ${others.length} people can push to it who cannot push to ${trustRepo}: not granted`); continue; }
      await runGh(["api", "-X", "PUT", `orgs/${org}/actions/secrets/${name}/repositories/${repo.id}`]);
      log(`grants: ${repo.full_name} now reads ${name}`);
      added.push([repo.full_name, name]);
    }
  }
  return added;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { discover } = JSON.parse(readFileSync(new URL("./targets.json", import.meta.url), "utf8"));
  const runGh = async (args) => execFileSync("/usr/bin/gh", args, // a fixed path, never one found through PATH
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 26 });
  const added = await grant({ org: discover.org, trustRepo: discover.trust_writers_of, runGh, log: (m) => process.stdout.write(`${m}\n`) });
  process.stdout.write(`grants: ${added.length} added\n`);
}
