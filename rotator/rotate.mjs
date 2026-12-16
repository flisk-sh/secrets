#!/usr/bin/env node
// Creates a narrow Cloudflare API token for each target in targets.json, stores it as that repository's GitHub Actions
// secret, and replaces it before it expires. No dependencies: Node 22+ and the `gh` CLI.
//
//   node rotator/rotate.mjs check             the parent token works and every name in targets.json exists; changes nothing
//   node rotator/rotate.mjs plan              what `run` would do; changes nothing
//   node rotator/rotate.mjs run               do it
//   ... --only <id>                           one target
//   ... --force                               replace a token that is not due yet
//
// Environment: CLOUDFLARE_PARENT_TOKEN (required), CLOUDFLARE_ACCOUNT_ID (optional: read from the zones when unset), and
// GH_TOKEN or a `gh auth login` session. No token value is ever printed or passed as a command argument.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const API = "https://api.cloudflare.com/client/v4";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const PREFIX = "rotator/";
const ZONE_SCOPE = "com.cloudflare.api.account.zone";
const ACCOUNT_SCOPE = "com.cloudflare.api.account";

const CONFIG_KEYS = ["$schema", "rotateAfterDays", "expiresAfterDays", "graceHours", "targets"];
const TARGET_KEYS = ["id", "enabled", "repo", "environment", "secret", "permissions", "zones"];

/** Cloudflare calls the same permission "Edit" in the dashboard and "Write" in the API. */
const permissionKey = (name) => name.trim().toLowerCase().replace(/ edit$/, " write");

export function validateConfig(config) {
  const problems = [];
  // A misspelled "environment" would otherwise store the token where every workflow of the repository can read it.
  const unknown = (object, known, where) => {
    for (const key of Object.keys(object)) if (!known.includes(key)) problems.push(`${where} has an unknown field "${key}"`);
  };
  unknown(config, CONFIG_KEYS, "the file");
  for (const key of ["rotateAfterDays", "expiresAfterDays", "graceHours"]) {
    if (!(config[key] > 0)) problems.push(`${key} must be a number above 0`);
  }
  if (config.rotateAfterDays >= config.expiresAfterDays) problems.push("rotateAfterDays must be below expiresAfterDays");
  const ids = new Set();
  const places = new Set();
  for (const t of config.targets ?? []) {
    unknown(t, TARGET_KEYS, `"${t.id}"`);
    if (!/^[a-z0-9-]+$/.test(t.id ?? "")) problems.push(`target id "${t.id}" must be lowercase letters, digits and dashes`);
    if (ids.has(t.id)) problems.push(`target id "${t.id}" is used twice`);
    ids.add(t.id);
    const place = `${t.repo} ${t.environment ?? ""} ${t.secret}`;
    if (places.has(place)) problems.push(`"${t.id}" writes the same secret as another target`);
    places.add(place);
    if (!/^[\w.-]+\/[\w.-]+$/.test(t.repo ?? "")) problems.push(`"${t.id}" needs repo as owner/name`);
    if (!/^[A-Z][A-Z0-9_]*$/.test(t.secret ?? "")) problems.push(`"${t.id}" needs secret in CAPITALS`);
    if (typeof t.enabled !== "boolean") problems.push(`"${t.id}" needs enabled: true or false`);
    if (!t.permissions?.length) problems.push(`"${t.id}" needs at least one permission`);
  }
  if (problems.length) throw new Error(`targets.json: ${problems.join("; ")}`);
  return config;
}

