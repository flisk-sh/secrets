// Makes and replaces the keys our Workers use at an outside provider that lets a program make keys (ADR-0036). Today:
// OpenRouter. A person makes one management key; it can make and delete keys, and cannot run a model. Every Worker in
// `copies` gets a key of its own, so one can be withdrawn without the others. A copy can also be a repository (`githubRepo`),
// for a test that a workflow there runs.
//
// The provider's own list of keys is the only state. The name says whose key it is and when it was made:
//
//   rotator/<id>/<worker>/<time>            stored in the Worker
//   rotator/<id>/<worker>/<time>/pending    made, but the run stopped before it knew the Worker has it
//
// For a repository <worker> is "github:owner/name". No Worker can have that name, so neither finds the other's keys.
import { keyTime } from "./service-keys.mjs";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const PENDING = "/pending";
const TRIES = 5;
const PAGE = 100;

const ENTRY_KEYS = ["id", "provider", "from", "monthlyLimitUsd", "copies"];
const COPY_KEYS = ["worker", "githubRepo", "secret"];
const SETUP = "Run rotator/openrouter.sh";

/** Where a copy's key goes, as it stands in the key's name and in the log. */
export const placeOf = (copy) => copy.worker ?? `github:${copy.githubRepo}`;

const madeAt = (time) => Date.parse(time.replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)$/, "$1-$2-$3T$4:$5:00Z"));

/** What this file needs from a provider. Errors carry the status only: an answer could name the key. */
export const PROVIDERS = {
  openrouter({ key, fetch: doFetch }) {
    const call = async (path, { method = "GET", body, as = key } = {}) => {
      const response = await doFetch(`https://openrouter.ai/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${as}`, "content-type": "application/json", "user-agent": "flisk-sh-rotator" },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw Object.assign(new Error(`OpenRouter ${method} ${path.split("?")[0].replace(/^(\/keys\/).+/, "$1<hash>")} answered ${response.status}`), { status: response.status });
      return response.json().catch(() => ({}));
    };
    return {
      /** Says when the management key ends, in ms, or null when it has no end. */
      async checkManager() {
        const { data } = await call("/key").catch((error) => {
          throw error.status === 401 ? new Error(`OpenRouter refuses the management key (expired or deleted). ${SETUP}`) : error;
        });
        if (!data?.is_management_key && !data?.is_provisioning_key) throw new Error(`the key is not a management key, so it cannot make keys. ${SETUP}`);
        return data.expires_at ? Date.parse(data.expires_at) : null;
      },
      async list() {
        const all = [];
        for (;;) {
          const { data } = await call(`/keys?include_disabled=true&offset=${all.length}`);
          all.push(...data.map((k) => ({ ref: k.hash, name: k.name ?? "", disabled: Boolean(k.disabled) })));
          if (data.length < PAGE) return all;
        }
      },
      async create({ name, expiresAt, monthlyLimitUsd }) {
        const answer = await call("/keys", {
          method: "POST",
          body: { name, limit: monthlyLimitUsd, limit_reset: "monthly", expires_at: new Date(expiresAt).toISOString().replace(/\.\d+Z$/, "Z") },
        });
        return { ref: answer.data.hash, value: answer.key };
      },
      rename: (ref, name) => call(`/keys/${ref}`, { method: "PATCH", body: { name } }),
      remove: (ref) => call(`/keys/${ref}`, { method: "DELETE" }),
      works: (value) => call("/key", { as: value }),
    };
  },
};

export function validateProviderKeys(entries, { problems, ids, unknown }) {
  const places = new Set();
  for (const e of entries) {
    unknown(e, ENTRY_KEYS, `"${e.id}"`);
    if (!/^[a-z0-9-]+$/.test(e.id ?? "")) problems.push(`provider key id "${e.id}" must be lowercase letters, digits and dashes`);
    if (ids.has(e.id)) problems.push(`id "${e.id}" is used twice`);
    ids.add(e.id);
    if (!Object.hasOwn(PROVIDERS, e.provider ?? "")) problems.push(`"${e.id}" needs provider as one of ${Object.keys(PROVIDERS).join(", ")}`);
    if (!/^[A-Z][A-Z0-9_]*$/.test(e.from ?? "")) problems.push(`"${e.id}" needs from in CAPITALS`);
    // A leaked key must not be able to spend more than this.
    if (!(e.monthlyLimitUsd > 0)) problems.push(`"${e.id}" needs monthlyLimitUsd above 0`);
    if (!e.copies?.length) problems.push(`"${e.id}" needs at least one Worker or repository in copies`);
    for (const c of e.copies ?? []) {
      unknown(c, COPY_KEYS, `a copy of "${e.id}"`);
      if (Boolean(c.worker) === Boolean(c.githubRepo)) problems.push(`"${e.id}" needs exactly one of worker and githubRepo in each copy`);
      if (c.worker && !/^[a-z0-9-]+$/.test(c.worker)) problems.push(`"${e.id}" needs each copy's worker as a Worker name`);
      if (c.githubRepo && !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(c.githubRepo)) problems.push(`"${e.id}" needs each copy's githubRepo as owner/name`);
      if (!/^[A-Z][A-Z0-9_]*$/.test(c.secret ?? "")) problems.push(`"${e.id}" needs each copy's secret in CAPITALS`);
      // The key's name holds the place and not the secret, so a second secret there would share, and delete, its keys.
      const place = placeOf(c);
      if (places.has(`${e.id} ${place}`)) problems.push(`"${e.id}" lists ${place} twice`);
      places.add(`${e.id} ${place}`);
    }
  }
}

