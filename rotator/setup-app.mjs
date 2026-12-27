// Makes the GitHub Apps that people install, without a computer of the owner (ADR-0043). The workflow setup-app.yml runs it:
//
//   1. It proves that it can save a secret here, before anybody can press anything.
//   2. It makes a key pair in memory and tells connectors.flisk.si/setup/app which Apps to offer. The owner presses there.
//   3. GitHub's one-time code for each App comes back encrypted for this run. Only this process can open it.
//   4. It exchanges the code at GitHub, checks the App, saves what our Worker needs in the rotation environment, and drops the rest.
//
// The log of this repository is public: never print a code, a key, or GitHub's answer.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { appJwt } from "./rotate.mjs";
import { KINDS, differentPermissions, savedAs } from "./worker-apps.mjs";

const ORG = "flisk-sh";
const REPO = "flisk-sh/secrets";
const CONNECTORS = "https://connectors.flisk.si";
const GITHUB = "https://api.github.com";
const TEST_SECRET = "SETUP_APP_TEST";
/** connectors takes the buttons away when it has not heard from this run for a minute. */
const ASK_EVERY = 10_000;
/** This long without an answer from connectors, and the run ends. The buttons are gone since minutes. */
const SILENT_LIMIT = 10 * 60_000;
const TRIES = 5;

/** What people see at GitHub. The permissions come from targets.json. Keep the same as in setup-app.sh: a test compares them. */
export const APPS = {
  "ship-app": {
    name: "Flisk Ship Repositories",
    url: "https://ship.flisk.si",
    description: "Lets Flisk Ship read the repositories you choose, to put your apps online. It cannot change them.",
    more: { setup_url: "https://ship.flisk.si/", setup_on_update: true, request_oauth_on_install: false },
  },
  "projects-app": {
    name: "Flisk Chat Projects",
    url: "https://flisk.si",
    description: "Lets Flisk Chat save changes to the repositories you choose, as pull requests, after your yes.",
    more: { callback_urls: ["https://connectors.flisk.si/oauth/github/callback"], request_oauth_on_install: false },
  },
};

/** Which field of GitHub's answer a saved value comes from. */
const ANSWER = { slug: "slug", id: "id", client_id: "client_id", client_secret: "client_secret", private_key: "pem" };

export function manifestOf(entry) {
  const { name, url, description, more } = APPS[entry.id];
  return { name, url, description, public: true, hook_attributes: { url, active: false }, default_permissions: entry.permissions, default_events: [], ...more };
}

