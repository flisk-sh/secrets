// GitHub Apps that people outside flisk-sh install, and that one of our Workers signs in with (ADR-0040). A person makes
// each App once with the workflow setup-app.yml (ADR-0043) or rotator/setup-app.sh, which save its values in the rotation environment. This file checks them at
// GitHub and gives them to the Worker. It never makes or replaces them: GitHub has no API for that.
//
// Two kinds of App, by what the Worker proves itself with:
//
//   client_secret   people sign in, and the Worker acts as them        <from>_CLIENT_ID, <from>_CLIENT_SECRET, <from>_SLUG
//   private_key     the Worker makes its own short tokens              <from>_ID, <from>_PRIVATE_KEY, <from>_SLUG
export const KINDS = { client_secret: ["slug", "client_id", "client_secret"], private_key: ["slug", "id", "private_key"] };
const KEYS = ["id", "from", "proof", "worker", "secrets", "permissions"];
// GitHub refuses it as unknown when the client ID and secret are right.
const NO_TOKEN = `ghu_${"0".repeat(36)}`;
const SETUP = "Run the workflow setup-app.yml";

/** The name of a value in the rotation environment. */
export const savedAs = (entry, field) => `${entry.from}_${field.toUpperCase()}`;

export function validateWorkerApps(entries, { problems, ids, unknown }) {
  const places = new Set();
  for (const e of entries) {
    unknown(e, KEYS, `"${e.id}"`);
    if (!/^[a-z0-9-]+$/.test(e.id ?? "")) problems.push(`Worker App id "${e.id}" must be lowercase letters, digits and dashes`);
    if (ids.has(e.id)) problems.push(`id "${e.id}" is used twice`);
    ids.add(e.id);
    // GitHub refuses an Actions secret whose name starts with GITHUB_.
    if (!/^(?!GITHUB_)[A-Z][A-Z0-9_]*$/.test(e.from ?? "")) problems.push(`"${e.id}" needs from in CAPITALS, not starting with GITHUB_`);
    if (!/^[a-z0-9-]+$/.test(e.worker ?? "")) problems.push(`"${e.id}" needs worker as a Worker name`);
    const permissions = Object.entries(e.permissions ?? {});
    if (!permissions.length || !permissions.every(([k, v]) => /^[a-z_]+$/.test(k) && ["read", "write"].includes(v))) problems.push(`"${e.id}" needs permissions as { name: "read" | "write" }`);
    if (!Object.hasOwn(KINDS, e.proof ?? "")) {
      problems.push(`"${e.id}" needs proof as one of ${Object.keys(KINDS).join(", ")}`);
      continue;
    }
    unknown(e.secrets ?? {}, KINDS[e.proof], `secrets of "${e.id}"`);
    for (const field of KINDS[e.proof]) {
      const name = e.secrets?.[field];
      if (!/^[A-Z][A-Z0-9_]*$/.test(name ?? "")) problems.push(`"${e.id}" needs secrets.${field} in CAPITALS`);
      if (places.has(`${e.worker} ${name}`)) problems.push(`"${e.id}" writes ${name} of ${e.worker} twice`);
      places.add(`${e.worker} ${name}`);
    }
  }
}

/** Every right the App has that is not declared, or that it lacks: a wider App must not reach a Worker unnoticed. */
export function differentPermissions(declared, granted = {}) {
  return [...new Set([...Object.keys(declared), ...Object.keys(granted)])]
    .filter((name) => declared[name] !== granted[name])
    .map((name) => `${name}: ${granted[name] ?? "none"} (declared ${declared[name] ?? "none"})`);
}

/**
 * Checks one App at GitHub and copies its values to its Worker: when one is missing there, or all of them when `copyAll`.
 * `appJwt` signs with the App's key; `withSecrets` runs work with the Worker's secrets. Errors never carry a value.
 */
export async function giveWorkerApp(entry, { values, appJwt, withSecrets, fetch: doFetch, copyAll, dryRun, now, log }) {
  const fields = KINDS[entry.proof];
  const missing = fields.map((f) => savedAs(entry, f)).filter((name) => !values[name]);
  if (missing.length === fields.length) return log(`${entry.id}: the App is not made yet. ${SETUP} once`);
  if (missing.length) throw new Error(`${missing.join(", ")} not set. ${SETUP}`);
  const value = Object.fromEntries(fields.map((f) => [f, values[savedAs(entry, f)].trim()]));

  const app = entry.proof === "private_key" ? await appWithKey() : await appWithSecret();
  if (app.slug !== value.slug) throw new Error("the saved name is not the name GitHub has for this App. Save the new one");
  const different = differentPermissions(entry.permissions, app.permissions);
  if (different.length) throw new Error(`the App's permissions are not the declared ones: ${different.join(", ")}`);
  log(`${entry.id}: ok, GitHub accepts it and its permissions are the declared ones`);

  await withSecrets(async (secrets) => {
    const there = await secrets.list(entry.worker);
    const lacking = fields.map((f) => entry.secrets[f]).filter((name) => !there.includes(name));
    if (!lacking.length && !copyAll) return;
    // All of them, so that a Worker never keeps a mix of two Apps. What proves it comes last: until then it stays off.
    for (const field of fields) {
      if (!dryRun) await secrets.set(entry.worker, entry.secrets[field], value[field]);
      log(`${entry.id}: ${dryRun ? "would copy" : "copied"} ${entry.secrets[field]} to the Worker ${entry.worker}`);
    }
  });

  async function call(path, { method = "GET", authorization, body } = {}) {
    return doFetch(`https://api.github.com${path}`, {
      method,
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "flisk-sh-rotator", authorization },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
  }

  async function read(response, what) {
    if (!response.ok) throw new Error(`GitHub answered ${response.status} to ${what}`);
    return response.json();
  }

  async function appWithKey() {
    const response = await call("/app", { authorization: `Bearer ${await appJwt(value.id, value.private_key, now)}` });
    if (response.status === 401) throw new Error("GitHub refuses the App ID or the private key");
    return read(response, "the check of the key");
  }

  async function appWithSecret() {
    const authorization = `Basic ${Buffer.from(`${value.client_id}:${value.client_secret}`).toString("base64")}`;
    const check = await call(`/applications/${encodeURIComponent(value.client_id)}/token`, { method: "POST", authorization, body: { access_token: NO_TOKEN } });
    // 404: no such token (422: not a token), said only to someone with the right client ID and secret.
    if (![404, 422].includes(check.status)) throw new Error(`GitHub refuses the client ID or the client secret (${check.status})`);
    const app = await read(await call(`/apps/${encodeURIComponent(value.slug)}`, { authorization: `Bearer ${values.GH_TOKEN}` }), "a question about the App");
    if (app.client_id && app.client_id !== value.client_id) throw new Error("the saved name belongs to another App");
    return app;
  }
}
