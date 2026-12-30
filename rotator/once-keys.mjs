// Makes a random secret that one Worker uses to encrypt what it saves (`onceKeys` in targets.json, ADR-0045). It is made only when
// the Worker does not have it, and never replaced, not even with --force: a new one would make everything saved unreadable.
import { randomBytes } from "node:crypto";

/** Returns true when it made the secret. `secrets.list` fails for a Worker that does not exist, so that is an error, not a new key. */
export async function makeOnce(entry, { secrets, dryRun = false, log = console.log }) {
  if ((await secrets.list(entry.worker)).includes(entry.secret)) {
    log(`${entry.id}: ok, ${entry.worker} has ${entry.secret}`);
    return false;
  }
  if (!dryRun) await secrets.set(entry.worker, entry.secret, randomBytes(32).toString("base64url"));
  log(`${entry.id}: ${dryRun ? "would make" : "made"} ${entry.secret} in ${entry.worker}`);
  return true;
}

export function validateOnceKeys(list, { problems, ids, unknown }) {
  if (!Array.isArray(list)) { problems.push("onceKeys must be a list"); return; }
  const places = new Set();
  for (const e of list) {
    unknown(e, ["id", "worker", "secret"], `"${e.id}"`);
    if (!/^[a-z0-9-]+$/.test(e.id ?? "")) problems.push(`once key id "${e.id}" must be lowercase letters, digits and dashes`);
    if (ids.has(e.id)) problems.push(`id "${e.id}" is used twice`);
    ids.add(e.id);
    if (!/^[a-z0-9-]+$/.test(e.worker ?? "")) problems.push(`"${e.id}" needs worker as a Worker's name`);
    if (!/^[A-Z][A-Z0-9_]*$/.test(e.secret ?? "")) problems.push(`"${e.id}" needs secret in CAPITALS`);
    if (places.has(`${e.worker} ${e.secret}`)) problems.push(`"${e.id}" writes the same secret twice`);
    places.add(`${e.worker} ${e.secret}`);
  }
}