const b64url = (bytes) => Buffer.from(bytes).toString("base64url");
/** On one line: a line break in an annotation would cut it short, and a line that starts with :: is a command to GitHub. */
const message = (error) => (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, " ");
/** A parser's own error quotes what it could not read, and here that is a code or a key. */
function parsed(text, what) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${what} is not JSON`);
  }
}

/** `gh` with a token of its own. Its errors name the command, never what it was given. */
function runGh(args, { token, input = "" }) {
  return new Promise((resolve, reject) => {
    const child = execFile("gh", args, { env: { ...process.env, GH_TOKEN: token }, timeout: 60_000 }, (error, stdout, stderr) =>
      error ? reject(new Error(`gh ${args.slice(0, 3).join(" ")}: ${stderr.trim() || error.code}`)) : resolve(stdout));
    child.stdin.on("error", () => {}); // gh ended before it read everything: its exit code says why
    child.stdin.end(input);
  });
}

/**
 * Runs the whole thing. Returns the ids of the Apps whose values were saved.
 * `jobToken()` gives the token GitHub signs for this job; `startRotate()` starts rotate.yml.
 */
export async function setupApps({ entries, rotator, jobToken, startRotate, fetch: doFetch = fetch, gh = runGh, wait = sleep, now = Date.now, log = console.log }) {
  const inEnvironment = ["--repo", REPO, "--env", "rotation"];

  /** A token of the flisk-rotator App for this repository alone, made when it is needed: this run can last longer than one. */
  async function saver() {
    const jwt = await appJwt(rotator.id, rotator.key, now);
    const ask = async (path, body) => {
      const response = await doFetch(`${GITHUB}${path}`, {
        method: body ? "POST" : "GET",
        headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "flisk-sh-rotator", authorization: `Bearer ${jwt}` },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`GitHub answered ${response.status} when the flisk-rotator App asked for a token`);
      return response.json();
    };
    const { id } = await ask(`/orgs/${ORG}/installation`);
    const { token } = await ask(`/app/installations/${id}/access_tokens`, { repositories: [REPO.split("/")[1]], permissions: { secrets: "write", environments: "write" } });
    return (args, input) => gh(args, { token, input });
  }

  async function connectors(path, body) {
    const response = await doFetch(`${CONNECTORS}${path}`, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${await jobToken()}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw Object.assign(new Error(`connectors answered ${response.status}`), { status: response.status });
    return response.json();
  }

  async function again(work) {
    for (let n = 1; ; n++) {
      try {
        return await work();
      } catch (error) {
        if (n === TRIES) throw error;
        await wait(n * 3_000);
      }
    }
  }

  const names = (entry) => KINDS[entry.proof].map((field) => savedAs(entry, field));

  // Saving first, making second: an App whose key cannot be saved has to be deleted and made again.
  const save = await saver();
  const there = new Set((await save(["secret", "list", ...inEnvironment, "--json", "name", "--jq", ".[].name"])).split("\n"));
  const wanted = entries.filter((entry) => {
    const saved = names(entry).every((name) => there.has(name));
    if (saved) log(`${entry.id}: already saved; skipped. Delete its secrets first to make the App again.`);
    return !saved;
  });
  if (!wanted.length) return [];
  await save(["secret", "set", TEST_SECRET, ...inEnvironment], "test");
  await save(["secret", "delete", TEST_SECRET, ...inEnvironment]);
  log("This run can save secrets in the rotation environment.");

  const pair = await crypto.subtle.generateKey({ name: "RSA-OAEP", modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, false, ["encrypt", "decrypt"]);
  const publicKey = b64url(await crypto.subtle.exportKey("spki", pair.publicKey));
  const { expires } = await again(() => connectors("/setup/app", { public_key: publicKey, apps: wanted.map((entry) => ({ app: entry.id, manifest: manifestOf(entry) })) }));
  log(`Open ${CONNECTORS}/setup/app on any device and press the button${wanted.length > 1 ? "s" : ""}. This run waits until ${new Date(expires * 1000).toISOString()}.`);

  /** GitHub's code works once. A clear no is the end of it; no answer, or a fault at GitHub, is worth another try. */
  async function exchange(code) {
    const response = await again(async () => {
      const answer = await doFetch(`${GITHUB}/app-manifests/${encodeURIComponent(code)}/conversions`, {
        method: "POST",
        headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "flisk-sh-rotator" },
        signal: AbortSignal.timeout(30_000),
      });
      if (answer.status === 429 || answer.status >= 500) throw new Error(`GitHub answered ${answer.status} to the code`);
      return answer;
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} to the code. If somebody else used it first, they have the key: delete the App`);
    return parsed(await response.text(), "GitHub's answer");
  }

  async function take(entry, sealed) {
    const opened = parsed(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "RSA-OAEP" }, pair.privateKey, Buffer.from(sealed, "base64url"))), "the code from connectors");
    if (opened.app !== entry.id) throw new Error("this code belongs to another App");
    const app = await exchange(opened.code);
    if (app.owner?.login?.toLowerCase() !== ORG) throw new Error(`the App does not belong to ${ORG}`);
    const different = differentPermissions(entry.permissions, app.permissions);
    if (different.length || app.events?.length) throw new Error("the App does not have exactly the permissions in targets.json");
    const values = KINDS[entry.proof].map((field) => [savedAs(entry, field), String(app[ANSWER[field]] ?? "")]);
    const missing = values.filter(([, value]) => !value).map(([name]) => name);
    if (missing.length) throw new Error(`GitHub sent no value for ${missing.join(", ")}`);
    // What proves the App comes last (the order in KINDS), so a stop in the middle never looks complete.
    const set = (args, input) => again(async () => (await saver())(["secret", ...args, ...inEnvironment], input));
    const written = [];
    try {
      for (const [name, value] of values) {
        await set(["set", name], value);
        written.push(name);
      }
    } catch (error) {
      // Half of an App would turn every rotate run red until it is made again.
      for (const name of written) await set(["delete", name]).catch(() => log(`${name} is left over in the rotation environment; delete it`));
      throw error;
    }
    log(`${entry.id}: saved ${values.map(([name]) => name).join(", ")}.`);
  }

  const open = new Map(wanted.map((entry) => [entry.id, entry]));
  const saved = [];
  /** What connectors must still hear, so that the owner is not told to delete an App that works. */
  const untold = new Map();
  let failed = 0;
  let heard = now();
  while ((open.size || untold.size) && now() < expires * 1000) {
    let answer;
    try {
      answer = await connectors("/setup/app/job");
      heard = now();
    } catch (error) {
      if (now() - heard > SILENT_LIMIT && !open.size) break; // everything is saved, and only the page does not know it
      if (error.status === 404 && open.size && now() - heard > ASK_EVERY * 3) throw new Error("connectors no longer knows this run: a newer one took over, or the page was turned off");
      if (now() - heard > SILENT_LIMIT) throw new Error(`connectors does not answer (${message(error)}). No button is shown while this run is not heard`);
    }
    for (const { app, status, code } of answer?.apps ?? []) {
      const entry = open.get(app);
      if (!entry || status !== "received" || !code) continue;
      open.delete(app);
      let became = "saved";
      try {
        await take(entry, code);
        saved.push(app);
      } catch (error) {
        became = "failed";
        failed += 1;
        log(`::error::${app}: ${message(error)}. Delete the App at https://github.com/organizations/${ORG}/settings/apps.${open.size ? " Make the other App first, or cancel this run: a new run waits until this one has ended." : " Then start again."}`);
      }
      heard = now(); // the time this took is not silence of connectors
      untold.set(app, became);
      if (became === "saved") {
        // After each App, because the other may never come. rotate.yml checks it and gives the Worker its values.
        await startRotate().then(() => log("rotate.yml checks it now."), () => log("rotate.yml did not start. It runs by itself within three hours."));
      }
    }
    for (const [app, status] of untold) await connectors("/setup/app/job", { app, status }).then(() => untold.delete(app), () => {});
    if (open.size || untold.size) await wait(ASK_EVERY);
  }
  for (const [app, status] of untold) log(`${app}: connectors did not hear that its key is ${status}. This log is right, not the page.`);
  for (const id of open.keys()) log(`${id}: no code came. If GitHub made this App all the same, delete it there: its key is lost.`);
  if (failed) throw new Error("An App was made whose key was not saved. See above.");
  return saved;
}

