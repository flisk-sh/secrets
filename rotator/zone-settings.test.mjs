import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { changedIds } from "./changed-ids.mjs";
import { createRotator, validateConfig } from "./rotate.mjs";
import { enforceZoneSetting, validateZoneSettings } from "./zone-settings.mjs";

const entry = { id: "example-https", zone: "example.com", setting: "always_use_https", value: "on" };

function zoneWith(value, { deaf = false } = {}) {
  const calls = [];
  let dropped = 0;
  const cf = async (path, { method = "GET", as, body } = {}) => {
    assert.equal(as, "tmp", "the parent token never edits settings");
    assert.equal(path, "/zones/z1/settings/always_use_https");
    if (method !== "GET") { calls.push({ method, body }); if (!deaf) value = body.value; }
    return { result: { id: "always_use_https", value } };
  };
  return { calls, dropped: () => dropped, deps: { cf, zone: async () => ({ id: "z1" }), mint: async () => ({ id: "t", value: "tmp" }), drop: async () => { dropped++; }, log: () => {} } };
}

test("a different value is changed once, and the token is deleted each time", async () => {
  const z = zoneWith("off");
  assert.equal(await enforceZoneSetting(entry, z.deps), "change always_use_https of example.com from off to on");
  assert.equal(await enforceZoneSetting(entry, z.deps), null);
  assert.deepEqual(z.calls, [{ method: "PATCH", body: { value: "on" } }]);
  assert.equal(z.dropped(), 2);
});

test("a dry run changes nothing, and it says so when Cloudflare did not keep the change", async () => {
  const dry = zoneWith("off");
  assert.match(await enforceZoneSetting(entry, { ...dry.deps, dryRun: true }), /from off to on/);
  assert.equal(dry.calls.length, 0);
  const deaf = zoneWith("off", { deaf: true });
  await assert.rejects(enforceZoneSetting(entry, deaf.deps), /did not keep/);
  assert.equal(deaf.dropped(), 1);
});

test("entries are validated, and the real file keeps https on for flisk.si", () => {
  const problems = (...list) => { const p = []; validateZoneSettings(list.map((e) => ({ ...entry, ...e })), p); return p.length; };
  assert.equal(problems({}), 0);
  assert.equal(problems({ value: "off" }), 0);
  for (const bad of [{ setting: "ssl" }, { setting: "toString" }, { value: true }, { zone: "example" }, { id: "A" }, { note: "x" }]) assert.equal(problems(bad), 1, JSON.stringify(bad));
  assert.equal(problems({}, { id: "again", value: "off" }), 1, "one setting of a zone twice");
  const real = JSON.parse(readFileSync(new URL("./targets.json", import.meta.url), "utf8"));
  validateConfig(real);
  assert.equal(real.zoneSettings.find((e) => e.zone === "flisk.si" && e.setting === "always_use_https").value, "on");
});

test("a merge that changes an entry runs it at once, with one token for that zone's settings", async () => {
  assert.deepEqual(changedIds({}, { zoneSettings: [entry] }), ["example-https"]);
  const account = "a".repeat(32), tokens = [], deleted = [];
  let value = "off";
  const cf = async (path, { method = "GET", as, body } = {}) => {
    if (path.includes("/settings/")) { assert.equal(as, "tmp"); if (method === "PATCH") value = body.value; return { result: { value } }; }
    if (path.startsWith("/zones")) return { result: [{ id: "z1", account: { id: account } }] };
    if (path.includes("/permission_groups")) return { result: [{ id: "g-set", name: "Zone Settings Write", scopes: ["com.cloudflare.api.account.zone"] }] };
    if (path.endsWith("/tokens") && method === "POST") { tokens.push(body); return { result: { ...body, id: "t1", value: "tmp", status: "active" } }; }
    if (method === "DELETE") { deleted.push(path.split("/").at(-1)); return { result: {} }; }
    return { result: path.includes("/verify") ? { status: "active" } : [] };
  };
  const config = { rotateAfterDays: 60, expiresAfterDays: 90, graceHours: 24, targets: [{ id: "site", enabled: true, repo: "o/site", secret: "CF", permissions: ["Zone Settings Write"], zones: ["example.com"] }], zoneSettings: [entry] };
  await createRotator({ config, cf, runGh: async () => "", accountId: account, wait: async () => {}, log: () => {} }).run({ only: "example-https", force: true });
  assert.equal(value, "on");
  assert.equal(tokens.length, 1);
  assert.deepEqual(Object.keys(tokens[0].policies[0].resources), ["com.cloudflare.api.account.zone.z1"]);
  assert.deepEqual(deleted, ["t1"]);
});
