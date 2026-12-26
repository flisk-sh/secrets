// Keeps the Cloudflare zone settings listed in `zoneSettings` in targets.json as they are written there (ADR-0039), so
// nobody clicks a switch in the dashboard and a change is seen in review. The token exists only for this call.

/** The settings an entry may hold, and their values. Add one here only with a reason in an ADR. */
export const SETTINGS = { always_use_https: ["on", "off"] };

/** One zoneSettings entry. `cf`, `zone`, `mint` and `drop` as in open-paths.mjs. Returns what changed, or null. */
export async function enforceZoneSetting(entry, { cf, zone, mint, drop, log = console.log, dryRun = false }) {
  const temporary = await mint();
  try {
    const path = `/zones/${(await zone(entry.zone)).id}/settings/${entry.setting}`;
    const read = async () => (await cf(path, { as: temporary.value })).result?.value;
    const old = await read();
    if (old === entry.value) { log(`${entry.id}: ok, ${entry.setting} of ${entry.zone} is ${old}`); return null; }
    const what = `change ${entry.setting} of ${entry.zone} from ${old} to ${entry.value}`;
    if (dryRun) { log(`${entry.id}: would ${what}`); return what; }
    await cf(path, { method: "PATCH", as: temporary.value, body: { value: entry.value } });
    if ((await read()) !== entry.value) throw new Error(`Cloudflare did not keep the change: ${what}`);
    log(`${entry.id}: done, ${what}`);
    return what;
  } finally {
    await drop(temporary);
  }
}

export function validateZoneSettings(list, problems) {
  if (!Array.isArray(list)) { problems.push("zoneSettings must be a list"); return; }
  const ids = new Set(), places = new Set();
  for (const e of list) {
    const bad = (text) => problems.push(`zoneSettings "${e.id}" ${text}`);
    for (const key of Object.keys(e)) if (!["id", "zone", "setting", "value"].includes(key)) bad(`has an unknown field "${key}"`);
    if (!/^[a-z0-9-]+$/.test(e.id ?? "")) bad("needs an id of lowercase letters, digits and dashes");
    if (ids.has(e.id)) bad("is there twice");
    ids.add(e.id);
    if (!/^[a-z0-9.-]+\.[a-z]+$/.test(e.zone ?? "")) bad("needs a zone, such as flisk.si");
    if (!Object.hasOwn(SETTINGS, e.setting ?? "")) bad(`needs setting as one of ${Object.keys(SETTINGS).join(", ")}`);
    else if (!SETTINGS[e.setting].includes(e.value)) bad(`needs value as one of ${SETTINGS[e.setting].join(", ")}`);
    if (places.has(`${e.zone} ${e.setting}`)) bad(`sets ${e.setting} of ${e.zone} a second time`);
    places.add(`${e.zone} ${e.setting}`);
  }
}
