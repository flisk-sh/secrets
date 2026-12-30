// Prints the ids of the entries in targets.json that a merge added or changed, one per line, so rotate.yml can run
// each of them at once (with --force) instead of waiting until it is due. Removed entries are left out: there is
// nothing to make for them. Usage: node rotator/changed-ids.mjs <before.json> <after.json>
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const LISTS = ['targets', 'githubTokens', 'githubApps', 'workerApps', 'mcpProbeKeys', 'serviceKeys', 'providerKeys', 'secretCopies', 'onceKeys', 'pageChecks', 'dnsRecords', 'zoneSettings', 'mailForwards'];

export function changedIds(before, after) {
  const old = new Map();
  for (const list of LISTS) for (const e of before?.[list] ?? []) old.set(`${list}/${e.id}`, JSON.stringify(e));
  const out = [];
  for (const list of LISTS) {
    for (const e of after?.[list] ?? []) {
      if (e.enabled === false && list !== 'pageChecks') continue; // a check that is turned off has a rule to remove
      if (old.get(`${list}/${e.id}`) !== JSON.stringify(e)) out.push(e.id);
    }
  }
  return [...new Set(out)];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const read = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return {}; } };
  const ids = changedIds(read(process.argv[2]), read(process.argv[3]));
  if (ids.length) console.log(ids.join('\n'));
}
