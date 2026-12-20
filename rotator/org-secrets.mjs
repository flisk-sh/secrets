// Gives an organization secret to a repository whose workflows read it, so nobody has to add it by hand (ADR-0030).
// It only ever adds one repository to a "selected" secret: it cannot read a value, remove a repository or widen a
// secret's visibility. The rule is discovery's: everyone who can push to the repository can push to trust_writers_of.
//
//   GH_TOKEN=<flisk-rotator token with organization secrets> node rotator/org-secrets.mjs [--dry-run]

import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { reader } from "./discover.mjs";
import { gh } from "./rotate.mjs";

/** Tokens that can change the organization or publish a release. A person adds those, never this job. */
export const NEVER = ["ADMIN_TOKEN", "RELEASE_PAT"];

const reads = (workflows, name) => {
  const pattern = new RegExp(`secrets\\.${name}\\b`);
  return workflows.some((text) => text.split("\n").some((line) => !/^\s*#/.test(line) && pattern.test(line)));
};

export async function grantOrgSecrets({ org, trustRepo, runGh, log = console.log, dryRun = false }) {
  const { notFound, json, raw, all, writers } = reader(runGh);

  const secrets = (await all(`orgs/${org}/actions/secrets`, (page) => page.secrets)).filter((s) => s.visibility === "selected" && !NEVER.includes(s.name));
  const has = new Map();
  for (const { name } of secrets) {
    has.set(name, new Set((await all(`orgs/${org}/actions/secrets/${name}/repositories`, (page) => page.repositories)).map((r) => r.id)));
  }
  // Only public repositories: this organization's plan gives private ones no organization secret.
  const repos = (await all(`orgs/${org}/repos?type=public`)).filter((r) => !r.archived && !r.private && !r.fork);

  const trusted = await writers(trustRepo);
  const granted = [];
  const refused = [];
  const visit = async (repo) => {
    let workflows;
    try {
      const listing = await json(`repos/${repo.full_name}/contents/.github/workflows`);
      workflows = await Promise.all(
        listing.filter((f) => /\.ya?ml$/.test(f.name)).map((f) => raw(`repos/${repo.full_name}/contents/${f.path}`)),
      );
    } catch (error) {
      if (!notFound(error)) log(`grant: ${repo.full_name} not read: ${error.message.split("\n")[0]}`);
      return;
    }
    const missing = secrets.map((s) => s.name).filter((name) => !has.get(name).has(repo.id) && reads(workflows.filter(Boolean), name));
    if (!missing.length) return;
    const others = [...(await writers(repo.full_name))].filter((login) => !trusted.has(login));
    if (others.length) {
      refused.push(...missing.map((name) => `${name} ${repo.full_name}`));
      log(`::warning::grant: ${repo.full_name} reads ${missing.join(", ")} but ${others.length} people can push to it who cannot push to ${trustRepo}; not granted.`);
      return;
    }
    for (const name of missing) {
      if (!dryRun) await runGh(["api", "-X", "PUT", `orgs/${org}/actions/secrets/${name}/repositories/${repo.id}`]);
      granted.push(`${name} ${repo.full_name}`);
      log(`grant: ${dryRun ? "would give" : "gave"} ${name} to ${repo.full_name}`);
    }
  };
  // Eight repositories at a time: one by one takes many minutes.
  const queue = [...repos];
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (queue.length) await visit(queue.shift());
  }));
  log(`grant: ${repos.length} repositories read; ${granted.length} granted, ${refused.length} refused`);
  return { granted, refused };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = JSON.parse(await readFile(new URL("./targets.json", import.meta.url), "utf8"));
  await grantOrgSecrets({ org: config.discover.org, trustRepo: config.discover.trust_writers_of, runGh: gh, dryRun: process.argv.includes("--dry-run") });
}
