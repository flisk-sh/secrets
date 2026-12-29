import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { changedIds } from "./changed-ids.mjs";
import { enforceDnsRecord, plain, validateDnsRecords } from "./dns-records.mjs";
import { createRotator, validateConfig } from "./rotate.mjs";

const entry = { id: "example-dmarc", zone: "example.com", name: "_dmarc.example.com", content: "v=DMARC1; p=reject; rua=mailto:a@reports.example;" };
const txt = (id, content, name = entry.name) => ({ id, type: "TXT", name, content });

// A zone that keeps what it is told, unless `deaf`. Like Cloudflare, it gives a text back in quotes.
function zoneWith(records, { deaf = false } = {}) {
  const calls = [], logs = [];
  let dropped = 0;
  const cf = async (path, { method = "GET", as, body } = {}) => {
    assert.equal(as, "tmp", "the parent token never edits records");
    if (method === "GET") return { result: structuredClone(records) };
    calls.push({ path, method, body });
    if (deaf) return { result: {} };
    if (method === "POST") records.push({ id: "new", ...body, content: `"${body.content}"` });
    if (method === "PATCH") Object.assign(records.find((r) => r.id === path.split("/").at(-1)), body);
    return { result: {} };
  };
  return { records, calls, logs, dropped: () => dropped, deps: { cf, zone: async () => ({ id: "z1" }), mint: async () => ({ id: "t", value: "tmp" }), drop: async () => { dropped++; }, log: (l) => logs.push(l) } };
}

test("a record that is as written stays, with or without quotes, and the token is deleted", async () => {
  for (const content of [entry.content, `"${entry.content}"`, '"v=DMARC1; p=reject; " "rua=mailto:a@reports.example;"']) {
    const z = zoneWith([txt("d", content)]);
    assert.equal(await enforceDnsRecord(entry, z.deps), null);
    assert.equal(z.calls.length, 0);
    assert.equal(z.dropped(), 1);
  }
  assert.equal(plain('"a\\"b"'), 'a"b');
});

test("a changed record is put back, a missing one is added, and a second run changes nothing", async () => {
  const changed = zoneWith([txt("d", "v=DMARC1; p=none;")]);
  await enforceDnsRecord(entry, changed.deps);
  await enforceDnsRecord(entry, changed.deps);
  assert.deepEqual(changed.calls, [{ path: "/zones/z1/dns_records/d", method: "PATCH", body: { content: entry.content } }]);
  const missing = zoneWith([]);
  await enforceDnsRecord(entry, missing.deps);
  await enforceDnsRecord(entry, missing.deps);
  assert.deepEqual(missing.calls, [{ path: "/zones/z1/dns_records", method: "POST", body: { type: "TXT", name: entry.name, content: entry.content, ttl: 1 } }]);
});

test("other records of the name and of the zone are not touched", async () => {
  const others = [txt("o", "google-site-verification=x"), txt("s", "v=spf1 -all"), txt("p", "v=DMARC1; p=none;", "_dmarc.mail.example.com")];
  const z = zoneWith([...others]);
  await enforceDnsRecord(entry, z.deps);
  assert.deepEqual(z.calls.map((c) => c.method), ["POST"]);
  assert.deepEqual(z.records.slice(0, 3), others);
});

test("it says so when there are two, and when Cloudflare did not keep the change", async () => {
  const two = zoneWith([txt("a", entry.content), txt("b", "v=DMARC1; p=none;")]);
  await assert.rejects(enforceDnsRecord(entry, two.deps), /has 2 v=DMARC1 records/);
  assert.equal(two.calls.length, 0);
  const deaf = zoneWith([], { deaf: true });
  await assert.rejects(enforceDnsRecord(entry, deaf.deps), /did not keep/);
  assert.equal(deaf.dropped(), 1);
});

const proxied = { id: "example-shop-proxied", zone: "example.com", name: "shop.example.com", proxied: true };
const address = (over) => ({ id: "c", type: "CNAME", name: proxied.name, content: "me.github.io", proxied: false, ...over });

test("a proxied entry switches only the proxy of the one address record of that name", async () => {
  const others = [txt("t", "v=x; y", proxied.name), address({ id: "o", name: "other.example.com" })];
  const z = zoneWith([address(), ...structuredClone(others)]);
  await enforceDnsRecord(proxied, z.deps);
  assert.equal(await enforceDnsRecord(proxied, z.deps), null, "a second run changes nothing");
  assert.deepEqual(z.calls, [{ path: "/zones/z1/dns_records/c", method: "PATCH", body: { proxied: true } }]);
  assert.deepEqual(z.records, [address({ proxied: true }), ...others]);
  assert.equal(z.dropped(), 2);
  await enforceDnsRecord({ ...proxied, proxied: false }, z.deps);
  assert.deepEqual(z.records[0], address(), "false undoes it");
});

