#!/usr/bin/env node
// Keeps the deploy token of a repository away from people outside the maintainers (ADR-0031). The maintainers are
// everyone who can push to discover.trust_writers_of. It looks at every public repository that others can also write
// to and that holds, or wants, the deploy token. One that only wants it is no risk yet (no token is stored there while
// it is open, see unsafeToStore), so without Administration it is counted and does not fail the run.
//
//   1. the token is in an environment only the default branch can use, never a repository secret
//   2. only maintainers and the flisk-gel App push claude/*, gel/*, release/* and bot/* (these can merge themselves)
//   3. only they push the default branch, so only they merge
//
// With ADMIN_TOKEN (an App token with "Administration: write": flisk-gel has it) it fixes what it finds. Without it, it checks
// 1 and 2, and says that 3 is not checked. The log of this job is public: it prints counts, not repository names.
//
// It also removes a repository secret that no workflow of the repository reads, in a repository others can write to:
// such a secret only waits to be read from a branch. It never touches one the rotator manages, and it leaves a
// repository alone when a workflow passes all its secrets on (`secrets: inherit`) because then nothing is certain.
//
//   node rotator/lock.mjs [--names]     --names also says which repository and what, for a run on your own machine
//   LOCK_DRY_RUN=1 node rotator/lock.mjs --names     changes nothing, and lists the secrets it would remove
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { copyTargets, environmentsOf } from "./discover.mjs";
import { copyEnvironments } from "./secret-copies.mjs";

export const GEL_APP = "flisk-gel";
export const PREFIXES = ["claude", "gel", "release", "bot"];
export const RULESET = "Maintainers push self-merging branches";

// A fixed path, so nothing put earlier in PATH can stand in for it and read the token.
const GH = process.env.GH_PATH ?? ["/usr/bin/gh", "/opt/homebrew/bin/gh", "/usr/local/bin/gh"].find((path) => existsSync(path));

/** `gh` with the given token; the default is the one in GH_TOKEN. */
export const ghWith = (token) => async (args, { input } = {}) =>
  execFileSync(GH, args, { timeout: 60_000, encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024, env: token ? { ...process.env, GH_TOKEN: token } : process.env });

const missing = (error) => /HTTP 404/.test(error.stderr ?? "");

