// Copies an organization secret into one environment of a repository that people outside the maintainers can write to
// (`secretCopies` in targets.json, ADR-0040). grants.mjs refuses such a repository, because an organization secret can be
// read from any branch there. An environment that only the default branch can use keeps it from them; lock.mjs makes and
// limits that environment, and the default branch, before this runs. The value goes to `gh` on stdin and is never printed.
import { unsafeToStore } from "./lock.mjs";

const NAME = /^[A-Z][A-Z0-9_]*$/;

/**
 * One secretCopies entry. It is written on every run, not only when missing: GitHub never shows a stored value, so this
 * is how a replaced organization secret reaches the copy. Returns the places written.
 */
export async function copySecret(entry, { value, runGh, trustWritersOf, log = console.log, dryRun = false }) {
  const done = [];
  for (const { repo, environment } of entry.copy_to) {
    const unsafe = await unsafeToStore({ runGh, target: { repo, environment }, trustWritersOf });
    if (unsafe) throw new Error(`${entry.from} is not copied to the environment ${environment} of ${repo}: ${unsafe}`);
    if (!dryRun) await runGh(["secret", "set", entry.from, "--repo", repo, "--env", environment], { input: value });
    log(`${entry.id}: ${dryRun ? "would copy" : "copied"} ${entry.from} to ${repo} (environment ${environment})`);
    done.push(`${repo} ${environment}`);
  }
  return done;
}

/** The environments of a repository that hold a copy, for lock.mjs. */
export const copyEnvironments = (config, repo) =>
  (config.secretCopies ?? []).flatMap((e) => e.copy_to).filter((c) => c.repo.toLowerCase() === repo.toLowerCase()).map((c) => c.environment);

export function validateSecretCopies(list, { problems, ids, unknown, trusted }) {
  if (!Array.isArray(list)) { problems.push("secretCopies must be a list"); return; }
  if (list.length && !trusted) problems.push("secretCopies needs discover.trust_writers_of, to know who the maintainers are");
  const places = new Set();
  for (const e of list) {
    unknown(e, ["id", "from", "copy_to"], `"${e.id}"`);
    if (!/^[a-z0-9-]+$/.test(e.id ?? "")) problems.push(`secret copy id "${e.id}" must be lowercase letters, digits and dashes`);
    if (ids.has(e.id)) problems.push(`id "${e.id}" is used twice`);
    ids.add(e.id);
    if (!NAME.test(e.from ?? "")) problems.push(`"${e.id}" needs from in CAPITALS`);
    if (!Array.isArray(e.copy_to) || !e.copy_to.length) { problems.push(`"${e.id}" needs copy_to as a list of { repo, environment }`); continue; }
    for (const c of e.copy_to) {
      unknown(c, ["repo", "environment"], `a copy_to of "${e.id}"`);
      if (!/^[\w.-]+\/[\w.-]+$/.test(c.repo ?? "")) problems.push(`"${e.id}" needs each copy_to repo as owner/name`);
      // Never a repository secret: any branch could read that.
      if (!/^[\w.-]+( [\w.-]+)*$/.test(c.environment ?? "")) problems.push(`"${e.id}" needs an environment in each copy_to`);
      const place = `${c.repo} ${c.environment} ${e.from}`;
      if (places.has(place)) problems.push(`"${e.id}" writes the same secret twice`);
      places.add(place);
    }
  }
}
