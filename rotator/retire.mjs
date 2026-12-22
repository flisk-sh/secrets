#!/usr/bin/env node
// Deletes a hand-made secret once the App that replaced it has run cleanly for a while (the `retire` list in
// targets.json, ADR-0027). No person has to remember to clean up: a secret goes when
//   1. the secret that replaces it (an App's id, `replaced_by`) was written at least `days` days ago, and
//   2. every completed rotate.yml run in those `days` days succeeded, and there was at least one.
// A secret that is already gone is logged and skipped. Deleting a GitHub secret does not revoke the token behind it:
// that token expires on its own. Values are never read or logged; only names and dates are.
//
//   node rotator/retire.mjs [--dry-run]     reads targets.json; needs GH_TOKEN (secrets: write) and RUNS_TOKEN (actions: read)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DAY = 86_400_000;
const KEYS = ["id", "secret", "repo", "environment", "replaced_by", "days"];
const REPLACED_KEYS = ["secret", "repo", "environment"];
const NAME = /^[A-Z][A-Z0-9_]*$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;

/** Pure: the problems with a `retire` list, as sentences. Empty when it is fine. */
export function validateRetire(list) {
  const problems = [];
  if (list === undefined) return problems;
  if (!Array.isArray(list)) return ["retire must be a list"];
  const ids = new Set();
  for (const r of list) {
    for (const k of Object.keys(r ?? {})) if (!KEYS.includes(k)) problems.push(`retire "${r?.id}": unknown key "${k}"`);
    if (!/^[a-z0-9-]+$/.test(r?.id ?? "")) problems.push(`retire: id "${r?.id}" must be lowercase letters, digits and dashes`);
    else if (ids.has(r.id)) problems.push(`retire: id "${r.id}" is listed twice`);
    ids.add(r?.id);
    if (!NAME.test(r?.secret ?? "")) problems.push(`retire "${r?.id}": secret must be an UPPER_CASE name`);
    if (!REPO.test(r?.repo ?? "")) problems.push(`retire "${r?.id}": repo must be owner/name`);
    if (r?.environment !== undefined && !/^[\w.-]+$/.test(r.environment)) problems.push(`retire "${r?.id}": environment must be a name`);
    if (!Number.isInteger(r?.days) || r.days < 1) problems.push(`retire "${r?.id}": days must be a whole number of at least 1`);
    const b = r?.replaced_by;
    if (!b || typeof b !== "object") { problems.push(`retire "${r?.id}": replaced_by must name the secret that replaces it`); continue; }
    for (const k of Object.keys(b)) if (!REPLACED_KEYS.includes(k)) problems.push(`retire "${r?.id}": unknown key "replaced_by.${k}"`);
    if (!NAME.test(b.secret ?? "")) problems.push(`retire "${r?.id}": replaced_by.secret must be an UPPER_CASE name`);
    if (!REPO.test(b.repo ?? "")) problems.push(`retire "${r?.id}": replaced_by.repo must be owner/name`);
    if (b.secret === r?.secret && b.repo === r?.repo && b.environment === r?.environment) problems.push(`retire "${r?.id}": a secret cannot replace itself`);
  }
  return problems;
}

/**
 * Pure: delete the secret now, or why not yet.
 * exists: the old secret is still there. replacedAt: when the replacement was written (ms), or null when it is missing.
 * runs: rotate.yml runs as { conclusion, createdAt (ms) }, completed ones only.
 */
export function decide({ days, exists, replacedAt, runs, now }) {
  if (!exists) return { delete: false, why: "already gone" };
  if (replacedAt === null) return { delete: false, why: "its replacement does not exist yet" };
  const since = now - days * DAY;
  if (replacedAt > since) return { delete: false, why: `its replacement is ${Math.floor((now - replacedAt) / DAY)} of ${days} days old` };
  const recent = runs.filter((r) => r.createdAt >= since);
  if (!recent.length) return { delete: false, why: `no rotate run in the last ${days} days to show the replacement works` };
  const bad = recent.filter((r) => r.conclusion !== "success");
  if (bad.length) return { delete: false, why: `${bad.length} of the last ${recent.length} rotate runs did not succeed; it waits for ${days} clean days` };
  return { delete: true, why: `its replacement is ${Math.floor((now - replacedAt) / DAY)} days old and the last ${recent.length} rotate runs all succeeded` };
}

const secretPath = ({ repo, environment, secret }) =>
  `repos/${repo}/${environment ? `environments/${encodeURIComponent(environment)}` : "actions"}/secrets/${secret}`;

/** When a secret was last written (ms), or null when it does not exist. Never reads its value: GitHub cannot return it. */
function writtenAt(runGh, where) {
  try { return Date.parse(JSON.parse(runGh(["api", secretPath(where)])).updated_at); } catch (e) {
    if (/HTTP 404/.test(e.stderr ?? e.message ?? "")) return null;
    throw e;
  }
}

export function retireAll({ list, runGh, runsGh, now = Date.now(), dryRun = false, log = console.log }) {
  if (!list?.length) return [];
  const since = new Date(now - Math.max(...list.map((r) => r.days)) * DAY).toISOString().slice(0, 10);
  // Two fields of each run, one JSON object a line. A whole run is about 13 kB, and a busy week was too much to read.
  const runs = runsGh(["api", "--paginate", "--jq", ".workflow_runs[] | {conclusion, created_at}", `repos/flisk-sh/secrets/actions/workflows/rotate.yml/runs?status=completed&created=>=${since}&per_page=100`])
    .split("\n").filter(Boolean).map((line) => JSON.parse(line)).map((r) => ({ conclusion: r.conclusion, createdAt: Date.parse(r.created_at) }))
    // a run cancelled by the concurrency queue never ran; it says nothing about whether the App works
    .filter((r) => r.conclusion !== "cancelled" && r.conclusion !== "skipped");
  const done = [];
  for (const r of list) {
    const d = decide({ days: r.days, exists: writtenAt(runGh, r) !== null, replacedAt: writtenAt(runGh, r.replaced_by), runs, now });
    const where = `${r.secret} in ${r.repo}${r.environment ? ` (${r.environment})` : ""}`;
    if (!d.delete) { log(`${r.id}: keep ${where}: ${d.why}`); continue; }
    if (dryRun) { log(`${r.id}: would delete ${where}: ${d.why}`); continue; }
    runGh(["api", "-X", "DELETE", secretPath(r)]);
    log(`${r.id}: deleted ${where}: ${d.why}. The token behind it is not revoked; it expires on its own.`);
    done.push(r.id);
  }
  return done;
}

const gh = (token) => (args) => execFileSync("/usr/bin/gh", args, { // a fixed path, never one found through PATH
  encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GH_TOKEN: token }, stdio: ["ignore", "pipe", "pipe"] });

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const list = JSON.parse(readFileSync(new URL("targets.json", import.meta.url), "utf8")).retire ?? [];
  const problems = validateRetire(list);
  if (problems.length) { console.error(problems.join("\n")); process.exit(1); }
  if (!process.env.GH_TOKEN || !process.env.RUNS_TOKEN) { console.error("retire.mjs needs GH_TOKEN (the flisk-rotator App) and RUNS_TOKEN (actions: read)"); process.exit(1); }
  retireAll({ list, runGh: gh(process.env.GH_TOKEN), runsGh: gh(process.env.RUNS_TOKEN), dryRun: process.argv.includes("--dry-run") });
}
