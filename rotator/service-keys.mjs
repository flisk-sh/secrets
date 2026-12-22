// Makes and replaces the keys Flisk services sign their calls with (ADR-0033; the calls are standard JWTs, connectors ADR 0129). One key pair per caller: the private
// half goes into the caller's Worker, the public half into every Worker it calls. Neither is stored here or logged.
// The names of the Worker secrets end in the time the key was made, and are the only state:
//
//   the caller          FS1_KEY_<time>             it signs with the newest one
//   the called service  FS1_PUB_<CALLER>_<time>    it accepts every one it has
import { randomUUID } from "node:crypto";

/** The path fleet answers a test call on. The name is older than the JWTs. */
const CHECK_PATH = "/fs1/check";
const TOKEN_TYPE = "flisk-service+jwt";
const TOKEN_SECONDS = 60;
const base64url = (value) => Buffer.from(value).toString("base64url");

/**
 * One standard JWT (EdDSA) for a test call, as the services check it: flisk-sh/connectors worker/src/service-jwt.js. The
 * rotator has no dependencies, so it signs with Node's own crypto. privateKey is PKCS#8 as base64url; now is unix seconds.
 */
export async function signCheckJwt({ iss, kid, aud, login }, privateKey, now) {
  const iat = Math.floor(now);
  const input = [
    { alg: "EdDSA", typ: TOKEN_TYPE, kid },
    { act: { sub: iss }, scope: "check", why: "cleanup", iss, sub: login, aud, iat, exp: iat + TOKEN_SECONDS, jti: randomUUID() },
  ]
    .map((part) => base64url(JSON.stringify(part)))
    .join(".");
  const key = await crypto.subtle.importKey("pkcs8", Buffer.from(privateKey, "base64url"), "Ed25519", false, ["sign"]);
  return `${input}.${base64url(await crypto.subtle.sign("Ed25519", key, Buffer.from(input)))}`;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CHECK_TRIES = 24;
const CHECK_WAIT_MS = 5_000;
/** A new secret reaches Cloudflare's locations one after the other, so one good answer is not enough. */
const CHECK_PASSES = 3;
const PRIVATE = "FS1_KEY_";
const publicPrefix = (caller) => `FS1_PUB_${caller.toUpperCase().replace(/-/g, "_")}_`;

const ENTRY_KEYS = ["id", "caller", "worker", "githubRepo", "githubSecrets", "calls"];
const CALL_KEYS = ["worker", "url"];

/** "202612210923", in UTC. */
export const keyTime = (ms) => new Date(ms).toISOString().replace(/\D/g, "").slice(0, 12);
const madeAt = (time) => Date.parse(time.replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)$/, "$1-$2-$3T$4:$5:00Z"));

export function validateServiceKeys(entries, { problems, ids, unknown }) {
  const callers = new Set();
  for (const e of entries) {
    unknown(e, ENTRY_KEYS, `"${e.id}"`);
    if (!/^[a-z0-9-]+$/.test(e.id ?? "")) problems.push(`service key id "${e.id}" must be lowercase letters, digits and dashes`);
    if (ids.has(e.id)) problems.push(`id "${e.id}" is used twice`);
    ids.add(e.id);
    // The private half goes into a Worker (worker), or for a test that runs in GitHub Actions into the repository's secrets (githubRepo).
    if (Boolean(e.worker) === Boolean(e.githubRepo)) problems.push(`"${e.id}" needs exactly one of worker and githubRepo`);
    if (e.worker && !/^[a-z0-9-]+$/.test(e.worker)) problems.push(`"${e.id}" needs worker in lowercase letters, digits and dashes`);
    if (!/^[a-z0-9-]+$/.test(e.caller ?? "")) problems.push(`"${e.id}" needs caller in lowercase letters, digits and dashes`);
    if (e.githubRepo) {
      if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(e.githubRepo)) problems.push(`"${e.id}" needs githubRepo as owner/name`);
      for (const k of ["kid", "key"]) if (!/^[A-Z][A-Z0-9_]*$/.test(e.githubSecrets?.[k] ?? "")) problems.push(`"${e.id}" needs githubSecrets.${k} as a secret name in capitals`);
      unknown(e.githubSecrets ?? {}, ["kid", "key"], `githubSecrets of "${e.id}"`);
    }
    // Two entries for one caller would each delete the other's keys.
    if (callers.has(e.caller)) problems.push(`caller "${e.caller}" is used twice`);
    callers.add(e.caller);
    if (!e.calls?.length) problems.push(`"${e.id}" needs at least one service in calls`);
    for (const c of e.calls ?? []) {
      unknown(c, CALL_KEYS, `a service in "${e.id}"`);
      if (!/^[a-z0-9-]+$/.test(c.worker ?? "")) problems.push(`"${e.id}" needs each service's worker as a Worker name`);
      if (!/^https:\/\/[a-z0-9.-]+$/.test(c.url ?? "")) problems.push(`"${e.id}" needs each service's url as https://host, without a path`);
    }
    if (new Set((e.calls ?? []).map((c) => c.worker)).size !== (e.calls ?? []).length) problems.push(`"${e.id}" lists a service twice`);
  }
}

async function makePair() {
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const text = async (format, key) => Buffer.from(await crypto.subtle.exportKey(format, key)).toString("base64url");
  return { privateKey: await text("pkcs8", pair.privateKey), publicKey: await text("raw", pair.publicKey) };
}

/**
 * One caller. `secrets` lists, sets and deletes secrets of a Worker. Returns nothing; throws when a step fails, and the
 * caller then still has its old key, which still works.
 */
