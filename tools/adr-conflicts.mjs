// Ticks the conflict checklist of the ADR epic (flisk-sh/secrets#22) from merged pull requests, so nobody does it by
// hand. A pull request takes part when its body says `Resolves **C<n>** in #22` (several **C<n>** are allowed on that
// line). The line `Decision: <option> / <who> / <date>` in its body fills the conflict's empty decision field; without
// it, the field says "recommended resolution / <author> / <merge date>". A field already filled is left as it is.
// Runs from .github/workflows/adr-conflicts.yml on every push to main that touches docs/adr/.
// Usage: node tools/adr-conflicts.mjs [--dry-run]   (needs gh at /usr/bin/gh or GH_BIN, and GH_TOKEN; REPO and ISSUE
// default to this epic)
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const BLANK = /Decision: _+ \/ _+ \/ _+/;

// Returns { [n]: { pr, decision } } for every conflict that a merged pull request resolves. The earliest merge wins.
export function resolutions(prs, issue) {
  const out = {};
  const sorted = [...prs].sort((a, b) => String(a.mergedAt).localeCompare(String(b.mergedAt)));
  for (const pr of sorted) {
    const body = pr.body ?? '';
    const line = body.split('\n').find((l) => new RegExp(`^Resolves .*\\bin #${issue}\\b`).test(l.trim()));
    if (!line) continue;
    const decided = body.match(/^Decision: (.+?)\s*$/m)?.[1];
    const decision = decided ?? `recommended resolution / ${pr.author?.login ?? 'unknown'} / ${String(pr.mergedAt).slice(0, 10)}`;
    for (const m of line.matchAll(/\*\*C(\d+)\*\*/g)) {
      if (!out[m[1]]) out[m[1]] = { pr: pr.number, decision };
    }
  }
  return out;
}

// Returns the issue body with each resolved conflict ticked and its empty decision field filled.
export function tick(body, resolved) {
  const lines = body.split('\n');
  let current = null;
  for (let i = 0; i < lines.length; i++) {
    const item = lines[i].match(/^- \[( |x)\] \*\*C(\d+)\./);
    if (item) {
      current = resolved[item[2]] ? item[2] : null;
      if (current) lines[i] = lines[i].replace('- [ ]', '- [x]');
      continue;
    }
    if (/^\S/.test(lines[i]) || /^- \[/.test(lines[i])) current = null; // the item ended
    if (current && BLANK.test(lines[i])) {
      const r = resolved[current];
      lines[i] = lines[i].replace(BLANK, `Decision: ${r.decision} (#${r.pr})`);
      current = null;
    }
  }
  return lines.join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const repo = process.env.REPO || 'flisk-sh/secrets';
  const issue = process.env.ISSUE || '22';
  // An absolute path, so a writable directory early in PATH cannot swap gh out (GH_BIN overrides it off the runner).
  const GH = process.env.GH_BIN || '/usr/bin/gh';
  const gh = (...a) => execFileSync(GH, a, { encoding: 'utf8', maxBuffer: 1 << 26 });
  // The list API, not search: search lags a few seconds behind a merge, and this runs right after one.
  const prs = JSON.parse(gh('pr', 'list', '-R', repo, '--state', 'merged', '--limit', '300', '--json', 'number,body,mergedAt,author'));
  const body = JSON.parse(gh('issue', 'view', issue, '-R', repo, '--json', 'body')).body;
  const resolved = resolutions(prs, issue);
  const next = tick(body, resolved);
  console.log(`resolved by merged pull requests: ${Object.keys(resolved).map((n) => `C${n} (#${resolved[n].pr})`).join(', ') || 'none'}`);
  if (next === body) console.log(`#${issue} is up to date`);
  else if (process.argv.includes('--dry-run')) console.log(next);
  else {
    execFileSync(GH, ['issue', 'edit', issue, '-R', repo, '--body-file', '-'], { input: next });
    console.log(`#${issue} updated`);
  }
}
