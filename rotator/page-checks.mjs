// Puts a browser check (a managed challenge) in front of some pages of one site, for a scraper that would use up the
// free plan's 100,000 Worker requests a day for every Flisk site (ADR-0037, flisk-sh/gel ADR 0019). It matches the
// pages, not what the visitor's browser says about itself, because a scraper changes that within two days. One entry in
// `pageChecks` is one rule; "enabled": false takes the check away again. The token exists only for this call.
import { PHASE } from "./open-paths.mjs";

export const MAX_RULES = 5; // custom rules in one zone on the free plan
export const MAX_EXPRESSION = 4096;
const NEVER = ["/", "/mcp", "/api", "/auth", "/.well-known"]; // machines and sign-in go here: they cannot pass a check

/** Pure: the part of a rule for one entry. "/watch" is that address only, "/watch/*" is all below it. */
export function clauseOf({ host, pages, queries = [] }) {
  const page = pages.map((p) => (p.endsWith("/*") ? `starts_with(http.request.uri.path, "${p.slice(0, -1)}")` : `http.request.uri.path eq "${p}"`));
  const query = queries.map((q) => `(http.request.uri.path eq "/" and http.request.uri.query contains "${q}=")`);
  return `(http.host eq "${host}" and http.request.method eq "GET" and not cf.client.bot and (${[...page, ...query].join(" or ")}))`;
}

/** Pure: the part put behind an existing rule, or taken out again, with the rest of the rule as it was. */
export const joined = (expression, clause) => (expression.includes(clause) ? expression : `(${expression}) or ${clause}`);
export function parted(expression, clause) {
  const tail = `) or ${clause}`;
  return expression.startsWith("(") && expression.endsWith(tail) ? expression.slice(1, -tail.length) : expression.replace(` or ${clause}`, "");
}

const kept = (rule, change) => {
  const body = { action: rule.action, expression: rule.expression, description: rule.description ?? "", enabled: rule.enabled !== false, ...change };
  if (rule.action_parameters) body.action_parameters = rule.action_parameters;
  if (rule.ref) body.ref = rule.ref;
  return body;
};

/**
 * One pageChecks entry. `cf`, `zone`, `mint` and `drop` as in open-paths.mjs. A free slot gets a rule of its own. With all
 * slots used, the check joins the enabled managed challenge whose description starts with `join`. Returns what changed.
 */
export async function enforcePageCheck(entry, { cf, zone, mint, drop, log = console.log, dryRun = false }) {
  const clause = clauseOf(entry);
  const name = `Page check: ${entry.id}`;
  const temporary = await mint();
  try {
    const z = await zone(entry.zone);
    const ruleset = (await cf(`/zones/${z.id}/rulesets/phases/${PHASE}/entrypoint`, { as: temporary.value })).result;
    const rules = ruleset.rules ?? [];
    const path = `/zones/${z.id}/rulesets/${ruleset.id}/rules`;
    log(`${entry.id}: ${rules.length} of ${MAX_RULES} custom rules are used in ${entry.zone}`);
    const own = rules.find((r) => r.description === name);
    const host = rules.find((r) => r !== own && (r.expression ?? "").includes(clause));
    const send = async (what, url, method, body) => {
      if (dryRun) { log(`${entry.id}: would ${what}`); return what; }
      if ((body?.expression?.length ?? 0) > MAX_EXPRESSION) throw new Error(`the rule would be ${body.expression.length} characters, over ${MAX_EXPRESSION}`);
      await cf(url, { method, as: temporary.value, body });
      const now = (await cf(`/zones/${z.id}/rulesets/phases/${PHASE}/entrypoint`, { as: temporary.value })).result.rules ?? [];
      const on = now.some((r) => r.enabled !== false && r.action === "managed_challenge" && (r.expression ?? "").includes(clause));
      if (on !== (entry.enabled !== false)) throw new Error(`Cloudflare did not keep the change: ${what}`);
      log(`${entry.id}: done, ${what}`);
      return what;
    };
    if (entry.enabled === false) {
      if (own) return await send("remove its rule", `${path}/${own.id}`, "DELETE");
      if (host) return await send(`take the check out of "${host.description}"`, `${path}/${host.id}`, "PATCH", kept(host, { expression: parted(host.expression, clause) }));
      log(`${entry.id}: ok, the check is off`);
      return null;
    }
    if ((own && own.enabled !== false && own.expression === clause) || (host && host.enabled !== false && host.action === "managed_challenge")) { log(`${entry.id}: ok, the check is on`); return null; }
    if (own) return await send("renew its rule", `${path}/${own.id}`, "PATCH", kept(own, { action: "managed_challenge", expression: clause, enabled: true }));
    if (rules.length < MAX_RULES) return await send("add its rule", path, "POST", { action: "managed_challenge", expression: clause, description: name, enabled: true });
    const into = rules.filter((r) => r.enabled !== false && r.action === "managed_challenge" && entry.join && (r.description ?? "").startsWith(entry.join));
    if (into.length !== 1) throw new Error(`all ${MAX_RULES} rules of ${entry.zone} are used, and ${into.length} rules start with "${entry.join ?? ""}"`);
    return await send(`put the check into "${into[0].description}"`, `${path}/${into[0].id}`, "PATCH", kept(into[0], { expression: joined(into[0].expression, clause) }));
  } finally {
    await drop(temporary);
  }
}

export function validatePageChecks(list, problems) {
  if (!Array.isArray(list)) { problems.push("pageChecks must be a list"); return; }
  const ids = new Set();
  for (const e of list) {
    const bad = (text) => problems.push(`pageChecks "${e.id}" ${text}`);
    for (const key of Object.keys(e)) if (!["id", "enabled", "zone", "host", "pages", "queries", "join"].includes(key)) bad(`has an unknown field "${key}"`);
    if (!/^[a-z0-9-]+$/.test(e.id ?? "")) bad("needs an id of lowercase letters, digits and dashes");
    if (ids.has(e.id)) bad("is there twice");
    ids.add(e.id);
    if (e.enabled !== undefined && typeof e.enabled !== "boolean") bad("needs enabled as true or false");
    if (!/^[a-z0-9.-]+$/.test(e.host ?? "") || !(e.host === e.zone || e.host.endsWith(`.${e.zone}`))) bad("needs a host in its zone");
    if (!Array.isArray(e.pages) || !e.pages.length || e.pages.some((p) => !/^\/[a-z0-9-]+(\/[a-z0-9-]+)*(\/\*)?$/.test(p) || NEVER.some((n) => p === n || (n !== "/" && p.startsWith(`${n}/`))))) bad(`needs pages such as "/watch" or "/watch/*", and none of ${NEVER.join(" ")}`);
    if (e.queries !== undefined && (!Array.isArray(e.queries) || e.queries.some((q) => !/^[a-z]+$/.test(q)))) bad("needs queries as parameter names");
    if (e.join !== undefined && (typeof e.join !== "string" || !e.join)) bad("needs join as the start of a rule's description");
  }
}