export async function rotateServiceKey(entry, { secrets, github, rotateAfterDays, graceHours, force, leaked, dryRun, now, wait, fetch: doFetch, log }) {
  const prefix = publicPrefix(entry.caller);
  const times = (names, start) => names.filter((n) => n.startsWith(start) && /^\d{12}$/.test(n.slice(start.length))).map((n) => n.slice(start.length));
  const newestOf = (list) => list.reduce((newest, t) => (t > newest ? t : newest), "");

  const services = [];
  for (const c of entry.calls) services.push({ ...c, has: times(await secrets.list(c.worker), prefix) });
  // A Worker lists its private keys by name. A GitHub secret has no time in its name and its value cannot be read, so for a
  // repository the newest public key stands for the private one, as long as both secrets exist; when one is missing there is none.
  const inGithub = entry.githubRepo ? (await github.has(entry.githubRepo, entry.githubSecrets.kid)) && (await github.has(entry.githubRepo, entry.githubSecrets.key)) : false;
  const held = entry.githubRepo ? (inGithub ? [...new Set(services.flatMap((s) => s.has))].sort().slice(-1) : []) : times(await secrets.list(entry.worker), PRIVATE);

  const remove = async (worker, name, why) => {
    if (!dryRun) await secrets.remove(worker, name);
    log(`${entry.id}: ${dryRun ? "would delete" : "deleted"} ${name} from the Worker ${worker} (${why})`);
  };

  // A run that stopped halfway left a public key whose private half is gone.
  for (const s of services) {
    for (const time of s.has.filter((t) => !held.includes(t))) await remove(s.worker, prefix + time, "no caller has its private key");
    s.has = s.has.filter((t) => held.includes(t));
  }

  const current = newestOf(held);
  const age = current ? now() - madeAt(current) : 0;
  const lacking = services.filter((s) => !s.has.includes(current)).map((s) => s.worker);
  const reason = leaked
    ? "--leaked"
    : force
      ? "--force"
      : !current
        ? "it has no key yet"
        : lacking.length
          ? `${lacking.join(", ")} does not know its key`
          : age >= rotateAfterDays * DAY
            ? `${Math.floor(age / DAY)} days old`
            : "";

  if (!reason) {
    log(`${entry.id}: ok, ${Math.floor(age / DAY)} days old, next in ${Math.ceil(rotateAfterDays - age / DAY)} days`);
    if (age < graceHours * HOUR) return;
    for (const time of held.filter((t) => t !== current)) {
      // The caller first: it must never hold a key the services no longer accept.
      if (!entry.githubRepo) await remove(entry.worker, PRIVATE + time, "replaced");
      for (const s of services) if (s.has.includes(time)) await remove(s.worker, prefix + time, "replaced");
    }
    return;
  }
  if (dryRun) {
    log(`${entry.id}: would make a new key for ${entry.caller} (${reason})`);
    return;
  }

  const time = keyTime(now());
  if (time <= current) throw new Error(`its key ${current} is as new as this run. Try again in a minute`);
  const pair = await makePair();
  try {
    for (const s of services) await secrets.set(s.worker, prefix + time, pair.publicKey);
    for (const s of services) await proveKey(entry, s, { time, privateKey: pair.privateKey, now, wait, doFetch });
  } catch (error) {
    // Nobody has the private half, so the public one is of no use. The next run removes what is left here.
    for (const s of services) await secrets.remove(s.worker, prefix + time).catch(() => {});
    throw leaked ? new Error(`${error.message}. THE LEAKED KEY STILL WORKS: run it again, or delete ${prefix}* from ${services.map((s) => s.worker).join(", ")}`) : error;
  }
  // When this fails the caller may have the key all the same, so the public half stays; the next run sorts it out.
  if (entry.githubRepo) {
    try {
      await github.set(entry.githubRepo, entry.githubSecrets.kid, time);
      await github.set(entry.githubRepo, entry.githubSecrets.key, pair.privateKey);
    } catch (error) {
      // The test would hold a key fleet does not know, so fleet must not keep this one either.
      for (const s of services) await secrets.remove(s.worker, prefix + time).catch(() => {});
      throw error;
    }
  } else await secrets.set(entry.worker, PRIVATE + time, pair.privateKey);
  log(`${entry.id}: made the key ${time} for ${entry.caller}, accepted by ${services.map((s) => s.worker).join(", ")} (${reason})`);

  if (!leaked) return;
  // The services first: that is what stops whoever has the leaked key.
  for (const s of services) for (const old of s.has) await remove(s.worker, prefix + old, "leaked");
  if (!entry.githubRepo) for (const old of held) await remove(entry.worker, PRIVATE + old, "leaked");
}

/** Signs a test call with the new key until the service accepts it a few times in a row, or for two minutes. */
async function proveKey(entry, service, { time, privateKey, now, wait, doFetch }) {
  let passes = 0;
  let last;
  for (let attempt = 1; attempt <= CHECK_TRIES; attempt++) {
    const token = await signCheckJwt({ iss: entry.caller, kid: time, aud: service.url, login: "flisk-rotator" }, privateKey, now() / 1000);
    last = await doFetch(service.url + CHECK_PATH, {
      headers: { authorization: `Bearer ${token}`, "user-agent": "flisk-sh-rotator" },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    }).then((r) => r.status, (error) => error.name);
    passes = last === 204 ? passes + 1 : 0;
    if (passes === CHECK_PASSES) return;
    await wait(CHECK_WAIT_MS);
  }
  const hint = last === 401 ? "it refuses the key" : `expected 204 from ${CHECK_PATH}`;
  throw new Error(`${service.worker} answered ${last} to a test call with the new key (${hint}), so ${entry.caller} did not get it`);
}