function reader(runGh) {
  const json = async (path) => JSON.parse(await runGh(["api", path]));
  const maybe = (path) => json(path).catch((error) => {
    if (missing(error)) return null;
    throw error;
  });
  const all = async (path, pick = (page) => page) => {
    const items = [];
    for (let page = 1; ; page++) {
      const got = pick(await json(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`));
      items.push(...got);
      if (got.length < 100) return items;
    }
  };
  return { json, maybe, all };
}

/** Logins, lowercase, of the people who can push to the repository; `admins` of them. */
async function people(runGh, repo) {
  const list = await reader(runGh).all(`repos/${repo}/collaborators?affiliation=all`);
  const logins = (test) => list.filter((c) => test(c)).map((c) => c.login.toLowerCase());
  return { writers: logins((c) => c.permissions?.push), admins: logins((c) => c.permissions?.admin) };
}

/** Orders strings by UTF-16 code unit, the order a bare sort() gives, spelled out so the intent is explicit. */
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * True when the environment runs on the default branch and nothing else. `also` are branch patterns the ruleset of this
 * file already limits to maintainers (see EXTRA_BRANCH), so they add nobody. Anyone can read this on a public repository.
 */
export async function onlyDefaultBranch(runGh, repo, environment, branch, also = []) {
  const { maybe } = reader(runGh);
  const path = `repos/${repo}/environments/${encodeURIComponent(environment)}`;
  if (!(await maybe(path))?.deployment_branch_policy?.custom_branch_policies) return false;
  const policies = (await maybe(`${path}/deployment-branch-policies`))?.branch_policies ?? [];
  const wanted = [branch, ...also].sort(byName);
  return policies.length === wanted.length && policies.every((p) => (p.type ?? "branch") === "branch") && policies.map((p) => p.name).sort(byName).every((name, i) => name === wanted[i]);
}

/** A pattern the ruleset limits to maintainers: one of PREFIXES, a slash, then one name level (an environment's `*` skips `/`). */
export const EXTRA_BRANCH = new RegExp(`^(${PREFIXES.join("|")})/[\\w.-]*\\*?[\\w.-]*$`);

/** The extra branch patterns a githubApps entry allows for an environment of a repository. */
export function extraBranches(config, repo, environment) {
  const found = (config.githubApps ?? []).filter((a) => a.enabled).flatMap((a) => copyTargets(a))
    .filter((c) => c.environment === environment && c.repo.toLowerCase() === repo.toLowerCase()).flatMap((c) => c.branches ?? []);
  return [...new Set(found)].filter((b) => EXTRA_BRANCH.test(b));
}

/**
 * Why a new token must not be stored for this target, or "" when it may. Used by rotate.mjs before it makes a token, so
 * no run ever puts one where a person outside the maintainers can read it.
 */
export async function unsafeToStore({ runGh, target, trustWritersOf }) {
  const maintainers = new Set((await people(runGh, trustWritersOf)).writers);
  if ((await people(runGh, target.repo)).writers.every((login) => maintainers.has(login))) return "";
  const why = "people who cannot push to " + trustWritersOf + " can write to the repository";
  if (!target.environment) return `${why}, and a repository secret can be read from any branch: the target needs an environment`;
  const { default_branch: branch } = await reader(runGh).json(`repos/${target.repo}`);
  if (await onlyDefaultBranch(runGh, target.repo, target.environment, branch, (target.branches ?? []).filter((b) => EXTRA_BRANCH.test(b)))) return "";
  return `${why}, and the environment ${target.environment} is not limited to ${[branch, ...(target.branches ?? [])].join(", ")}`;
}

/** Secret names that rotator/targets.json manages anywhere; they are never removed. */
export function managedNames(config) {
  const text = JSON.stringify(config);
  return new Set([...text.matchAll(/"(?:secret|app_id_secret|key_secret|worker_secret|cloudflare_secret)"\s*:\s*"([A-Z][A-Z0-9_]*)"/g)].map((m) => m[1]));
}

/** The repository secrets no workflow reads. Empty when a workflow passes on all secrets, so nothing can be known. */
export function unusedSecrets({ names, workflows, keep }) {
  const all = workflows.join("\n");
  if (/secrets:\s*inherit|toJSON\(\s*secrets|fromJSON\(\s*secrets|\bsecrets\s*\[/.test(all)) return [];
  return names.filter((name) => !keep.has(name) && !new RegExp(`\\bsecrets\\.${name}\\b`).test(all));
}

/** What one repository lacks. `admin` is runGh with Administration, or null. */
async function inspect({ runGh, admin, repo, branch, secret, environments, maintainers, extra = () => [] }) {
  const { maybe, all } = reader(runGh);
  const found = [];
  const names = async (path) => (await all(path, (page) => page.secrets)).map((s) => s.name);
  if ((await names(`repos/${repo}/actions/secrets`)).includes(secret)) found.push({ kind: "repository-secret" });

  const existing = (await all(`repos/${repo}/environments`, (page) => page.environments)).map((e) => e.name);
  const holding = [];
  for (const name of existing) if ((await names(`repos/${repo}/environments/${encodeURIComponent(name)}/secrets`)).includes(secret)) holding.push(name);
  // Environments that hold the token, and the ones a deploy job names: the token goes there next.
  for (const environment of new Set([...holding, ...environments])) {
    if (!(await onlyDefaultBranch(runGh, repo, environment, branch, extra(environment)))) found.push({ kind: "environment", environment });
  }

  for (const prefix of PREFIXES) {
    const types = ((await maybe(`repos/${repo}/rules/branches/${prefix}/lock-check`)) ?? []).map((r) => r.type);
    if (!types.includes("creation") || !types.includes("update")) {
      found.push({ kind: "branches" });
      break;
    }
  }

  if (admin) {
    const limit = await reader(admin).maybe(`repos/${repo}/branches/${branch}/protection/restrictions`);
    const open = !limit
      || (limit.teams ?? []).length > 0
      || (limit.users ?? []).some((u) => !maintainers.has(u.login.toLowerCase()))
      || (limit.apps ?? []).some((a) => a.slug !== GEL_APP);
    if (open) found.push({ kind: "merge" });
  }
  return { found, holds: holding.length > 0 || found.some((f) => f.kind === "repository-secret") };
}

/** Makes the changes for what inspect() found. A repository secret is left: only a person or a pull request moves it. */
async function fix({ admin, repo, branch, found, maintainers, extra = () => [] }) {
  const { json, maybe } = reader(admin);
  const send = (method, path, body) => admin(["api", "-X", method, path, "--input", "-"], { input: JSON.stringify(body) });
  const gel = await json(`apps/${GEL_APP}`);

  for (const { environment } of found.filter((f) => f.kind === "environment")) {
    const path = `repos/${repo}/environments/${encodeURIComponent(environment)}`;
    await send("PUT", path, { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } });
    const policies = (await maybe(`${path}/deployment-branch-policies`))?.branch_policies ?? [];
    const wanted = [branch, ...extra(environment)];
    for (const p of policies) if (!wanted.includes(p.name) || p.type === "tag") await admin(["api", "-X", "DELETE", `${path}/deployment-branch-policies/${p.id}`]);
    for (const name of wanted) if (!policies.some((p) => p.name === name && p.type !== "tag")) await send("POST", `${path}/deployment-branch-policies`, { name, type: "branch" });
  }

  if (found.some((f) => f.kind === "branches")) {
    const body = {
      name: RULESET,
      target: "branch",
      enforcement: "active",
      conditions: { ref_name: { include: PREFIXES.map((p) => `refs/heads/${p}/**`), exclude: [] } },
      rules: [{ type: "creation" }, { type: "update" }],
      bypass_actors: [
        { actor_type: "RepositoryRole", actor_id: 5, bypass_mode: "always" }, // admin
        { actor_type: "Integration", actor_id: gel.id, bypass_mode: "always" },
      ],
    };
    const own = (await json(`repos/${repo}/rulesets`)).find((r) => r.name === RULESET);
    await send(own ? "PUT" : "POST", own ? `repos/${repo}/rulesets/${own.id}` : `repos/${repo}/rulesets`, body);
  }

  if (found.some((f) => f.kind === "merge")) {
    const graphql = async (query, variables) => JSON.parse(await admin(["api", "graphql", "--input", "-"], { input: JSON.stringify({ query, variables }) })).data;
    const pushActorIds = [gel.node_id];
    for (const login of maintainers) pushActorIds.push((await json(`users/${login}`)).node_id);
    const [owner, name] = repo.split("/");
    const { repository } = await graphql("query($owner:String!,$name:String!){repository(owner:$owner,name:$name){id branchProtectionRules(first:100){nodes{id pattern}}}}", { owner, name });
    const rule = repository.branchProtectionRules.nodes.find((r) => r.pattern === branch);
    const input = rule
      ? { branchProtectionRuleId: rule.id, restrictsPushes: true, pushActorIds }
      : { repositoryId: repository.id, pattern: branch, restrictsPushes: true, pushActorIds, allowsForcePushes: false, allowsDeletions: false };
    const kind = rule ? "Update" : "Create";
    await graphql(`mutation($input:${kind}BranchProtectionRuleInput!){${kind.toLowerCase()}BranchProtectionRule(input:$input){clientMutationId}}`, { input });
  }
}

/**
 * Checks, and with `admin` fixes, every repository that others can write to. Returns { open, locked }: the repositories
 * that still lack something, and those proven locked in full, which discovery may then give a token to.
 */
export async function lock({ config, runGh, admin = null, home = "flisk-sh/secrets", log = console.log, dryRun = false }) {
  const { org, trust_writers_of: trustWritersOf, cloudflare_secret: secret } = config.discover;
  const { all, maybe } = reader(runGh);
  const maintainers = new Set((await people(runGh, trustWritersOf)).writers);
  const repos = (await all(`orgs/${org}/repos?type=public`)).filter((r) => !r.archived && !r.private && !r.fork && r.full_name !== home);

  const open = [];
  const locked = [];
  const waiting = [];
  const pruned = [];
  const keep = managedNames(config);
  let passed = 0;
  for (const { full_name: repo, default_branch: branch } of repos) {
    try {
      const who = await people(runGh, repo);
      if (who.writers.every((login) => maintainers.has(login))) continue;

      const everyWorkflow = [];
      for (const file of (await maybe(`repos/${repo}/contents/.github/workflows`)) ?? []) {
        if (!/\.ya?ml$/.test(file.name)) continue;
        everyWorkflow.push(await runGh(["api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/contents/${file.path}`]));
      }
      const workflows = everyWorkflow.filter((text) => text.includes(`secrets.${secret}`));

      const held = (await all(`repos/${repo}/actions/secrets`, (page) => page.secrets)).map((s) => s.name);
      for (const name of unusedSecrets({ names: held, workflows: everyWorkflow, keep })) {
        if (!dryRun) await runGh(["api", "-X", "DELETE", `repos/${repo}/actions/secrets/${name}`]);
        pruned.push({ repo, name });
      }
      const explicit = config.targets.filter((t) => t.enabled && t.repo === repo && t.secret === secret);
      // A GitHub App key is copied only into an environment (copy_to with an environment), so that one is limited too.
      const appEnvironments = (config.githubApps ?? [])
        .filter((a) => a.enabled)
        .flatMap((a) => copyTargets(a).filter((c) => c.environment && c.repo.toLowerCase() === repo.toLowerCase()).map((c) => c.environment));
      const secretEnvironments = copyEnvironments(config, repo);
      if (!workflows.length && !explicit.length && !appEnvironments.length && !secretEnvironments.length) continue;

      const environments = [...(environmentsOf(workflows) ?? []), ...explicit.flatMap((t) => t.environment ?? []), ...appEnvironments, ...secretEnvironments];
      const extra = (environment) => extraBranches(config, repo, environment);
      const look = () => inspect({ runGh, admin, repo, branch, secret, environments, maintainers, extra });
      let { found, holds } = await look();
      if (found.length && admin) {
        await fix({ admin, repo, branch, found, maintainers, extra });
        ({ found, holds } = await look());
      }
      if (found.length) {
        const entry = { repo, found: [...new Set(found.map((f) => (f.environment ? `${f.kind} ${f.environment}` : f.kind)))] };
        (holds || admin ? open : waiting).push(entry);
        continue;
      }
      passed++;
      // An admin of the repository could undo all of it, so it counts as locked only when every admin is a maintainer.
      if (admin && who.admins.every((login) => maintainers.has(login))) locked.push(repo);
    } catch (error) {
      const why = String(error.stderr || error.message).trim().split("\n")[0];
      // GitHub has closed the repository: nobody can push to it or run its workflows.
      if (/Repository access blocked/.test(why)) continue;
      open.push({ repo, found: [`not checked: ${why}`] });
    }
  }
  log(`lock: repositories others can write to, with the deploy token: ${passed} locked, ${open.length} not locked, ${waiting.length} want a token and are not locked yet`);
  log(`lock: ${dryRun ? "would remove" : "removed"} ${pruned.length} repository secrets that no workflow reads, in repositories others can write to`);
  log(admin ? "lock: Administration is granted, so what was missing was added" : "lock: the merge limit of the default branch is not checked, and nothing is fixed: no App token with Administration");
  return { open, locked, waiting, pruned };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = JSON.parse(readFileSync(new URL("./targets.json", import.meta.url), "utf8"));
  const admin = process.env.ADMIN_TOKEN ? ghWith(process.env.ADMIN_TOKEN) : null;
  const dryRun = process.env.LOCK_DRY_RUN === "1";
  const { open, locked, waiting, pruned } = await lock({ config, runGh: ghWith(), admin, home: process.env.GITHUB_REPOSITORY || "flisk-sh/secrets", dryRun });
  if (process.argv.includes("--names")) for (const p of pruned) console.log(`${p.repo}: ${dryRun ? "would remove" : "removed"} the secret ${p.name}`);
  if (process.argv.includes("--names")) for (const o of [...open, ...waiting]) console.log(`${o.repo}: ${o.found.join(", ")}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `locked=${locked.join(",")}\n`);
  if (open.length) {
    console.log(`::error::${open.length} repositories with a deploy token are not locked for maintainers. Run \`node rotator/lock.mjs --names\` as an organization owner to see which.`);
    process.exit(1);
  }
}