export function cloudflare({ token, fetch: doFetch = fetch }) {
  return async function call(path, { method = "GET", body, as = token } = {}) {
    const response = await doFetch(API + path, {
      method,
      headers: { authorization: `Bearer ${as}`, "content-type": "application/json" },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const json = await response.json().catch(() => ({}));
    if (!response.ok || json.success === false) {
      const reason = (json.errors ?? []).map((e) => `${e.code} ${e.message}`).join("; ") || "no reason given";
      throw new Error(`Cloudflare ${method} ${path.split("?")[0]} answered ${response.status}: ${reason}`);
    }
    return json;
  };
}

/** The value goes to `gh` on stdin, so it never shows up in a process list. */
export function gh(args, { input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile("gh", args, { timeout: 60_000 }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(new Error(`gh ${args.slice(0, 2).join(" ")}: ${stderr.trim() || error.message}`), { stderr }));
      else resolve(stdout);
    });
    child.stdin.on("error", () => {}); // gh may exit before it reads stdin; its own error is the one to report
    child.stdin.end(input ?? "");
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createRotator({ config, cf, runGh = gh, accountId, now = Date.now, wait = sleep, log = console.log }) {
  validateConfig(config);
  const zoneCache = new Map();
  let account = accountId;
  let groups;

  async function zone(name) {
    if (!zoneCache.has(name)) {
      const { result } = await cf(`/zones?name=${encodeURIComponent(name)}`);
      if (result?.length !== 1) throw new Error(`Zone ${name}: expected one match, found ${result?.length ?? 0}. The parent token needs "Zone Read" on it.`);
      zoneCache.set(name, result[0]);
    }
    return zoneCache.get(name);
  }

  async function accountOf() {
    if (!account) {
      const zones = await Promise.all([...new Set(config.targets.flatMap((t) => t.zones ?? []))].map(zone));
      const found = new Set(zones.map((z) => z.account.id));
      if (found.size !== 1) throw new Error(`The zones belong to ${found.size} accounts; set CLOUDFLARE_ACCOUNT_ID.`);
      [account] = found;
    }
    return account;
  }

  async function policies(target) {
    const id = await accountOf();
    groups ??= (await cf(`/accounts/${id}/tokens/permission_groups`)).result;
    const picked = { [ACCOUNT_SCOPE]: [], [ZONE_SCOPE]: [] };
    for (const name of target.permissions) {
      const matches = groups.filter((g) => permissionKey(g.name) === permissionKey(name));
      const scope = [ZONE_SCOPE, ACCOUNT_SCOPE].find((s) => matches.some((g) => g.scopes.includes(s)));
      if (!scope) throw new Error(`${target.id}: Cloudflare has no account or zone permission called "${name}"`);
      picked[scope].push({ id: matches.find((g) => g.scopes.includes(scope)).id });
    }
    const out = [];
    if (picked[ACCOUNT_SCOPE].length) {
      out.push({ effect: "allow", permission_groups: picked[ACCOUNT_SCOPE], resources: { [`${ACCOUNT_SCOPE}.${id}`]: "*" } });
    }
    if (picked[ZONE_SCOPE].length) {
      if (!target.zones?.length) throw new Error(`${target.id}: it has zone permissions, so it needs a zones list`);
      const zones = await Promise.all(target.zones.map(zone));
      out.push({ effect: "allow", permission_groups: picked[ZONE_SCOPE], resources: Object.fromEntries(zones.map((z) => [`${ZONE_SCOPE}.${z.id}`, "*"])) });
    }
    return out;
  }

  async function listTokens() {
    const id = await accountOf();
    const all = [];
    for (let page = 1; ; page++) {
      const { result } = await cf(`/accounts/${id}/tokens?per_page=50&page=${page}`);
      all.push(...result);
      if (result.length < 50) return all;
    }
  }

  /** When the GitHub secret was last written, or null when it does not exist. */
  async function secretWrittenAt(target) {
    const base = target.environment ? `environments/${encodeURIComponent(target.environment)}` : "actions";
    try {
      return Date.parse(JSON.parse(await runGh(["api", `repos/${target.repo}/${base}/secrets/${target.secret}`])).updated_at);
    } catch (error) {
      if (/HTTP 404/.test(error.stderr ?? "")) return null;
      throw error;
    }
  }

  /** Every token this tool made for one target, newest first. Tokens made by hand never match the name. */
  const mine = (tokens, target) =>
    tokens.filter((t) => t.name.startsWith(`${PREFIX}${target.id}/`)).sort((a, b) => Date.parse(b.issued_on) - Date.parse(a.issued_on));

  async function decide(target, tokens, force) {
    const own = mine(tokens, target);
    const current = own.find((t) => t.status === "active");
    const writtenAt = await secretWrittenAt(target);
    const age = current ? now() - Date.parse(current.issued_on) : 0;
    let reason = "";
    if (!current) reason = writtenAt === null ? "the secret does not exist yet" : "no token from this tool exists yet";
    else if (writtenAt === null) reason = "the GitHub secret is missing";
    // A minute of slack: the two clocks are not the same clock.
    else if (writtenAt < Date.parse(current.issued_on) - 60_000) reason = "the last run made a token but did not store it";
    else if (age >= config.rotateAfterDays * DAY) reason = `the token is ${Math.floor(age / DAY)} days old`;
    else if (force) reason = "--force";
    // Old tokens stay for the grace period, so a deploy that already started can finish.
    const stale = !reason && age >= config.graceHours * HOUR ? own.filter((t) => t !== current) : [];
    return { reason, stale, age };
  }

  async function verify(value) {
    const id = await accountOf();
    for (let attempt = 1; ; attempt++) {
      try {
        const { result } = await cf(`/accounts/${id}/tokens/verify`, { as: value });
        if (result.status === "active") return;
        throw new Error(`Cloudflare says the new token is ${result.status}`);
      } catch (error) {
        if (attempt === 5) throw error;
        await wait(attempt * 2000);
      }
    }
  }

  async function replace(target) {
    const id = await accountOf();
    const { result } = await cf(`/accounts/${id}/tokens`, {
      method: "POST",
      body: {
        name: `${PREFIX}${target.id}/${new Date(now()).toISOString().slice(0, 16)}`,
        policies: await policies(target),
        expires_on: new Date(now() + config.expiresAfterDays * DAY).toISOString().replace(/\.\d+Z$/, "Z"),
      },
    });
    try {
      await verify(result.value);
      const where = target.environment ? ["--env", target.environment] : [];
      await runGh(["secret", "set", target.secret, "--repo", target.repo, ...where], { input: result.value });
    } catch (error) {
      // The old token is still the one in GitHub and still works. Do not leave an unused one behind.
      await cf(`/accounts/${id}/tokens/${result.id}`, { method: "DELETE" }).catch(() => log(`${target.id}: could not delete the unused token ${result.id}; delete it in the dashboard`));
      throw error;
    }
  }

  function select(only) {
    const picked = only ? config.targets.filter((t) => t.id === only) : config.targets;
    if (!picked.length) throw new Error(`No target called "${only}" in targets.json`);
    if (only && !picked[0].enabled) throw new Error(`${only} is off in targets.json; set enabled to true first`);
    return picked;
  }

  return {
    async check() {
      await cf(`/accounts/${await accountOf()}/tokens/verify`);
      for (const target of config.targets) await policies(target);
      await listTokens();
      log(`The parent token works. ${config.targets.length} targets checked, ${config.targets.filter((t) => t.enabled).length} on.`);
    },

    /** One broken target never stops the others; every failure is reported at the end. */
    async run({ only, force = false, dryRun = false } = {}) {
      const targets = select(only);
      const id = await accountOf();
      const tokens = await listTokens();
      const failed = [];
      for (const target of targets) {
        if (!target.enabled) {
          log(`${target.id}: off`);
          continue;
        }
        try {
          const { reason, stale, age } = await decide(target, tokens, force);
          if (reason) {
            if (!dryRun) await replace(target);
            log(`${target.id}: ${dryRun ? "would replace" : "replaced"} ${target.secret} in ${target.repo} (${reason})`);
          } else {
            log(`${target.id}: ok, ${Math.floor(age / DAY)} days old, next in ${Math.ceil(config.rotateAfterDays - age / DAY)} days`);
          }
          for (const old of stale) {
            if (!dryRun) await cf(`/accounts/${id}/tokens/${old.id}`, { method: "DELETE" });
            log(`${target.id}: ${dryRun ? "would delete" : "deleted"} the old token ${old.name}`);
          }
        } catch (error) {
          failed.push(target.id);
          log(`${target.id}: FAILED, ${error.message}`);
        }
      }
      if (failed.length) throw new Error(`${failed.length} of ${targets.length} targets failed: ${failed.join(", ")}`);
    },
  };
}

async function main([command, ...flags]) {
  const only = flags.includes("--only") ? flags[flags.indexOf("--only") + 1] : undefined;
  if (!["check", "plan", "run"].includes(command) || (flags.includes("--only") && !only)) {
    throw new Error("Usage: rotate.mjs check | plan | run [--only <id>] [--force]");
  }
  const token = process.env.CLOUDFLARE_PARENT_TOKEN;
  if (!token) throw new Error("CLOUDFLARE_PARENT_TOKEN is not set. Run rotator/setup.sh once.");
  const config = JSON.parse(readFileSync(new URL("targets.json", import.meta.url), "utf8"));
  const rotator = createRotator({ config, cf: cloudflare({ token }), accountId: process.env.CLOUDFLARE_ACCOUNT_ID });
  if (command === "check") await rotator.check();
  else await rotator.run({ only, force: flags.includes("--force"), dryRun: command === "plan" });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