test("a proxied entry makes no record, does not choose between two, and says when it was not kept", async () => {
  for (const records of [[], [address({ type: "A" }), address({ id: "d", type: "AAAA" })]]) {
    const z = zoneWith(records);
    await assert.rejects(enforceDnsRecord(proxied, z.deps), /exactly one/);
    assert.equal(z.calls.length, 0);
  }
  await assert.rejects(enforceDnsRecord(proxied, zoneWith([address()], { deaf: true }).deps), /did not keep/);
  const dry = zoneWith([address()]);
  assert.equal(await enforceDnsRecord(proxied, { ...dry.deps, dryRun: true }), "send shop.example.com through Cloudflare");
  assert.equal(dry.calls.length, 0);
  const problems = (...list) => { const p = []; validateDnsRecords(list.map((e) => ({ ...proxied, ...e })), p); return p.length; };
  assert.equal(problems({}), 0);
  for (const bad of [{ proxied: "yes" }, { content: "v=DMARC1; p=none;" }, { name: "example.com" }, { name: "shop.other.com" }]) assert.equal(problems(bad), 1, JSON.stringify(bad));
  assert.equal(problems({}, { id: "again" }), 1);
});

test("a dry run changes nothing", async () => {
  const z = zoneWith([]);
  assert.equal(await enforceDnsRecord(entry, { ...z.deps, dryRun: true }), "add _dmarc.example.com");
  assert.equal(z.calls.length, 0);
});

test("entries are validated, and the real file keeps flisk.si's DMARC strict and with reports", () => {
  const problems = (...list) => { const p = []; validateDnsRecords(list.map((e) => ({ ...entry, ...e })), p); return p.length; };
  assert.equal(problems({}), 0);
  for (const bad of [{ name: "_dmarc.other.com" }, { name: "@" }, { content: "hello" }, { content: `"${entry.content}"` }, { content: `${entry.content} ` }, { content: undefined }, { type: "MX" }, { id: "A" }]) assert.equal(problems(bad), 1, JSON.stringify(bad));
  assert.equal(problems({}, { id: "again" }), 1, "two records of one kind at one name");
  const real = JSON.parse(readFileSync(new URL("./targets.json", import.meta.url), "utf8"));
  validateConfig(real);
  const dmarc = real.dnsRecords.find((e) => e.name === "_dmarc.flisk.si");
  assert.match(dmarc.content, /^v=DMARC1; p=reject; rua=mailto:[^\s;]+@dmarc-reports\.cloudflare\.net;$/);
});

test("a merge that adds or changes a record runs it at once", () => {
  assert.deepEqual(changedIds({}, { dnsRecords: [entry] }), ["example-dmarc"]);
  assert.deepEqual(changedIds({ dnsRecords: [entry] }, { dnsRecords: [entry] }), []);
});

test("a run with only its id mints one DNS token for that zone and deletes it", async () => {
  const account = "a".repeat(32), records = [], tokens = [], deleted = [];
  const cf = async (path, { method = "GET", as, body } = {}) => {
    if (path.includes("/dns_records")) {
      assert.equal(as, "tmp");
      if (method === "POST") records.push({ id: "r1", ...body });
      return { result: [...records] };
    }
    if (path.startsWith("/zones")) return { result: [{ id: "z1", account: { id: account } }] };
    if (path.includes("/permission_groups")) return { result: [{ id: "g-dns", name: "DNS Write", scopes: ["com.cloudflare.api.account.zone"] }] };
    if (path.endsWith("/tokens") && method === "POST") { tokens.push(body); return { result: { ...body, id: "t1", value: "tmp", status: "active" } }; }
    if (method === "DELETE") { deleted.push(path.split("/").at(-1)); return { result: {} }; }
    return { result: path.includes("/verify") ? { status: "active" } : [] };
  };
  const config = { rotateAfterDays: 60, expiresAfterDays: 90, graceHours: 24, targets: [{ id: "site", enabled: true, repo: "o/site", secret: "CF", permissions: ["DNS Write"], zones: ["example.com"] }], dnsRecords: [entry] };
  await createRotator({ config, cf, runGh: async () => "", accountId: account, wait: async () => {}, log: () => {} }).run({ only: "example-dmarc", force: true });
  assert.equal(tokens.length, 1);
  assert.deepEqual(tokens[0].policies.map((p) => [p.permission_groups.map((g) => g.id), Object.keys(p.resources)]), [[["g-dns"], ["com.cloudflare.api.account.zone.z1"]]]);
  assert.equal(records[0].content, entry.content);
  assert.deepEqual(deleted, ["t1"]);
});
