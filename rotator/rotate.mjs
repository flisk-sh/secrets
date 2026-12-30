#!/usr/bin/env node
// Creates a narrow Cloudflare API token for each target in targets.json, stores it as that repository's GitHub Actions
// secret, and replaces it before it expires. It also checks the GitHub tokens a person made, and copies them to the
// Workers that use them, and checks the GitHub App other repositories write with (kind github-app, in githubApps).
// No dependencies: Node 22+ and the `gh` CLI.
//
//   node rotator/rotate.mjs check             the parent token works and every name in targets.json exists; changes nothing
//   node rotator/rotate.mjs plan              what `run` would do; changes nothing
//   node rotator/rotate.mjs run               do it
//   ... --only <id>                           one target
//   ... --force                               replace a token that is not due yet
//   ... --only <id> --leaked                  replace a service key and remove the old one at once (serviceKeys)
//
// Environment: CLOUDFLARE_PARENT_TOKEN (required), CLOUDFLARE_ACCOUNT_ID (optional: read from the zones when unset), and
// GH_TOKEN or a `gh auth login` session. Each entry of githubTokens reads its token from the variable named in `from`, and
// each entry of githubApps reads its App ID and private key from the variables named in app_id_secret and key_secret.
// Each entry of workerApps reads an App's values from the variables that start with its `from`, for one Worker.
// Each entry of mcpProbeKeys is made here: one key per MCP server, set in its Worker and, as one JSON map, in copy_to.
// Each entry of providerKeys reads its management key from the variable named in `from` and makes the Workers' keys with it.
// Each entry of onceKeys is a secret that a Worker encrypts with: made when it is missing, never replaced.
// Each entry of secretCopies reads its value from the variable named in `from` and copies it to an environment.
// No token value is ever printed or passed as a command argument.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { copyTargets, discover } from "./discover.mjs";
import { EXTRA_BRANCH, unsafeToStore } from "./lock.mjs";
import { enforceDnsRecord, validateDnsRecords } from "./dns-records.mjs";
import { enforceMailForward, validateMailForwards } from "./mail-forwards.mjs";
import { enforceOpenPaths, validateOpenPaths } from "./open-paths.mjs";
import { enforcePageCheck, validatePageChecks } from "./page-checks.mjs";
import { enforceZoneSetting, validateZoneSettings } from "./zone-settings.mjs";
import { makeOnce, validateOnceKeys } from "./once-keys.mjs";
import { placeOf, rotateProviderKeys, validateProviderKeys } from "./provider-keys.mjs";
import { copySecret, validateSecretCopies } from "./secret-copies.mjs";
import { rotateServiceKey, validateServiceKeys } from "./service-keys.mjs";
import { giveWorkerApp, validateWorkerApps } from "./worker-apps.mjs";

const API = "https://api.cloudflare.com/client/v4";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const PREFIX = "rotator/";
const ACCOUNT_ID_SECRET = "CLOUDFLARE_ACCOUNT_ID";
const ZONE_SCOPE = "com.cloudflare.api.account.zone";
const ACCOUNT_SCOPE = "com.cloudflare.api.account";

// ADR-0028: the event a deploy workflow listens for, and how long the rotator waits for it.
export const DEPLOY_EVENT = "deploy-token-rotated";
const DEPLOY_APP = "gel-app";
const DEPLOY_POLL_MS = 20_000;
const DEPLOY_START_MS = 2 * 60_000;
const DEPLOY_FINISH_MS = 20 * 60_000;

