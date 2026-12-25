// The brake: when one Worker suddenly takes too much of the 100,000 free requests a day that all Flisk sites share, the
// pages of that site get Cloudflare's browser check until the day ends at 00:00 UTC (ADR-0038). It uses the rules of
// page-checks.mjs and one token that lives for one run. The line is the alarm for one Worker in flisk-sh/gel
// (lib/quota-watch.mjs, its ADR 0019). An entry with "report": true only says what it would do.
import { enforcePageCheck, validatePageChecks } from "./page-checks.mjs";

export const FLOOR = 5_000; // below this one Worker cannot use up the day
export const FACTOR = 3; // against a quiet day of this Worker
export const BUSY = 300; // requests in the last hour: fewer, and there is nothing left to stop
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** A quiet day: the lower quartile of the days before, so a week with bad days in it still shows a jump. */
export function quiet(days) {
  const s = [...days].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 4)] : 0;
}

/**
 * Pure: "on", "off", or "as it is" when the day passed the line but the last hour is quiet. Then a check that is on stays on,
 * because it may be what keeps the hour quiet, and one that is off is not put in front of people after the jump is over.
 */
export function decide({ today, before, hour }) {
  if (today < FLOOR || today < FACTOR * quiet(before)) return "off";
  return hour >= BUSY ? "on" : "as it is";
}

/** Requests of each Worker today, in the last hour and on each of the seven days before: { worker: { today, hour, before } }. */
export async function readUsage({ token, account, workers, now, fetch = globalThis.fetch }) {
  const midnight = Date.parse(new Date(now).toISOString().slice(0, 10));
  const query = `query($a:String!,$w:[String!],$from:Time!,$to:Time!){viewer{accounts(filter:{accountTag:$a}){r:workersInvocationsAdaptive(limit:1000,filter:{scriptName_in:$w,datetime_geq:$from,datetime_lt:$to}){sum{requests} dimensions{scriptName}}}}}`;
  const read = async (from, to) => {
    const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ query, variables: { a: account, w: workers, from: new Date(from).toISOString(), to: new Date(to).toISOString() } }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Cloudflare's analytics answered ${res.status}`);
    const json = await res.json();
    const rows = json.data?.viewer?.accounts?.[0]?.r;
    // The message can name the account, and this log is public.
    if (json.errors?.length || !Array.isArray(rows)) throw new Error("Cloudflare's analytics gave no numbers");
    return Object.fromEntries(workers.map((w) => [w, rows.filter((r) => r.dimensions.scriptName === w).reduce((a, r) => a + r.sum.requests, 0)]));
  };
  const today = await read(midnight, now);
  const hour = await read(now - HOUR, now);
  const before = [];
  for (let i = 1; i <= 7; i++) before.push(await read(midnight - i * DAY, midnight - (i - 1) * DAY));
  return Object.fromEntries(workers.map((w) => [w, { today: today[w], hour: hour[w], before: before.map((d) => d[w]) }]));
}

/**
 * All brakes, once. `mint(permissions, zones)` returns a temporary token { id, value } and `drop(token)` deletes it;
 * `usage(token)` gives readUsage's answer. No numbers means no change. Throws when an entry failed.
 */
export async function runBrakes(brakes, { cf, zone, mint, drop, usage, log = console.log, dryRun = false }) {
  if (!brakes.length) { log("no brakes in targets.json"); return; }
  const live = brakes.filter((b) => !b.report);
  const token = await mint(["Account Analytics Read", ...(live.length ? ["Zone WAF Write"] : [])], [...new Set(live.map((b) => b.zone))]);
  const failed = [];
  try {
    const counts = await usage(token);
    for (const { worker, report, ...entry } of brakes) {
      const { today, hour, before } = counts[worker];
      const state = entry.enabled === false ? "off" : decide({ today, before, hour });
      log(`${entry.id}: ${worker} has ${today} requests today and ${hour} in the last hour, a quiet day is ${quiet(before)}: the check ${report ? "would be" : "is to be"} ${state}`);
      if (report || state === "as it is") continue;
      try {
        await enforcePageCheck({ ...entry, enabled: state === "on" }, { cf, zone, log, dryRun, mint: async () => token, drop: async () => {} });
      } catch (error) {
        failed.push(entry.id);
        log(`${entry.id}: FAILED, ${error.message}`);
      }
    }
  } finally {
    await drop(token);
  }
  if (failed.length) throw new Error(`${failed.length} of ${brakes.length} brakes failed: ${failed.join(", ")}`);
}

export function validateBrakes(list, problems, checks = []) {
  if (!Array.isArray(list)) { problems.push("brakes must be a list"); return; }
  const found = [];
  validatePageChecks(list.map(({ worker, report, ...rest }) => rest), found);
  problems.push(...found.map((p) => p.replace("pageChecks", "brakes")));
  for (const b of list) {
    if (!/^[a-z0-9-]+$/.test(b.worker ?? "")) problems.push(`brakes "${b.id}" needs the name of a Worker`);
    if (b.report !== undefined && typeof b.report !== "boolean") problems.push(`brakes "${b.id}" needs report as true or false`);
    if (checks.some((c) => c.id === b.id)) problems.push(`brakes "${b.id}" has the id of a page check`);
  }
}
