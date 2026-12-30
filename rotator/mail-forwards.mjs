// Keeps the mail addresses listed in `mailForwards` in targets.json (ADR-0046). Mail to `address` goes where mail to `like`
// goes: the rule's actions are copied from that address, or from its zone's catch-all. So the private destination is
// written nowhere in this public repository, and it is never printed. The token exists only for this call.

const RULES = (zone) => `/zones/${zone}/email/routing/rules`;
const domainOf = (address) => address.split("@")[1];
const isFor = (rule, address) => rule.matchers?.length === 1 && rule.matchers[0].type === "literal" && rule.matchers[0].field === "to" && rule.matchers[0].value === address;
const delivers = (rule) => rule?.enabled === true && rule.actions?.length > 0 && rule.actions.every((a) => a.type === "forward" || a.type === "worker");
const shape = (actions) => JSON.stringify((actions ?? []).map((a) => [a.type, a.value ?? []]));

/** One mailForwards entry. `cf`, `zone`, `mint` and `drop` as in open-paths.mjs. Returns what changed, or null. */
export async function enforceMailForward(entry, { cf, zone, mint, drop, log = console.log, dryRun = false }) {
  const temporary = await mint();
  try {
    const as = temporary.value;
    const rulesOf = async (id) => {
      const all = [];
      for (let page = 1; ; page++) {
        const { result } = await cf(`${RULES(id)}?per_page=50&page=${page}`, { as });
        all.push(...result);
        if (result.length < 50) return all;
      }
    };
    const source = (await zone(domainOf(entry.like))).id, target = (await zone(entry.zone)).id;
    let from = (await rulesOf(source)).find((r) => isFor(r, entry.like) && delivers(r));
    if (!from) from = (await cf(`${RULES(source)}/catch_all`, { as })).result;
    if (!delivers(from)) throw new Error(`mail to ${entry.like} is not delivered by Email Routing, so there is nothing to copy`);
    const read = async () => {
      const found = (await rulesOf(target)).filter((r) => isFor(r, entry.address));
      if (found.length > 1) throw new Error(`${entry.address} has ${found.length} rules, and there may be only one`);
      return found[0];
    };
    const same = (rule) => rule?.enabled === true && shape(rule.actions) === shape(from.actions);
    const old = await read();
    if (same(old)) { log(`${entry.id}: ok, ${entry.address} goes where ${entry.like} goes`); return null; }
    const what = `${old ? "change" : "add"} the rule of ${entry.address}, the same delivery as ${entry.like}`;
    if (dryRun) { log(`${entry.id}: would ${what}`); return what; }
    const body = { name: `${entry.id} (flisk-sh/secrets ADR-0046)`, enabled: true, matchers: [{ type: "literal", field: "to", value: entry.address }], actions: from.actions.map(({ type, value }) => ({ type, value })) };
    const id = old?.tag ?? old?.id;
    await cf(old ? `${RULES(target)}/${id}` : RULES(target), { method: old ? "PUT" : "POST", as, body });
    if (!same(await read())) throw new Error(`Cloudflare did not keep the change: ${what}`);
    log(`${entry.id}: done, ${what}`);
    return what;
  } catch (error) {
    // This log is public: no address other than the two written in targets.json may reach it.
    throw new Error(String(error.message).replace(/[^\s"'<>]+@[^\s"'<>,;]+/g, (a) => (a === entry.address || a === entry.like ? a : "[address]")));
  } finally {
    await drop(temporary);
  }
}

export function validateMailForwards(list, problems) {
  if (!Array.isArray(list)) { problems.push("mailForwards must be a list"); return; }
  const ids = new Set(), places = new Set();
  const address = /^[a-z0-9._-]+@[a-z0-9-]+\.[a-z]+$/;
  for (const e of list) {
    const bad = (text) => problems.push(`mailForwards "${e.id}" ${text}`);
    for (const key of Object.keys(e)) if (!["id", "zone", "address", "like"].includes(key)) bad(`has an unknown field "${key}"`);
    if (!/^[a-z0-9-]+$/.test(e.id ?? "")) bad("needs an id of lowercase letters, digits and dashes");
    if (ids.has(e.id)) bad("is there twice");
    ids.add(e.id);
    if (!address.test(e.address ?? "") || domainOf(e.address) !== e.zone) bad("needs an address in its zone");
    if (!address.test(e.like ?? "") || e.like === e.address) bad("needs like, another address whose delivery it copies");
    if (places.has(e.address)) bad(`lists ${e.address} a second time`);
    places.add(e.address);
  }
}