const CONFIG_KEYS = ["$schema", "rotateAfterDays", "expiresAfterDays", "graceHours", "targets", "githubTokens", "githubApps", "workerApps", "mcpProbeKeys", "serviceKeys", "providerKeys", "secretCopies", "onceKeys", "discover", "retire", "openPaths", "pageChecks", "dnsRecords", "zoneSettings", "mailForwards"];
const DISCOVER_KEYS = ["org", "trust_writers_of", "cloudflare_secret", "github_app", "probe_keys"];
const PROBE_KEYS = ["id", "servers", "copy_to"];
const PROBE_SERVER_KEYS = ["url", "worker", "worker_secret"];
const PROBE_COPY_KEYS = ["repo", "secret"];
const TARGET_KEYS = ["id", "enabled", "repo", "environment", "secret", "permissions", "zones"];
const GITHUB_TOKEN_KEYS = ["id", "from", "secret", "workers"];
const GITHUB_APP_COPY_KEYS = ["repo", "environment", "branches"];
const GITHUB_APP_KEYS = ["id", "kind", "enabled", "app_id_secret", "key_secret", "copy_to", "must_reach", "permissions"];
/** GitHub App permission levels, weakest first. */
const LEVELS = ["read", "write", "admin"];
/** A GitHub token cannot be renewed by a program, so the run goes red this long before it expires. */
const WARN_DAYS = 14;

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
  for (const g of config.githubTokens ?? []) {
    unknown(g, GITHUB_TOKEN_KEYS, `"${g.id}"`);
    if (!/^[a-z0-9-]+$/.test(g.id ?? "")) problems.push(`GitHub token id "${g.id}" must be lowercase letters, digits and dashes`);
    if (ids.has(g.id)) problems.push(`id "${g.id}" is used twice`);
    ids.add(g.id);
    for (const key of ["from", "secret"]) if (!/^[A-Z][A-Z0-9_]*$/.test(g[key] ?? "")) problems.push(`"${g.id}" needs ${key} in CAPITALS`);
    if (!g.workers?.length || !g.workers.every((w) => /^[a-z0-9-]+$/.test(w))) problems.push(`"${g.id}" needs a list of Worker names`);
  }
  for (const a of config.githubApps ?? []) {
    unknown(a, GITHUB_APP_KEYS, `"${a.id}"`);
    if (!/^[a-z0-9-]+$/.test(a.id ?? "")) problems.push(`GitHub App id "${a.id}" must be lowercase letters, digits and dashes`);
    if (ids.has(a.id)) problems.push(`id "${a.id}" is used twice`);
    ids.add(a.id);
    if (a.kind !== "github-app") problems.push(`"${a.id}" needs kind: "github-app"`);
    if (typeof a.enabled !== "boolean") problems.push(`"${a.id}" needs enabled: true or false`);
    for (const key of ["app_id_secret", "key_secret"]) if (!/^[A-Z][A-Z0-9_]*$/.test(a[key] ?? "")) problems.push(`"${a.id}" needs ${key} in CAPITALS`);
    const copyOk = (c) => (typeof c === "string" ? /^[\w.-]+\/[\w.-]+$/.test(c) : /^[\w.-]+\/[\w.-]+$/.test(c?.repo ?? "") && /^[\w.-]+( [\w.-]+)*$/.test(c.environment ?? ""));
    if (!Array.isArray(a.copy_to) || !a.copy_to.every(copyOk)) problems.push(`"${a.id}" needs copy_to as a list of owner/name, or { repo, environment }`);
    for (const c of a.copy_to ?? []) {
      if (!c || typeof c !== "object") continue;
      unknown(c, GITHUB_APP_COPY_KEYS, `a copy_to of "${a.id}"`);
      // Only branches the lock ruleset already limits to maintainers (claude/, gel/, release/, bot/) may join the default branch.
      if (c.branches !== undefined && (!Array.isArray(c.branches) || !c.branches.length || !c.branches.every((b) => EXTRA_BRANCH.test(b)))) {
        problems.push(`"${a.id}" needs branches in a copy_to as patterns like release/*, under claude/, gel/, release/ or bot/`);
      }
    }
    if (!/^org:[\w.-]+$/.test(a.must_reach ?? "")) problems.push(`"${a.id}" needs must_reach as org:<name>`);
    const permissions = Object.entries(a.permissions ?? {});
    if (!permissions.length || !permissions.every(([k, v]) => /^[a-z_]+$/.test(k) && LEVELS.includes(v))) problems.push(`"${a.id}" needs permissions as { name: "read" | "write" }`);
    // Administration is allowed only where this file declares it, so a grant nobody wrote down is still caught (ADR-0024).
  }
  for (const p of config.mcpProbeKeys ?? []) {
    unknown(p, PROBE_KEYS, `"${p.id}"`);
    if (!/^[a-z0-9-]+$/.test(p.id ?? "")) problems.push(`probe key id "${p.id}" must be lowercase letters, digits and dashes`);
    if (ids.has(p.id)) problems.push(`id "${p.id}" is used twice`);
    ids.add(p.id);
    if (!p.servers?.length) problems.push(`"${p.id}" needs at least one server`);
    for (const s of p.servers ?? []) {
      unknown(s, PROBE_SERVER_KEYS, `a server of "${p.id}"`);
      if (!/^https:\/\/[^\s/]+\/\S*$/.test(s.url ?? "")) problems.push(`"${p.id}" needs each server url as https://host/path`);
      if (!/^[a-z0-9-]+$/.test(s.worker ?? "")) problems.push(`"${p.id}" needs each server's worker as a Worker name`);
      if (!/^[A-Z][A-Z0-9_]*$/.test(s.worker_secret ?? "")) problems.push(`"${p.id}" needs each worker_secret in CAPITALS`);
    }
    if (new Set((p.servers ?? []).map((s) => s.url)).size !== (p.servers ?? []).length) problems.push(`"${p.id}" lists a server url twice`);
    if (!p.copy_to?.length) problems.push(`"${p.id}" needs at least one copy_to`);
    for (const c of p.copy_to ?? []) {
      unknown(c, PROBE_COPY_KEYS, `a copy_to of "${p.id}"`);
      if (!/^[\w.-]+\/[\w.-]+$/.test(c.repo ?? "")) problems.push(`"${p.id}" needs each copy_to repo as owner/name`);
      if (!/^[A-Z][A-Z0-9_]*$/.test(c.secret ?? "")) problems.push(`"${p.id}" needs each copy_to secret in CAPITALS`);
    }
  }
  validateServiceKeys(config.serviceKeys ?? [], { problems, ids, unknown });
  validateProviderKeys(config.providerKeys ?? [], { problems, ids, unknown });
  if (config.onceKeys !== undefined) validateOnceKeys(config.onceKeys, { problems, ids, unknown });
  if (config.secretCopies !== undefined) validateSecretCopies(config.secretCopies, { problems, ids, unknown, trusted: Boolean(config.discover?.trust_writers_of) });
  validateWorkerApps(config.workerApps ?? [], { problems, ids, unknown });
  if (config.discover) {
    const d = config.discover;
    unknown(d, DISCOVER_KEYS, "discover");
    if (!/^[\w.-]+$/.test(d.org ?? "")) problems.push("discover needs org");
    if (!/^[\w.-]+\/[\w.-]+$/.test(d.trust_writers_of ?? "")) problems.push("discover needs trust_writers_of as owner/name");
    if (d.cloudflare_secret !== undefined && !/^[A-Z][A-Z0-9_]*$/.test(d.cloudflare_secret)) problems.push("discover needs cloudflare_secret in CAPITALS");
    if (d.github_app !== undefined && !config.githubApps?.some((a) => a.id === d.github_app)) problems.push(`discover.github_app "${d.github_app}" is not in githubApps`);
    if (d.probe_keys !== undefined) {
      if (!config.mcpProbeKeys?.some((p) => p.id === d.probe_keys.id)) problems.push(`discover.probe_keys.id "${d.probe_keys.id}" is not in mcpProbeKeys`);
      if (!/^[A-Z][A-Z0-9_]*$/.test(d.probe_keys.worker_secret ?? "")) problems.push("discover.probe_keys needs worker_secret in CAPITALS");
    }
  }
  if (config.openPaths !== undefined) validateOpenPaths(config.openPaths, problems);
  if (config.pageChecks !== undefined) validatePageChecks(config.pageChecks, problems);
  if (config.dnsRecords !== undefined) validateDnsRecords(config.dnsRecords, problems);
  if (config.zoneSettings !== undefined) validateZoneSettings(config.zoneSettings, problems);
  if (config.mailForwards !== undefined) validateMailForwards(config.mailForwards, problems);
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

