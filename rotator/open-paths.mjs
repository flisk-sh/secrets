// Keeps listed paths reachable through Cloudflare's zone firewall (ADR-0029). A custom rule that blocks or challenges
// one of them answers before the Worker runs, so a scanner, a directory or Claude itself gets a 403 page in place of
// the app's own answer: citable.flisk.si had a rule "citable GET /mcp block" that did exactly that.
// Each run turns such a rule off (never deletes it, so it can be turned on again in one click) with a Cloudflare token
// that exists only for this call. A rule whose description contains "[keep]" is left alone on purpose.

export const PHASE = "http_request_firewall_custom";
export const BLOCKING = new Set(["block", "challenge", "js_challenge", "managed_challenge"]);
export const KEEP = "[keep]";

/** Pure: true when this enabled rule stops a request to one of `paths` before the Worker runs. */
export function blocksPath(rule, paths) {
  if (!rule || rule.enabled === false || !BLOCKING.has(rule.action)) return false;
  if ((rule.description ?? "").includes(KEEP)) return false;
  const expr = rule.expression ?? "";
  // "/mcp" exactly, or a prefix such as "/mcp/" or starts_with(..., "/mcp")
  if (!paths.some((p) => expr.includes(`"${p}"`) || expr.includes(`"${p}/`))) return false;
  // A rule that names the path next to a negation most often exempts it ("... and not starts_with(path, "/mcp")").
  // Telling the two apart needs a parser for Cloudflare's rule language, so such a rule is left alone and logged.
  return !mayExempt(expr);
}

/** Pure: true when the expression negates something, so a path it names may be an exemption, not a target. */
export const mayExempt = (expr) => /\bnot\b|\bne\b|!=|!\s*\(|\bnot\s*\(/i.test(expr ?? "");

/** Pure: the body that turns one rule off and keeps everything else about it. */
export function disabledRule(rule) {
  const body = { action: rule.action, expression: rule.expression, description: rule.description ?? "", enabled: false };
  if (rule.action_parameters) body.action_parameters = rule.action_parameters;
  if (rule.ref) body.ref = rule.ref;
  return body;
}

/**
 * One openPaths entry. `zone(name)` returns the zone object; `mint()` returns a temporary token { id, value } that
 * may edit the zone's firewall rules; `drop(token)` deletes it. Returns the rules it turned off (or would, on a dry run).
 */
export async function enforceOpenPaths(entry, { cf, zone, mint, drop, log = console.log, dryRun = false }) {
  const changed = [];
  const temporary = await mint();
  try {
    for (const name of entry.zones) {
      const z = await zone(name);
      let ruleset;
      try {
        ruleset = (await cf(`/zones/${z.id}/rulesets/phases/${PHASE}/entrypoint`, { as: temporary.value })).result;
      } catch (error) {
        if (/answered 404/.test(error.message)) { log(`${entry.id}: ${name} has no custom rules`); continue; }
        throw error;
      }
      // Rules named in `restore` were turned off by mistake: turn them on again and mark them [keep], once.
      for (const rule of (ruleset.rules ?? []).filter((r) => r.enabled === false && (entry.restore ?? []).includes(r.description))) {
        changed.push(`${name}: restored "${rule.description}"`);
        if (dryRun) { log(`${entry.id}: would turn "${rule.description}" on again in ${name}`); continue; }
        await cf(`/zones/${z.id}/rulesets/${ruleset.id}/rules/${rule.id}`, { method: "PATCH", as: temporary.value, body: { ...disabledRule(rule), enabled: true, description: `${rule.description} ${KEEP}` } });
        rule.enabled = true;
        rule.description = `${rule.description} ${KEEP}`;
        log(`${entry.id}: turned "${rule.description}" on again in ${name}`);
      }
      for (const rule of (ruleset.rules ?? []).filter((r) => r.enabled !== false && BLOCKING.has(r.action) && !(r.description ?? "").includes(KEEP) && mayExempt(r.expression) && entry.paths.some((p) => (r.expression ?? "").includes(`"${p}`))))
        log(`${entry.id}: left "${rule.description || rule.id}" in ${name} alone: it names ${entry.paths.join(", ")} beside a negation, so it may exempt it`);
      const hits = (ruleset.rules ?? []).filter((r) => blocksPath(r, entry.paths));
      for (const rule of hits) {
        changed.push(`${name}: "${rule.description || rule.id}" (${rule.action})`);
        if (dryRun) { log(`${entry.id}: would turn off "${rule.description || rule.id}" in ${name}, it ${rule.action}s ${entry.paths.join(", ")}`); continue; }
        await cf(`/zones/${z.id}/rulesets/${ruleset.id}/rules/${rule.id}`, { method: "PATCH", as: temporary.value, body: disabledRule(rule) });
        log(`${entry.id}: turned off "${rule.description || rule.id}" in ${name}: it ${rule.action}ed ${entry.paths.join(", ")}. Put "${KEEP}" in its description to keep a rule like it.`);
      }
      if (!hits.length) log(`${entry.id}: ok, no custom rule in ${name} stops ${entry.paths.join(", ")}`);
    }
  } finally {
    await drop(temporary);
  }
  return changed;
}

export function validateOpenPaths(list, problems) {
  if (!Array.isArray(list)) { problems.push("openPaths must be a list"); return; }
  const ids = new Set();
  for (const e of list) {
    for (const key of Object.keys(e)) if (!["id", "zones", "paths", "restore"].includes(key)) problems.push(`openPaths "${e.id}" has an unknown field "${key}"`);
    if (!/^[a-z0-9-]+$/.test(e.id ?? "")) problems.push(`openPaths id "${e.id}" must be lowercase letters, digits and dashes`);
    if (ids.has(e.id)) problems.push(`openPaths id "${e.id}" is used twice`);
    ids.add(e.id);
    if (!Array.isArray(e.zones) || !e.zones.length) problems.push(`openPaths "${e.id}" needs zones`);
    if (e.restore !== undefined && (!Array.isArray(e.restore) || e.restore.some((d) => typeof d !== "string" || !d))) problems.push(`openPaths "${e.id}" needs restore as rule descriptions`);
    if (!Array.isArray(e.paths) || !e.paths.length || e.paths.some((p) => !/^\/[\w./-]*$/.test(p))) problems.push(`openPaths "${e.id}" needs paths that start with /`);
  }
}
