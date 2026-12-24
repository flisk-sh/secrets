// Finds, every run, which repositories of the organization need what this repository hands out, so nobody has to add
// them to targets.json by hand (ADR-0026). It reads public and private repositories (ADR-0032), and it onboards a repository only when
// everyone who can push to it can already push to `trust_writers_of`: a member who creates a repository cannot use it to
// get a deploy token or GEL's key. What it finds is added to the run in memory; targets.json is never rewritten.
// This repository and its run logs are public, so a private repository's name is masked before anything is logged.
//
//   Deploy token        a workflow reads secrets.<cloudflare_secret> and the repository has a Wrangler config at its root,
//                       or in the `directory:` its deploy workflow passes to deploy-worker.yml
//   GitHub App secrets  a workflow reads secrets.<app_id_secret of the github_app entry>
//   Probe key           the code mentions <probe_keys.worker_secret>; the URL comes from server.json or the custom domain

/** Lines that are comments in TOML (#) or JSONC (//), and block comments, are dropped before reading a config. */
const stripComments = (text) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !/^\s*(#|\/\/)/.test(line))
    .join("\n");

/** Wrangler binding kinds and the Cloudflare permission a deploy that uses them needs. Unknown names make the run red. */
const BINDINGS = [
  ["d1_databases", "D1 Write"],
  ["kv_namespaces", "Workers KV Storage Write"],
  ["r2_buckets", "Workers R2 Storage Write"],
  ["queues", "Queues Write"],
];

/** Hosts a Worker is routed on: patterns, routes given as strings, and a single route. */
export function routeHosts(wrangler) {
  const text = stripComments(wrangler);
  const hosts = [];
  for (const [, value] of text.matchAll(/["']?pattern["']?\s*[=:]\s*["']([^"']+)["']/g)) hosts.push(value);
  for (const [, value] of text.matchAll(/^\s*["']?route["']?\s*[=:]\s*["']([^"']+)["']/gm)) hosts.push(value);
  for (const [, list] of text.matchAll(/["']?routes["']?\s*[=:]\s*\[([^\]{]*)\]/g)) for (const [, value] of list.matchAll(/["']([^"']+)["']/g)) hosts.push(value);
  return [...new Set(hosts.map((p) => p.replace(/^https?:\/\//, "").split("/")[0].replace(/^\*\.?/, "").toLowerCase()).filter(Boolean))];
}

/** The first custom domain, for an MCP URL when the repository has no server.json. */
export function customDomain(wrangler) {
  const text = stripComments(wrangler);
  for (const [block] of text.matchAll(/\{[^{}]*\}/g)) {
    if (/custom_domain["']?\s*[=:]\s*true/.test(block)) return block.match(/pattern["']?\s*[=:]\s*["']([^"'/]+)/)?.[1];
  }
  return undefined;
}

/** The Worker's name in a Wrangler config. */
export const workerName = (wrangler) => stripComments(wrangler).match(/^\s*["']?name["']?\s*[=:]\s*["']([a-z0-9-]+)["']/m)?.[1];

/** GitHub environments named by the jobs of the workflows that read the secret; undefined when one is an expression. */
export function environmentsOf(workflows) {
  const names = new Set();
  for (const text of workflows) {
    for (const [, inline, nested] of text.matchAll(/^\s*environment:[ \t]*([^\n#]*)(?:\n\s+name:[ \t]*([^\n#]*))?/gm)) {
      const value = (inline.trim() || nested?.trim() || "").replace(/^["']|["']$/g, "");
      if (!value) continue;
      if (!/^[\w.-]+$/.test(value)) return undefined;
      names.add(value);
    }
  }
  return [...names];
}

/** One deploy target per environment, with only the permissions and zones the Wrangler config needs. */
export function deriveTargets({ repo, workflows, wrangler, zoneNames, secret }) {
  const environments = environmentsOf(workflows);
  if (!environments) throw new Error("its deploy job names its environment with an expression");
  const text = stripComments(wrangler);
  const permissions = ["Workers Scripts Write", "Account Settings Read"];
  for (const [binding, permission] of BINDINGS) if (new RegExp(`["']?${binding}["']?\\s*[=:\\]]|\\[\\[${binding}\\]\\]`).test(text)) permissions.push(permission);
  const hosts = routeHosts(wrangler);
  const zones = new Set();
  for (const host of hosts) {
    const zone = zoneNames.filter((z) => host === z || host.endsWith(`.${z}`)).sort((a, b) => b.length - a.length)[0];
    if (!zone) throw new Error(`it routes ${host}, which is in no zone of the account`);
    zones.add(zone);
  }
  if (zones.size) permissions.push("Workers Routes Write", "Zone Read");
  const name = repo.split("/")[1].toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  return (environments.length ? environments : [undefined]).map((environment) => ({
    id: environment ? `${name}-${environment.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}` : name,
    enabled: true,
    repo,
    ...(environment && { environment }),
    secret,
    permissions,
    ...(zones.size && { zones: [...zones].sort() }),
    discovered: true,
  }));
}

/** Runs `work` over `items`, at most `limit` at a time, in order of the results. */
async function pool(items, limit, work) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i]);
    }
  }));
  return out;
}

/**
 * What a githubApps entry copies to, as { repo, environment? }. A copy_to item is "owner/name" (repository secrets) or
 * { repo, environment }: the App ID and key then go only into that environment, never into a repository secret.
 */
export const copyTargets = (entry) => (entry.copy_to ?? []).map((c) => (typeof c === "string" ? { repo: c } : c));

/**
 * Reads the organization and adds what it finds to `config` (a copy owned by the rotator): new deploy targets, new
 * copy_to repositories of the github_app entry, and new servers of the probe_keys entry. Returns what it added.
 */
/**
 * Folders a deploy workflow names for its Wrangler config: the `directory:` input of the shared deploy-worker.yml.
 * Relative paths only, no `..`, so a workflow cannot point discovery outside its own repository.
 */
export function configDirs(workflows) {
  const dirs = new Set();
  for (const w of workflows) {
    for (const line of w.split("\n")) {
      const text = line.trim();
      if (!text.startsWith("directory:")) continue;
      // The value, without a trailing comment, quotes, a leading ./ or trailing slashes. Plain string steps, no backtracking.
      let dir = text.slice("directory:".length).split("#")[0].trim();
      if (dir.startsWith('"') || dir.startsWith("'")) dir = dir.slice(1);
      if (dir.endsWith('"') || dir.endsWith("'")) dir = dir.slice(0, -1);
      if (dir.startsWith("./")) dir = dir.slice(2);
      while (dir.endsWith("/")) dir = dir.slice(0, -1);
      if (/^[\w./-]+$/.test(dir) && !dir.startsWith("/") && !dir.split("/").includes("..")) dirs.add(dir);
    }
  }
  return [...dirs];
}

/** Hides `value` in the rest of this job's log, as *** (a GitHub Actions workflow command, which is itself not shown). */
export const actionsMask = (value) => {
  if (process.env.GITHUB_ACTIONS === "true") console.log(`::add-mask::${value}`);
};

export async function discover({ config, runGh, zoneNames, log, mask = actionsMask, home = "flisk-sh/secrets", locked = (process.env.LOCKED_REPOS ?? "").split(",") }) {
  // Repositories lock.mjs proved locked this run (ADR-0031): others may write there, but cannot reach an environment.
  const lockedRepos = new Set(locked.map((r) => r.toLowerCase()));
  const d = config.discover;
  const notFound = (error) => /HTTP 404/.test(error.stderr ?? "");
  const json = async (path) => JSON.parse(await runGh(["api", path]));
  const raw = async (path) => {
    try {
      return await runGh(["api", "-H", "Accept: application/vnd.github.raw", path]);
    } catch (error) {
      if (notFound(error)) return null;
      throw error;
    }
  };
  const all = async (path, pick = (page) => page) => {
    const items = [];
    for (let page = 1; ; page++) {
      const got = pick(await json(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`));
      items.push(...got);
      if (got.length < 100) return items;
    }
  };
  const writers = async (repo) =>
    new Set((await all(`repos/${repo}/collaborators?affiliation=all`)).filter((c) => c.permissions?.push).map((c) => c.login.toLowerCase()));

  const trusted = await writers(d.trust_writers_of);
  const trustCache = new Map();
  /** Everyone who can push to the repository can push to trust_writers_of. */
  const trustworthy = async (repo) => {
    if (!trustCache.has(repo)) trustCache.set(repo, [...(await writers(repo))].filter((login) => !trusted.has(login)));
    const others = trustCache.get(repo);
    if (others.length) log(`discover: ${repo} skipped: ${others.length} people can push to it who cannot push to ${d.trust_writers_of}. Add it to targets.json by pull request if it should get secrets.`);
    return others.length === 0;
  };

  const listed = (await all(`orgs/${d.org}/repos?type=all`)).filter((r) => !r.archived && !r.fork && r.full_name !== home);
  // Before any line below can name one: the full name, and the name alone, which is also the id of its targets.
  const hidden = listed.filter((r) => r.private);
  const isPrivate = new Set(hidden.map((r) => r.full_name));
  for (const r of hidden) for (const value of new Set([r.full_name, r.full_name.split("/")[1]])) mask(value);
  const repos = listed.map((r) => r.full_name);
  const scanned = await pool(repos, 8, async (repo) => {
    try {
      const listing = await json(`repos/${repo}/contents/.github/workflows`).catch((error) => {
        if (notFound(error)) return [];
        throw error;
      });
      const files = await Promise.all(listing.filter((f) => /\.ya?ml$/.test(f.name)).map((f) => raw(`repos/${repo}/contents/${f.path}`)));
      return { repo, workflows: files.filter(Boolean) };
    } catch (error) {
      // A repository GitHub blocks, or one that vanished mid-run, is skipped; it can only lose what discovery would add.
      log(`discover: ${repo} not read: ${error.message.split("\n")[0]}`);
      return { repo, workflows: [] };
    }
  });

  const added = { targets: [], copyTo: [], servers: [] };
  // Only a target for the deploy token itself takes its place: with one for another secret (statistics, logs) the deploy token is still needed.
  const explicitRepos = new Set(config.targets.filter((t) => t.secret === d.cloudflare_secret).map((t) => t.repo.toLowerCase()));
  const ids = new Set([...config.targets, ...(config.githubTokens ?? []), ...(config.githubApps ?? []), ...(config.mcpProbeKeys ?? [])].map((x) => x.id));
  const app = config.githubApps?.find((a) => a.id === d.github_app);
  const probe = config.mcpProbeKeys?.find((p) => p.id === d.probe_keys?.id);

  for (const { repo, workflows } of scanned) {
    const reads = (name) => workflows.filter((w) => w.includes(`secrets.${name}`));
    const lower = repo.toLowerCase();

    const deploys = d.cloudflare_secret ? reads(d.cloudflare_secret) : [];
    if (deploys.length && !explicitRepos.has(lower)) {
      try {
        // The root first, then each folder a deploy workflow names (deploy-worker.yml `directory:`).
        let wrangler = null;
        for (const dir of ["", ...configDirs(deploys)]) {
          const at = dir ? `${dir}/` : "";
          wrangler = (await raw(`repos/${repo}/contents/${at}wrangler.toml`)) ?? (await raw(`repos/${repo}/contents/${at}wrangler.jsonc`)) ?? (await raw(`repos/${repo}/contents/${at}wrangler.json`));
          if (wrangler) break;
        }
        if (!wrangler) log(`discover: ${repo} reads ${d.cloudflare_secret} but has no Wrangler config at its root or in the directory its deploy workflow names; add it to targets.json by pull request`);
        else if ((lockedRepos.has(lower) && environmentsOf(deploys)?.length) || (await trustworthy(repo))) {
          for (const target of deriveTargets({ repo, workflows: deploys, wrangler, zoneNames, secret: d.cloudflare_secret })) {
            if (ids.has(target.id)) target.id = `${target.id}-auto`;
            if (isPrivate.has(repo)) target.private = true;
            ids.add(target.id);
            config.targets.push(target);
            added.targets.push(target);
            log(`discover: ${target.id} for ${repo}: ${target.permissions.join(", ")}${target.zones ? ` on ${target.zones.join(", ")}` : ""}`);
          }
        }
      } catch (error) {
        log(`discover: ${repo} skipped: ${error.message}`);
      }
    }

    if (app && reads(app.app_id_secret).length && !copyTargets(app).some((c) => c.repo.toLowerCase() === lower) && (await trustworthy(repo))) {
      app.copy_to.push(repo);
      added.copyTo.push(repo);
      log(`discover: ${app.id} will copy to ${repo}`);
    }
  }

  if (probe) {
    const hits = await json(`search/code?q=${encodeURIComponent(`${d.probe_keys.worker_secret} org:${d.org}`)}&per_page=100`);
    const hitRepos = [...new Set(hits.items.map((i) => i.repository.full_name))].filter((r) => r !== d.trust_writers_of && repos.includes(r));
    for (const repo of hitRepos) {
      try {
        const wrangler = (await raw(`repos/${repo}/contents/wrangler.toml`)) ?? (await raw(`repos/${repo}/contents/wrangler.jsonc`)) ?? (await raw(`repos/${repo}/contents/wrangler.json`));
        const worker = wrangler && workerName(wrangler);
        if (!worker) continue; // not a Worker, for example this repository or GEL itself
        if (probe.servers.some((s) => s.worker === worker)) continue;
        const manifest = await raw(`repos/${repo}/contents/server.json`);
        const remote = manifest && JSON.parse(manifest).remotes?.find((r) => /^https:\/\//.test(r.url ?? ""))?.url;
        const domain = customDomain(wrangler);
        const url = remote ?? (domain && `https://${domain}/mcp`);
        if (!url) throw new Error("it has no server.json with a remote URL and no custom domain");
        if (!(await trustworthy(repo))) continue;
        const server = { url, worker, worker_secret: d.probe_keys.worker_secret, discovered: true };
        probe.servers.push(server);
        added.servers.push(server);
        log(`discover: ${probe.id} adds ${url} (Worker ${worker})`);
      } catch (error) {
        log(`discover: ${repo} skipped: ${error.message}`);
      }
    }
  }

  log(`discover: ${repos.length - hidden.length} public and ${hidden.length} private repositories read; added ${added.targets.length} deploy targets, ${added.copyTo.length} copies of ${d.github_app}, ${added.servers.length} probe servers`);
  return added;
}