/** Fails unless the token is fine-grained, GitHub accepts it, and it lives for at least WARN_DAYS more. */
export async function checkGitHubToken(value, { fetch: doFetch = fetch, now = Date.now } = {}) {
  // Only fine-grained tokens: a classic one can carry write access, and these end up in public-facing Workers.
  if (!value.startsWith("github_pat_")) throw new Error("it is not a fine-grained GitHub token. Run rotator/github-token.sh");
  const response = await doFetch("https://api.github.com/rate_limit", {
    headers: { authorization: `Bearer ${value}`, "user-agent": "flisk-sh-rotator" },
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 401) throw new Error("GitHub refuses it (expired or revoked). Run rotator/github-token.sh");
  if (!response.ok) throw new Error(`GitHub answered ${response.status} to the check`);
  const header = response.headers.get("github-authentication-token-expiration");
  if (!header) return "no end date";
  // "2027-12-17 20:00:00 UTC" or "2027-12-17 20:00:00 +0200"
  const end = Date.parse(header.replace(/^(\S+) (\S+) UTC$/, "$1T$2Z").replace(/^(\S+) (\S+) ([+-]\d{2}):?(\d{2})$/, "$1T$2$3:$4"));
  if (Number.isNaN(end)) throw new Error("GitHub sent an end date this script cannot read");
  const days = Math.floor((end - now()) / DAY);
  if (days < WARN_DAYS) throw new Error(`it expires in ${days} days. Run rotator/github-token.sh`);
  return `${days} days left`;
}

const base64url = (bytes) => Buffer.from(bytes).toString("base64url");

/** DER length bytes. */
const derLength = (n) => (n < 128 ? [n] : n < 256 ? [0x81, n] : n < 65536 ? [0x82, n >> 8, n & 255] : [0x83, n >> 16, (n >> 8) & 255, n & 255]);

/**
 * GitHub gives an App's private key as PKCS#1 ("BEGIN RSA PRIVATE KEY"); WebCrypto reads only PKCS#8. Wrapping one in the
 * other is a fixed header: SEQUENCE { INTEGER 0, SEQUENCE { rsaEncryption, NULL }, OCTET STRING <pkcs1> }.
 */
export function pemToPkcs8(pem) {
  const match = /-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]+?)-----END (RSA )?PRIVATE KEY-----/.exec(pem ?? "");
  if (!match) throw new Error("the private key is not a PEM key. Run rotator/setup-app.sh");
  const der = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
  if (!match[1]) return der;
  const algorithm = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const octets = [0x04, ...derLength(der.length)];
  const body = [0x02, 0x01, 0x00, ...algorithm, ...octets];
  return Buffer.concat([Buffer.from([0x30, ...derLength(body.length + der.length), ...body]), der]);
}

/** A JSON Web Token that proves we hold the App's key, signed with WebCrypto. GitHub accepts it for at most 10 minutes. */
export async function appJwt(appId, pem, now = Date.now) {
  const key = await crypto.subtle.importKey("pkcs8", pemToPkcs8(pem), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const seconds = Math.floor(now() / 1000);
  // A minute back for clock drift, nine ahead to stay under GitHub's limit of ten.
  const claims = { iat: seconds - 60, exp: seconds + 540, iss: String(appId).trim() };
  const unsigned = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify(claims))}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  return `${unsigned}.${base64url(new Uint8Array(signature))}`;
}