/** The token GitHub signs for this job, asked for again when the last one is some minutes old. */
export function jobTokens({ url, bearer, audience, fetch: doFetch = fetch, now = Date.now }) {
  let last = { at: -Infinity };
  return async () => {
    if (now() - last.at < 3 * 60_000) return last.token;
    const response = await doFetch(`${url}&audience=${encodeURIComponent(audience)}`, { headers: { authorization: `Bearer ${bearer}` }, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} when this job asked for its token`);
    last = { at: now(), token: (await response.json()).value };
    return last.token;
  };
}

/**
 * Starts rotate.yml, but not when a run of it waits already. That one will see the new values too, and GitHub keeps only one
 * waiting run: ours would cancel a run that a merge to targets.json started.
 */
export async function startRotate(gh) {
  const waiting = await gh(["run", "list", "--workflow", "rotate.yml", "--repo", REPO, "--status", "pending", "--json", "databaseId", "--jq", "length"]);
  if (Number(waiting) > 0) return;
  await gh(["workflow", "run", "rotate.yml", "--repo", REPO, "--ref", "main"]);
}

/** The entries of targets.json for one App, or for all that can be made here. */
export function chosen(only, workerApps) {
  const known = workerApps.filter((entry) => Object.hasOwn(APPS, entry.id));
  if (!only || only === "all") return known;
  const entries = known.filter((entry) => entry.id === only);
  if (!entries.length) throw new Error(`There is no App "${only}". Choose from: all, ${known.map((entry) => entry.id).join(", ")}`);
  return entries;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { ROTATOR_APP_ID: id, ROTATOR_APP_PRIVATE_KEY: key, ACTIONS_ID_TOKEN_REQUEST_URL: url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: bearer, WORKFLOW_TOKEN, ONLY } = process.env;
  try {
    if (!id || !key) throw new Error("ROTATOR_APP_ID and ROTATOR_APP_PRIVATE_KEY are not set");
    if (!url || !bearer) throw new Error("Run this as the workflow setup-app.yml: it needs id-token: write");
    const { workerApps } = JSON.parse(readFileSync(new URL("targets.json", import.meta.url), "utf8"));
    const saved = await setupApps({
      entries: chosen(ONLY, workerApps),
      rotator: { id, key },
      jobToken: jobTokens({ url, bearer, audience: `${CONNECTORS}/setup/app` }),
      startRotate: () => startRotate((args) => runGh(args, { token: WORKFLOW_TOKEN })),
    });
    console.log(saved.length ? `Done: ${saved.join(", ")}.` : "Nothing was saved.");
  } catch (error) {
    console.log(`::error::${message(error)}`);
    process.exitCode = 1;
  }
}
