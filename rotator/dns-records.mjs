// Keeps the DNS text records listed in `dnsRecords` in targets.json as they are written there (ADR-0038), so a record is
// changed by a pull request and not by hand in Cloudflare. It touches only the listed record: the text record with the same
// name that starts with the same tag, such as v=DMARC1. It never deletes one. The token exists only for this call.
// An entry with `proxied` in place of `content` only sends the address record of that name through Cloudflare, or stops that (ADR-0044).

/** Pure: Cloudflare may give a text back in quotes, and a long one in several quoted parts. */
export const plain = (content) => (/^\s*"/.test(content ?? "") ? [...content.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1].replace(/\\(.)/g, "$1")).join("") : (content ?? "")).trim();

/** Pure: what a text record is, "v=DMARC1" for "v=DMARC1; p=reject;". Other text records of the name have another tag. */
export const tagOf = (content) => plain(content).split(/[;\s]/)[0];

/** An entry with `proxied`: switches it on the one address record of that name. It never makes a record or changes where it leads. */
async function enforceProxied(entry, path, { cf, as, log, dryRun }) {
  const read = async () => (await cf(`${path}?name=${encodeURIComponent(entry.name)}&per_page=100`, { as })).result.filter((r) => ["A", "AAAA", "CNAME"].includes(r.type) && r.name === entry.name);
  const found = await read();
  if (found.length !== 1) throw new Error(`${entry.name} has ${found.length} address records, and this changes exactly one`);
  const [old] = found, what = `${entry.proxied ? "send" : "stop sending"} ${entry.name} through Cloudflare`;
  if (old.proxied === entry.proxied) { log(`${entry.id}: ok, ${entry.name} is as written`); return null; }
  if (dryRun) { log(`${entry.id}: would ${what}`); return what; }
  await cf(`${path}/${old.id}`, { method: "PATCH", as, body: { proxied: entry.proxied } });
  const now = await read();
  if (now.length !== 1 || now[0].proxied !== entry.proxied) throw new Error(`Cloudflare did not keep the change: ${what}`);
  log(`${entry.id}: done, ${what}`);
  return what;
}

/** One dnsRecords entry. `cf`, `zone`, `mint` and `drop` as in open-paths.mjs. Returns what changed, or null. */
export async function enforceDnsRecord(entry, { cf, zone, mint, drop, log = console.log, dryRun = false }) {
  const temporary = await mint();
  try {
    const z = await zone(entry.zone);
    const path = `/zones/${z.id}/dns_records`;
    if ("proxied" in entry) return await enforceProxied(entry, path, { cf, as: temporary.value, log, dryRun });
    const read = async () => {
      const { result } = await cf(`${path}?type=TXT&name=${encodeURIComponent(entry.name)}&per_page=100`, { as: temporary.value });
      return result.filter((r) => r.type === "TXT" && r.name === entry.name && tagOf(r.content) === tagOf(entry.content));
    };
    const found = await read();
    // Mail servers ignore DMARC and SPF when there are two, and only a person can say which one is right.
    if (found.length > 1) throw new Error(`${entry.name} has ${found.length} ${tagOf(entry.content)} records, and there may be only one`);
    const [old] = found;
    if (old && plain(old.content) === entry.content) { log(`${entry.id}: ok, ${entry.name} is as written`); return null; }
    const what = old ? `change ${entry.name} from "${plain(old.content)}"` : `add ${entry.name}`;
    if (dryRun) { log(`${entry.id}: would ${what}`); return what; }
    if (old) await cf(`${path}/${old.id}`, { method: "PATCH", as: temporary.value, body: { content: entry.content } });
    else await cf(path, { method: "POST", as: temporary.value, body: { type: "TXT", name: entry.name, content: entry.content, ttl: 1 } });
    const now = await read();
    if (now.length !== 1 || plain(now[0].content) !== entry.content) throw new Error(`Cloudflare did not keep the change: ${what}`);
    log(`${entry.id}: done, ${what}`);
    return what;
  } finally {
    await drop(temporary);
  }
}

export function validateDnsRecords(list, problems) {
  if (!Array.isArray(list)) { problems.push("dnsRecords must be a list"); return; }
  const ids = new Set(), places = new Set();
  for (const e of list) {
    const bad = (text) => problems.push(`dnsRecords "${e.id}" ${text}`);
    for (const key of Object.keys(e)) if (!["id", "zone", "name", "content", "proxied"].includes(key)) bad(`has an unknown field "${key}"`);
    if (!/^[a-z0-9-]+$/.test(e.id ?? "")) bad("needs an id of lowercase letters, digits and dashes");
    if (ids.has(e.id)) bad("is there twice");
    ids.add(e.id);
    if (!/^[a-z0-9._-]+$/.test(e.name ?? "") || !(e.name === e.zone || e.name.endsWith(`.${e.zone}`))) bad("needs a full name in its zone");
    if ("proxied" in e) {
      if (typeof e.proxied !== "boolean" || "content" in e) bad("needs proxied true or false, and no content beside it");
      if (e.name === e.zone) bad("may not switch the zone's own name");
      if (places.has(e.name)) bad(`is a second proxied entry of ${e.name}`);
      places.add(e.name);
      continue;
    }
    if (typeof e.content !== "string" || !/^v=[A-Za-z0-9]+[; ][ -~]*$/.test(e.content) || /["\\]/.test(e.content) || e.content !== e.content.trim()) { bad('needs content that starts with a tag, such as "v=DMARC1; p=reject;", without quotes'); continue; }
    const place = `${e.name} ${tagOf(e.content)}`;
    if (places.has(place)) bad(`is a second ${tagOf(e.content)} record of ${e.name}`);
    places.add(place);
  }
}