/** Every permission that is missing, or weaker than declared. */
export function weakerPermissions(declared, granted = {}) {
  return Object.entries(declared)
    .filter(([name, level]) => LEVELS.indexOf(granted[name]) < LEVELS.indexOf(level))
    .map(([name, level]) => `${name}: ${granted[name] ?? "none"} (needs ${level})`);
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

export function createRotator({ config: given, cf, runGh = gh, accountId, githubTokens = {}, githubFetch = fetch, serviceFetch = fetch, now = Date.now, wait = sleep, log: write = console.log }) {
  // One call, one line: a line break inside an error from outside could otherwise forge an entry or a ::command:: of the run.
  const log = (line) => write(String(line).replace(/[\r\n]+/g, " "));
  validateConfig(given);
  // Discovery adds to this copy, never to the caller's object or to targets.json.
  const config = structuredClone(given);
  let discovered = false;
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

  /** What policies allow, as one entry for each effect, permission and resource, so that order and extra fields do not count. */
  const rights = (list) =>
    new Set(list.flatMap((p) => p.permission_groups.flatMap((g) => Object.entries(p.resources).map(([resource, value]) => JSON.stringify([p.effect, g.id, resource, value])))));

  /** How a token's rights differ from what its target needs now, in words that are safe to log; "" when they do not. */
  async function rightsChange(target, token) {
    const want = rights(await policies(target));
    const have = rights(token.policies);
    const only = (a, b) => [...a].filter((x) => !b.has(x));
    const names = (list) => [...new Set(list.map((x) => groups.find((g) => g.id === JSON.parse(x)[1])?.name ?? "an unknown permission"))].join(", ");
    const [missing, extra] = [only(want, have), only(have, want)];
    return [missing.length && `missing ${names(missing)}`, extra.length && `not needed ${names(extra)}`].filter(Boolean).join("; ");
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

  /**
   * A private repository gets no organization secrets on the GitHub Free plan, so its account ID is stored next to its
   * token (ADR-0032). One that is already there is left alone.
   */
  async function addAccountId(target, dryRun) {
    if ((await secretWrittenAt({ ...target, secret: ACCOUNT_ID_SECRET })) !== null) return;
    const where = target.environment ? ["--env", target.environment] : [];
    if (!dryRun) await runGh(["secret", "set", ACCOUNT_ID_SECRET, "--repo", target.repo, ...where], { input: await accountOf() });
    log(`${target.id}: ${dryRun ? "would set" : "set"} ${ACCOUNT_ID_SECRET} in ${target.repo}`);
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
    // A repository's first database, store or queue changes no file here, so only the token shows it (.github ADR-0005).
    const changed = !reason && current.policies ? await rightsChange(target, current) : "";
    if (changed) reason = `the rights changed: ${changed}`;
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

  async function createToken(target, lifetime) {
    const { result } = await cf(`/accounts/${await accountOf()}/tokens`, {
      method: "POST",
      body: {
        name: `${PREFIX}${target.id}/${new Date(now()).toISOString().slice(0, 16)}`,
        policies: await policies(target),
        expires_on: new Date(now() + lifetime).toISOString().replace(/\.\d+Z$/, "Z"),
      },
    });
    return result;
  }

  async function replace(target, reason) {
    // Never where a person outside the maintainers could read it (ADR-0031).
    const unsafe = config.discover ? await unsafeToStore({ runGh, target, trustWritersOf: config.discover.trust_writers_of }) : "";
    if (unsafe) throw new Error(`the token was not stored: ${unsafe}`);
    const id = await accountOf();
    const result = await createToken(target, config.expiresAfterDays * DAY);
    try {
      // If Cloudflare writes a new token's rights in another form than asked, the comparison would replace it again on every run.
      if (reason.startsWith("the rights changed") && (!result.policies || (await rightsChange(target, result)))) throw new Error("the new token's rights do not compare as equal, so the old one stays");
      await verify(result.value);
      const where = target.environment ? ["--env", target.environment] : [];
      await runGh(["secret", "set", target.secret, "--repo", target.repo, ...where], { input: result.value });
    } catch (error) {
      // The old token is still the one in GitHub and still works. Do not leave an unused one behind.
      await cf(`/accounts/${id}/tokens/${result.id}`, { method: "DELETE" }).catch(() => log(`${target.id}: could not delete the unused token ${result.id}; delete it in the dashboard`));
      throw error;
    }
  }

  /** Copies one GitHub token to its Workers, with a Cloudflare token that exists only for this call. */
  async function copyToWorkers(entry, value) {
    const id = await accountOf();
    const temporary = await createToken({ id: entry.id, permissions: ["Workers Scripts Write"] }, HOUR);
    try {
      await verify(temporary.value);
      for (const worker of entry.workers) {
        await cf(`/accounts/${id}/workers/scripts/${worker}/secrets`, {
          method: "PUT",
          as: temporary.value,
          body: { name: entry.secret, text: value, type: "secret_text" },
        });
        log(`${entry.id}: copied to ${entry.secret} in the Worker ${worker}`);
      }
    } finally {
      await cf(`/accounts/${id}/tokens/${temporary.id}`, { method: "DELETE" }).catch(() => log(`${entry.id}: could not delete the temporary token ${temporary.id}; it expires within an hour`));
    }
  }

  /** Runs `work` with the secrets of our Workers, through a Cloudflare token that lives only for this call. */
  async function withWorkerSecrets(label, work) {
    const id = await accountOf();
    const temporary = await createToken({ id: label, permissions: ["Workers Scripts Write"] }, HOUR);
    try {
      await verify(temporary.value);
      const at = (worker, name = "") => `/accounts/${id}/workers/scripts/${worker}/secrets${name && `/${name}`}`;
      return await work({
        workers: async () => (await cf(`/accounts/${id}/workers/scripts`, { as: temporary.value })).result.map((x) => x.id),
        list: async (worker) => (await cf(at(worker), { as: temporary.value })).result.map((x) => x.name),
        set: (worker, name, text) => cf(at(worker), { method: "PUT", as: temporary.value, body: { name, text, type: "secret_text" } }),
        remove: (worker, name) => cf(at(worker, name), { method: "DELETE", as: temporary.value }),
      });
    } finally {
      await cf(`/accounts/${id}/tokens/${temporary.id}`, { method: "DELETE" }).catch(() => log(`${label}: could not delete the temporary token ${temporary.id}; it expires within an hour`));
    }
  }

  /** True when the Actions secret exists in the repository. */
  async function hasSecret(repo, name) {
    try {
      await runGh(["api", `repos/${repo}/actions/secrets/${name}`]);
      return true;
    } catch (error) {
      if (/HTTP 404/.test(error.stderr ?? "")) return false;
      throw error;
    }
  }
  /** A repository's own Actions secrets, for the keys that go to a test and not to a Worker. */
  const repoSecrets = { has: hasSecret, set: (repo, name, value) => runGh(["secret", "set", name, "--repo", repo], { input: value }) };

  /**
   * Makes a new key for every server, sets it in the server's Worker, then writes all of them as one JSON map {url: key}
   * to every copy_to secret. Workers first: a failure before GitHub leaves the copy_to secret missing (or old), and the
   * next run that sees it missing makes new keys for all of them again.
   */
  async function makeProbeKeys(entry) {
    const keys = Object.fromEntries(entry.servers.map((s) => [s.url, `gelp_${randomBytes(16).toString("hex")}`]));
    const id = await accountOf();
    const temporary = await createToken({ id: entry.id, permissions: ["Workers Scripts Write"] }, HOUR);
    try {
      await verify(temporary.value);
      for (const server of entry.servers) {
        await cf(`/accounts/${id}/workers/scripts/${server.worker}/secrets`, {
          method: "PUT",
          as: temporary.value,
          body: { name: server.worker_secret, text: keys[server.url], type: "secret_text" },
        });
        log(`${entry.id}: set a new ${server.worker_secret} in the Worker ${server.worker} for ${server.url}`);
      }
    } finally {
      await cf(`/accounts/${id}/tokens/${temporary.id}`, { method: "DELETE" }).catch(() => log(`${entry.id}: could not delete the temporary token ${temporary.id}; it expires within an hour`));
    }
    for (const target of entry.copy_to) {
      await runGh(["secret", "set", target.secret, "--repo", target.repo], { input: JSON.stringify(keys) });
      log(`${entry.id}: wrote ${target.secret} in ${target.repo} (${entry.servers.length} keys)`);
    }
  }

  /** Servers found by discovery whose Worker does not have the key secret yet. Listed servers are trusted to have it. */
  async function serversWithoutKey(entry) {
    const fresh = entry.servers.filter((s) => s.discovered);
    if (!fresh.length) return [];
    const id = await accountOf();
    const temporary = await createToken({ id: entry.id, permissions: ["Workers Scripts Write"] }, HOUR);
    try {
      await verify(temporary.value);
      const out = [];
      for (const server of fresh) {
        try {
          const { result } = await cf(`/accounts/${id}/workers/scripts/${server.worker}/secrets`, { as: temporary.value });
          if (!result.some((s) => s.name === server.worker_secret)) out.push(server.url);
        } catch (error) {
          if (!/ answered 404/.test(error.message)) throw error;
          // The code asks for a key, but its Worker is not deployed yet: leave it out until it is.
          entry.servers.splice(entry.servers.indexOf(server), 1);
          log(`${entry.id}: ${server.url} left out: the Worker ${server.worker} is not deployed yet`);
        }
      }
      return out;
    } finally {
      await cf(`/accounts/${id}/tokens/${temporary.id}`, { method: "DELETE" }).catch(() => log(`${entry.id}: could not delete the temporary token ${temporary.id}; it expires within an hour`));
    }
  }

  /** One call to api.github.com. Throws with the status, never with the token. */
  async function github(path, { method = "GET", as, body } = {}) {
    const response = await githubFetch(`https://api.github.com${path}`, {
      method,
      headers: { authorization: `Bearer ${as}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "flisk-sh-rotator" },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`GitHub ${method} ${path.split("?")[0]} answered ${response.status}`);
    return response.status === 204 ? null : response.json();
  }

  /** All pages of a list; `pick` takes the items out of one page. */
  async function githubAll(path, as, pick = (page) => page) {
    const all = [];
    for (let page = 1; ; page++) {
      const items = pick(await github(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`, { as }));
      all.push(...items);
      if (items.length < 100) return all;
    }
  }

  /**
   * The App is installed on the whole organization with at least the declared permissions, and can still make a token.
   * Repositories are named only when they are public: the log of this public repository is public too.
   */
  async function checkApp(entry, appId, key) {
    const org = entry.must_reach.slice("org:".length);
    const jwt = await appJwt(appId, key, now);
    const installations = await githubAll("/app/installations", jwt);
    const installation = installations.find((i) => i.account?.login?.toLowerCase() === org.toLowerCase());
    if (!installation) throw new Error(`the App is not installed on ${org}. Install it on all repositories: rotator/setup-app.sh prints the page`);
    if (installation.suspended_at) throw new Error(`the App is suspended on ${org}. Unsuspend it in the organization settings`);
    const weaker = weakerPermissions(entry.permissions, installation.permissions);
    if (weaker.length) throw new Error(`the installation has fewer permissions than targets.json declares: ${weaker.join(", ")}. Accept the new permissions in the organization settings`);
    if (installation.permissions?.administration && !entry.permissions.administration) throw new Error("the installation has the administration permission, which targets.json does not declare. If it is on purpose, declare it there and say why in ADR-0024");
    const { token } = await github(`/app/installations/${installation.id}/access_tokens`, { method: "POST", as: jwt });
    try {
      const covered = new Set((await githubAll("/installation/repositories", token, (page) => page.repositories)).map((r) => r.full_name.toLowerCase()));
      const missing = (await githubAll(`/orgs/${org}/repos?type=all`, token)).filter((r) => !r.archived && !covered.has(r.full_name.toLowerCase()));
      if (missing.length || installation.repository_selection !== "all") {
        const named = missing.filter((r) => !r.private).map((r) => r.full_name);
        const hidden = missing.length - named.length;
        const list = [...named, ...(hidden ? [`${hidden} private`] : [])].join(", ");
        throw new Error(`the App does not reach every repository of ${org}${list ? `: ${list}` : ""}. Set its installation to "All repositories"`);
      }
      return covered.size;
    } finally {
      // The test token lives an hour unless revoked; nobody needs it after this check.
      await github("/installation/token", { method: "DELETE", as: token }).catch(() => log(`${entry.id}: could not revoke the test token; it expires within an hour`));
    }
  }

  /** True when the secret exists in the environment of the repository. */
  async function hasEnvironmentSecret(repo, environment, name) {
    try {
      await runGh(["api", `repos/${repo}/environments/${encodeURIComponent(environment)}/secrets/${name}`]);
      return true;
    } catch (error) {
      if (/HTTP 404/.test(error.stderr ?? "")) return false;
      throw error;
    }
  }

  /**
   * Copies the App ID and key to repositories that lack them, or to all of them when asked by id. A copy with an
   * environment goes only into that environment, and only once lock.mjs has limited it to the default branch (ADR-0031):
   * the key can make tokens with Administration, so no branch other than the default one may be able to read it.
   */
  async function copyApp(entry, values, { all, dryRun }) {
    for (const { repo, environment, branches } of copyTargets(entry)) {
      if (environment && config.discover) {
        const unsafe = await unsafeToStore({ runGh, target: { repo, environment, branches }, trustWritersOf: config.discover.trust_writers_of });
        if (unsafe) throw new Error(`the key of ${entry.id} is not copied to the environment ${environment} of ${repo}: ${unsafe}`);
      }
      for (const name of [entry.app_id_secret, entry.key_secret]) {
        const exists = environment ? await hasEnvironmentSecret(repo, environment, name) : await hasSecret(repo, name);
        if (exists && !all) continue;
        if (!dryRun) await runGh(["secret", "set", name, "--repo", repo, ...(environment ? ["--env", environment] : [])], { input: values[name] });
        log(`${entry.id}: ${dryRun ? "would copy" : "copied"} ${name} to ${repo}${environment ? ` (environment ${environment})` : ""}${exists ? "" : " (it was missing)"}`);
      }
    }
  }

  /**
   * ADR-0028: a new deploy token is proved by the deploy it is for, not by a person. The rotator sends the repository a
   * repository_dispatch event as the GEL App (contents write is all GitHub asks for it), then waits for the runs it
   * started. A failed run makes this run red; a repository with no workflow on the event gets a warning, and its next
   * push proves the token instead.
   */
  async function startDeploy(target) {
    const entry = config.githubApps?.find((a) => a.id === DEPLOY_APP && a.enabled);
    const [appId, key] = entry ? [githubTokens[entry.app_id_secret], githubTokens[entry.key_secret]] : [];
    if (!appId || !key) {
      log(`${target.id}: ${DEPLOY_APP} is not set, so no deploy was started; the next push to ${target.repo} proves the token`);
      return null;
    }
    const [owner, name] = target.repo.split("/");
    const jwt = await appJwt(appId, key, now);
    const installation = (await githubAll("/app/installations", jwt)).find((i) => i.account?.login?.toLowerCase() === owner.toLowerCase());
    if (!installation) throw new Error(`${DEPLOY_APP} is not installed on ${owner}, so no deploy could be started`);
    const { token } = await github(`/app/installations/${installation.id}/access_tokens`, {
      method: "POST",
      as: jwt,
      body: { repositories: [name], permissions: { contents: "write", actions: "read", metadata: "read" } },
    });
    // A second early, so a run GitHub stamps in the same second as the event is not missed.
    const since = new Date(now() - 1000).toISOString().replace(/\.\d+Z$/, "Z");
    await github(`/repos/${target.repo}/dispatches`, { method: "POST", as: token, body: { event_type: DEPLOY_EVENT, client_payload: { target: target.id, secret: target.secret } } });
    log(`${target.id}: started the deploy of ${target.repo} (${DEPLOY_EVENT})`);
    return { target, token, since };
  }

  /**
   * Runs that passed without deploying. A run deployed when a job named like "deploy" passed; with no such job, when a job
   * passed and none was skipped.
   */
  async function runsThatDeployedNothing(d, runs) {
    const idle = [];
    for (const run of runs) {
      const { jobs } = await github(`/repos/${d.target.repo}/actions/runs/${run.id}/jobs?per_page=100`, { as: d.token });
      const named = jobs.filter((j) => /deploy/i.test(j.name));
      const deployed = named.length ? named.some((j) => j.conclusion === "success") : jobs.some((j) => j.conclusion === "success") && !jobs.some((j) => j.conclusion === "skipped");
      if (!deployed) idle.push(run);
    }
    return idle;
  }

  /** Waits for every started deploy. Returns the ids whose deploy failed or never finished. */
  async function proveDeploys(started) {
    const failed = [];
    const pending = new Map(started.map((d) => [d.target.id, { ...d, seen: false }]));
    const begun = now();
    while (pending.size) {
      await wait(DEPLOY_POLL_MS);
      const waited = now() - begun;
      for (const [id, d] of pending) {
        try {
          const { workflow_runs: runs } = await github(`/repos/${d.target.repo}/actions/runs?event=repository_dispatch&created=${encodeURIComponent(`>=${d.since}`)}&per_page=20`, { as: d.token });
          if (!runs.length) {
            if (waited < DEPLOY_START_MS) continue;
            log(`::warning::${id}: no workflow in ${d.target.repo} runs on repository_dispatch ${DEPLOY_EVENT}, so nothing proved the new token. Add the event to its deploy workflow (flisk-sh/secrets AGENTS.md)`);
            pending.delete(id);
            continue;
          }
          if (runs.some((r) => r.status !== "completed")) {
            if (waited < DEPLOY_FINISH_MS) continue;
            failed.push(`${id} deploy`);
            log(`${id}: FAILED, the deploy of ${d.target.repo} did not finish within ${DEPLOY_FINISH_MS / 60_000} minutes: ${runs[0].html_url}`);
            pending.delete(id);
            continue;
          }
          const bad = runs.filter((r) => !["success", "neutral"].includes(r.conclusion));
          const idle = bad.length ? [] : await runsThatDeployedNothing(d, runs);
          if (bad.length) {
            failed.push(`${id} deploy`);
            log(`${id}: FAILED, the deploy with the new ${d.target.secret} did not pass: ${bad.map((r) => r.html_url).join(", ")}`);
          } else if (idle.length === runs.length) {
            // A green run whose deploy job was skipped proves nothing: the workflow's conditions do not accept the event.
            failed.push(`${id} deploy`);
            log(`${id}: FAILED, the run on ${DEPLOY_EVENT} skipped its deploy job, so nothing proved the new ${d.target.secret}: ${idle.map((r) => r.html_url).join(", ")}. GEL's Ensure deploy event job rewrites the conditions`);
          } else {
            log(`${id}: the deploy of ${d.target.repo} passed with the new ${d.target.secret}: ${runs.map((r) => r.html_url).join(", ")}`);
          }
          pending.delete(id);
        } catch (error) {
          failed.push(`${id} deploy`);
          log(`${id}: FAILED, could not read the deploy of ${d.target.repo}: ${error.message}`);
          pending.delete(id);
        }
      }
    }
    for (const d of started) await github("/installation/token", { method: "DELETE", as: d.token }).catch(() => {});
    return failed;
  }

  function select(only) {
    if (config.githubTokens?.some((g) => g.id === only)) return [];
    const app = config.githubApps?.find((a) => a.id === only);
    if (app && !app.enabled) throw new Error(`${only} is off in targets.json; set enabled to true first`);
    if (app) return [];
    if (config.workerApps?.some((a) => a.id === only)) return [];
    if (config.mcpProbeKeys?.some((p) => p.id === only)) return [];
    if (config.serviceKeys?.some((k) => k.id === only)) return [];
    if (config.providerKeys?.some((k) => k.id === only)) return [];
    if (config.secretCopies?.some((k) => k.id === only)) return [];
    if (config.onceKeys?.some((k) => k.id === only)) return [];
    if (config.pageChecks?.some((e) => e.id === only)) return [];
    if (config.dnsRecords?.some((e) => e.id === only)) return [];
    if (config.zoneSettings?.some((e) => e.id === only)) return [];
    if (config.mailForwards?.some((e) => e.id === only)) return [];
    const picked = only ? config.targets.filter((t) => t.id === only) : config.targets;
    if (only && !picked.length) throw new Error(`No target called "${only}" in targets.json`);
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
    async run({ only, force = false, leaked = false, dryRun = false } = {}) {
      if (leaked && !config.serviceKeys?.some((k) => k.id === only)) throw new Error("--leaked needs --only with an id from serviceKeys");
      const failed = [];
      if (config.discover && !discovered) {
        discovered = true;
        try {
          const zoneNames = [];
          for (let page = 1; ; page++) {
            const { result } = await cf(`/zones?per_page=50&page=${page}`);
            zoneNames.push(...result.map((z) => z.name));
            if (result.length < 50) break;
          }
          await discover({ config, runGh, zoneNames, log, home: process.env.GITHUB_REPOSITORY || "flisk-sh/secrets" });
        } catch (error) {
          failed.push("discover");
          log(`discover: FAILED, ${error.message}`);
        }
      }
      const targets = select(only);
      const picked = (config.githubTokens ?? []).filter((g) => !only || g.id === only);
      const id = await accountOf();
      const tokens = targets.length ? await listTokens() : [];
      const deploys = [];
      for (const target of targets) {
        if (!target.enabled) {
          log(`${target.id}: off`);
          continue;
        }
        try {
          // First, so that a deploy started below already has it, and a repository that keeps its own token gets it too.
          if (target.private) await addAccountId(target, dryRun);
          const { reason, stale, age } = await decide(target, tokens, force);
          // A repository found by discovery that already has a secret made by hand keeps it: replacing it with a token
          // derived from its Wrangler config could break a deploy that needs more. Delete that secret to hand it over.
          if (target.discovered && reason === "no token from this tool exists yet") {
            log(`${target.id}: ${target.repo} keeps its own ${target.secret}; delete it there to let the rotator make one`);
            continue;
          }
          if (reason) {
            if (!dryRun) await replace(target, reason);
            log(`${target.id}: ${dryRun ? "would replace" : "replaced"} ${target.secret} in ${target.repo} (${reason})`);
            if (!dryRun) {
              try {
                const started = await startDeploy(target);
                if (started) deploys.push(started);
              } catch (error) {
                failed.push(`${target.id} deploy`);
                log(`${target.id}: FAILED, could not start the deploy of ${target.repo}: ${error.message}`);
              }
            }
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
      for (const entry of picked) {
        const value = githubTokens[entry.from];
        try {
          if (!value && !only) {
            log(`${entry.id}: ${entry.from} is not set yet. Run rotator/github-token.sh once.`);
            continue;
          }
          if (!value) throw new Error(`${entry.from} is not set. Run rotator/github-token.sh`);
          log(`${entry.id}: ok, ${await checkGitHubToken(value, { fetch: githubFetch, now })}`);
          // Each copy makes a new version of the Worker, so the daily run only checks.
          if (only || force) {
            if (dryRun) log(`${entry.id}: would copy it to ${entry.workers.join(", ")}`);
            else await copyToWorkers(entry, value);
          }
        } catch (error) {
          failed.push(entry.id);
          log(`${entry.id}: FAILED, ${error.message}`);
        }
      }
      const apps = (config.githubApps ?? []).filter((a) => !only || a.id === only);
      for (const entry of apps) {
        if (!entry.enabled) {
          log(`${entry.id}: off`);
          continue;
        }
        try {
          const [appId, key] = [githubTokens[entry.app_id_secret], githubTokens[entry.key_secret]];
          // Until a person has made the App, the daily run waits for it; the first run after that checks and copies.
          if ((!appId || !key) && !only) {
            log(`${entry.id}: ${entry.app_id_secret} and ${entry.key_secret} are not set yet. Run rotator/setup-app.sh once.`);
            continue;
          }
          if (!appId || !key) throw new Error(`${entry.app_id_secret} or ${entry.key_secret} is not set. Run rotator/setup-app.sh`);
          log(`${entry.id}: ok, installed on ${await checkApp(entry, appId, key)} repositories with the declared permissions, test token made and revoked`);
          // Copies only what is missing: an existing copy is the same key, and writing it again changes nothing.
          await copyApp(entry, { [entry.app_id_secret]: appId, [entry.key_secret]: key }, { all: only === entry.id, dryRun });
        } catch (error) {
          failed.push(entry.id);
          log(`${entry.id}: FAILED, ${error.message}`);
        }
      }
      // The Apps that people install and a Worker signs in with (ADR-0040).
      const workerApps = (config.workerApps ?? []).filter((a) => !only || a.id === only);
      for (const entry of workerApps) {
        try {
          await giveWorkerApp(entry, { values: githubTokens, appJwt, withSecrets: (work) => withWorkerSecrets(entry.id, work), fetch: githubFetch, copyAll: only === entry.id, dryRun, now, log });
        } catch (error) {
          failed.push(entry.id);
          log(`${entry.id}: FAILED, ${error.message}`);
        }
      }
      // Probe keys are never replaced on a schedule (ADR-0025): a key only opens the handshake and tools/list, and a
      // replacement would leave GEL and the Worker with different keys for a while. They are made when a copy is missing,
      // or when a run names the entry and forces it.
      const probes = (config.mcpProbeKeys ?? []).filter((p) => !only || p.id === only);
      for (const entry of probes) {
        try {
          const missing = [];
          for (const target of entry.copy_to) if (!(await hasSecret(target.repo, target.secret))) missing.push(`${target.secret} in ${target.repo}`);
          const unkeyed = await serversWithoutKey(entry);
          const reason = missing.length
            ? `missing: ${missing.join(", ")}`
            : unkeyed.length
              ? `new server: ${unkeyed.join(", ")}`
              : only === entry.id && force
                ? "--force"
                : "";
          if (!reason) {
            log(`${entry.id}: ok, ${entry.copy_to.length} copies exist, ${entry.servers.length} servers`);
            continue;
          }
          if (dryRun) log(`${entry.id}: would make new keys for ${entry.servers.length} servers (${reason})`);
          else {
            await makeProbeKeys(entry);
            log(`${entry.id}: made new keys (${reason})`);
          }
        } catch (error) {
          failed.push(entry.id);
          log(`${entry.id}: FAILED, ${error.message}`);
        }
      }
      // The keys services sign their calls with (ADR-0033), all with one Cloudflare token that lives for this step.
      const signers = (config.serviceKeys ?? []).filter((k) => !only || k.id === only);
      if (signers.length) {
        try {
          await withWorkerSecrets("service-keys", async (secrets) => {
            for (const entry of signers) {
              try {
                await rotateServiceKey(entry, { secrets, github: repoSecrets, rotateAfterDays: config.rotateAfterDays, graceHours: config.graceHours, force: force && only === entry.id, leaked, dryRun, now, wait, fetch: serviceFetch, log });
              } catch (error) {
                failed.push(entry.id);
                log(`${entry.id}: FAILED, ${error.message}`);
              }
            }
          });
        } catch (error) {
          failed.push("service-keys");
          log(`service-keys: FAILED, ${error.message}`);
        }
      }
      // Keys at outside providers that let a program make them (ADR-0036).
      const providers = (config.providerKeys ?? []).filter((k) => !only || k.id === only);
      for (const entry of providers) {
        const key = githubTokens[entry.from];
        if (!key) {
          // Yellow, not red: nothing can be done before a person has made the management key once.
          log(`::warning::${entry.id}: ${entry.from} is not set, so nothing replaces the keys of ${entry.copies.map(placeOf).join(", ")}. Run rotator/openrouter.sh once.`);
          continue;
        }
        try {
          const failures = await withWorkerSecrets("provider-keys", (secrets) =>
            rotateProviderKeys(entry, { key, secrets, github: repoSecrets, rotateAfterDays: config.rotateAfterDays, expiresAfterDays: config.expiresAfterDays, graceHours: config.graceHours, warnDays: WARN_DAYS, force: force && only === entry.id, dryRun, now, wait, fetch: serviceFetch, log }),
          );
          if (failures.length) throw new Error(failures.join("; "));
        } catch (error) {
          failed.push(entry.id);
          log(`${entry.id}: FAILED, ${error.message}`);
        }
      }
      // Secrets a Worker encrypts its data with (ADR-0045).
      const once = (config.onceKeys ?? []).filter((k) => !only || k.id === only);
      if (once.length) {
        try {
          await withWorkerSecrets("once-keys", async (secrets) => {
            for (const entry of once) {
              try {
                await makeOnce(entry, { secrets, dryRun, log });
              } catch (error) {
                failed.push(entry.id);
                log(`${entry.id}: FAILED, ${error.message}`);
              }
            }
          });
        } catch (error) {
          failed.push("once-keys");
          log(`once-keys: FAILED, ${error.message}`);
        }
      }
      // Organization secrets a repository may only read from a limited environment (ADR-0041).
      const copies = (config.secretCopies ?? []).filter((e) => !only || e.id === only);
      for (const entry of copies) {
        const value = githubTokens[entry.from];
        if (!value) {
          // Yellow, not red: the next scheduled run grants this repository the organization secret (grants.mjs).
          log(`::warning::${entry.id}: ${entry.from} is not readable here yet, so nothing was copied. The next scheduled run grants it.`);
          continue;
        }
        try {
          await copySecret(entry, { value, runGh, trustWritersOf: config.discover.trust_writers_of, log, dryRun });
        } catch (error) {
          failed.push(entry.id);
          log(`${entry.id}: FAILED, ${error.message}`);
        }
      }
      // Zone firewall rules must not stop the paths listed in openPaths before the Worker runs (ADR-0029).
      const open = (config.openPaths ?? []).filter((e) => !only || e.id === only);
      // A browser check in front of the pages a scraper walks (ADR-0037).
      const checks = (config.pageChecks ?? []).filter((e) => !only || e.id === only);
      // DNS records that are written in targets.json (ADR-0038).
      const records = (config.dnsRecords ?? []).filter((e) => !only || e.id === only);
      // Zone settings that are written in targets.json (ADR-0039).
      const settings = (config.zoneSettings ?? []).filter((e) => !only || e.id === only);
      // Mail addresses that are written in targets.json (ADR-0046).
      const forwards = (config.mailForwards ?? []).filter((e) => !only || e.id === only);
      const zoneRules = [...open.map((e) => [e, enforceOpenPaths, "Zone WAF Write"]), ...checks.map((e) => [e, enforcePageCheck, "Zone WAF Write"]), ...records.map((e) => [e, enforceDnsRecord, "DNS Write"]), ...settings.map((e) => [e, enforceZoneSetting, "Zone Settings Write"]), ...forwards.map((e) => [e, enforceMailForward, "Email Routing Rules Write"])];
      for (const [entry, enforce, permission] of zoneRules) {
        try {
          const id = await accountOf();
          await enforce(entry, {
            cf,
            zone,
            log,
            dryRun,
            mint: async () => {
              const t = await createToken({ id: entry.id, permissions: [permission], zones: entry.zones ?? [...new Set([entry.zone, ...(entry.like ? [entry.like.split("@")[1]] : [])])] }, HOUR);
              await verify(t.value);
              return t;
            },
            drop: (t) => cf(`/accounts/${id}/tokens/${t.id}`, { method: "DELETE" }).catch(() => log(`${entry.id}: could not delete the temporary token ${t.id}; it expires within an hour`)),
          });
        } catch (error) {
          failed.push(entry.id);
          log(`${entry.id}: FAILED, ${error.message}`);
        }
      }
      if (deploys.length) failed.push(...(await proveDeploys(deploys)));
      if (failed.length) throw new Error(`${failed.length} of ${targets.length + picked.length + apps.length + workerApps.length + probes.length + signers.length + providers.length + copies.length + zoneRules.length + (config.discover ? 1 : 0)} targets failed: ${failed.join(", ")}`);
    },
  };
}

async function main([command, ...flags]) {
  const only = flags.includes("--only") ? flags[flags.indexOf("--only") + 1] : undefined;
  if (!["check", "plan", "run"].includes(command) || (flags.includes("--only") && !only)) {
    throw new Error("Usage: rotate.mjs check | plan | run [--only <id>] [--force] [--leaked]");
  }
  const token = process.env.CLOUDFLARE_PARENT_TOKEN;
  if (!token) throw new Error("CLOUDFLARE_PARENT_TOKEN is not set. Run rotator/setup.sh once.");
  const config = JSON.parse(readFileSync(new URL("targets.json", import.meta.url), "utf8"));
  const rotator = createRotator({ config, cf: cloudflare({ token }), accountId: process.env.CLOUDFLARE_ACCOUNT_ID, githubTokens: process.env });
  if (command === "check") await rotator.check();
  else await rotator.run({ only, force: flags.includes("--force"), leaked: flags.includes("--leaked"), dryRun: command === "plan" });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