/**
 * One provider. `secrets` lists and sets secrets of a Worker and lists the Workers; `github` does it for a repository. Returns the places that failed, as
 * messages; throws when nothing could be done. A place whose replacement fails keeps the key it has.
 */
export async function rotateProviderKeys(entry, { key, secrets, github, rotateAfterDays, expiresAfterDays, graceHours, warnDays, force, dryRun, now, wait, fetch, log }) {
  const provider = PROVIDERS[entry.provider]({ key, fetch });
  const failures = [];
  const ends = await provider.checkManager();
  const keys = await provider.list();

  for (const copy of entry.copies) {
    try {
      await rotateCopy(copy);
    } catch (error) {
      failures.push(`${placeOf(copy)}: ${error.message}`);
    }
  }
  // The same secret in a Worker nobody listed is a key made by hand: it ends one day and nothing here would know.
  const names = new Set(entry.copies.filter((c) => c.worker).map((c) => c.secret));
  for (const worker of names.size ? await secrets.workers() : []) {
    if (entry.copies.some((c) => c.worker === worker)) continue;
    const found = (await secrets.list(worker)).filter((n) => names.has(n));
    if (found.length) log(`::warning::${entry.id}: a Worker that is not in its copies has ${found.join(", ")}, made by hand. Add it to rotator/targets.json, so that it is replaced in time`);
  }
  // Last, so that the Workers get fresh keys even in the run that asks for a new management key.
  if (ends !== null) {
    const days = Math.floor((ends - now()) / DAY);
    if (days < warnDays) failures.push(`the management key ends in ${days} days. ${SETUP}`);
  }
  return failures;

  async function rotateCopy(copy) {
    const { worker, githubRepo, secret } = copy;
    const place = placeOf(copy);
    const prefix = `rotator/${entry.id}/${place}/`;
    const own = keys.filter((k) => k.name.startsWith(prefix)).map((k) => ({ ...k, time: k.name.slice(prefix.length).replace(PENDING, ""), pending: k.name.endsWith(PENDING) }));
    const stored = own.filter((k) => !k.pending && !k.disabled && /^\d{12}$/.test(k.time)).sort((a, b) => b.time.localeCompare(a.time));
    const current = stored[0];
    const age = current ? now() - madeAt(current.time) : 0;
    const has = githubRepo ? await github.has(githubRepo, secret) : (await secrets.list(worker)).includes(secret);
    const reason = own.some((k) => k.pending)
      ? "the last run stopped halfway"
      : !current
        ? has ? "its key was made by hand" : "it has no key yet"
        : !has
          ? "its key was deleted there"
          : age >= rotateAfterDays * DAY
            ? `${Math.floor(age / DAY)} days old`
            : force ? "--force" : "";

    if (!reason) {
      log(`${entry.id}: ${place} ok, ${Math.floor(age / DAY)} days old, next in ${Math.ceil(rotateAfterDays - age / DAY)} days`);
      if (age < graceHours * HOUR) return;
      for (const old of own.filter((k) => k !== current)) await remove(old, "replaced");
      return;
    }
    if (dryRun) return log(`${entry.id}: would give ${place} a new ${secret} (${reason})`);

    const time = keyTime(now());
    if (own.some((k) => k.time === time)) throw new Error("its last key is as new as this run. Try again in a minute");
    const fresh = await provider.create({ name: prefix + time + PENDING, expiresAt: now() + expiresAfterDays * DAY, monthlyLimitUsd: entry.monthlyLimitUsd });
    try {
      await prove(fresh.value);
    } catch (error) {
      await provider.remove(fresh.ref).catch(() => log(`${entry.id}: could not delete the unused key ${prefix}${time}`));
      throw error;
    }
    // From here on the place may have the new key even when a call fails, so the key stays. Its name still says
    // "pending", and the next run then makes another one before it deletes this.
    await (githubRepo ? github.set(githubRepo, secret, fresh.value) : secrets.set(worker, secret, fresh.value));
    await provider.rename(fresh.ref, prefix + time);
    log(`${entry.id}: gave ${place} a new ${secret} (${reason})`);
    for (const old of own.filter((k) => k.pending)) await remove(old, "left by a run that stopped halfway");
  }

  async function remove(old, why) {
    if (!dryRun) await provider.remove(old.ref);
    log(`${entry.id}: ${dryRun ? "would delete" : "deleted"} the key ${old.name} (${why})`);
  }

  async function prove(value) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await provider.works(value);
      } catch (error) {
        if (attempt === TRIES) throw new Error(`the new key does not work (${error.message}), so the old one stays`);
        await wait(attempt * 2000);
      }
    }
  }
}
