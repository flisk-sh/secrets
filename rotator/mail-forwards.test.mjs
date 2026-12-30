import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { changedIds } from "./changed-ids.mjs";
import { enforceMailForward, validateMailForwards } from "./mail-forwards.mjs";
import { validateConfig } from "./rotate.mjs";

const entry = { id: "b-hello", zone: "b.example", address: "hello@b.example", like: "hello@a.example" };
const rule = (to, dest, extra = {}) => ({ id: `r-${to}`, enabled: true, matchers: [{ type: "literal", field: "to", value: to }], actions: [{ type: "forward", value: [dest] }], ...extra });

function zones({ a = [], b = [], catchAll = { enabled: false, actions: [{ type: "drop" }] }, fail } = {}) {
  const calls = [], logs = [];
  let dropped = 0;
  const cf = async (path, { method = "GET", as, body } = {}) => {
    assert.equal(as, "tmp", "the parent token never edits mail rules");
    if (path.endsWith("/catch_all")) return { result: catchAll };
    const list = path.startsWith("/zones/a.example/") ? a : b;
    if (method === "GET") return { result: structuredClone(list) };
    calls.push({ method, path, body });
    if (fail) throw new Error(fail);
    if (method === "POST") list.push({ id: "new", ...body });
    if (method === "PUT") Object.assign(list.find((r) => r.id === path.split("/").at(-1)), body);
    return { result: {} };
  };
  return { calls, logs, dropped: () => dropped, deps: { cf, zone: async (name) => ({ id: name }), mint: async () => ({ id: "t", value: "tmp" }), drop: async () => { dropped++; }, log: (l) => logs.push(l) } };
}

test("the rule is added with the delivery of the other address, once, and the destination is not printed", async () => {
  const z = zones({ a: [rule("hello@a.example", "me@private.example")] });
  await enforceMailForward(entry, z.deps);
  await enforceMailForward(entry, z.deps);
  assert.deepEqual(z.calls.map((c) => c.method), ["POST"]);
  assert.deepEqual(z.calls[0].body.actions, [{ type: "forward", value: ["me@private.example"] }]);
  assert.equal(z.dropped(), 2);
  assert.doesNotMatch(z.logs.join(" "), /private/);
});

test("without its own rule the catch-all is copied, a different rule is put back, others are not touched", async () => {
  const other = rule("x@b.example", "x@private.example");
  const z = zones({ b: [other, rule("hello@b.example", "old@private.example")], catchAll: { enabled: true, actions: [{ type: "forward", value: ["me@private.example"] }] } });
  await enforceMailForward(entry, z.deps);
  assert.deepEqual(z.calls.map((c) => [c.method, c.path]), [["PUT", "/zones/b.example/email/routing/rules/r-hello@b.example"]]);
});

test("nothing to copy, or an error that names an address, fails without printing it", async () => {
  const none = zones();
  await assert.rejects(enforceMailForward(entry, none.deps), /nothing to copy/);
  assert.equal(none.calls.length, 0);
  const broken = zones({ a: [rule("hello@a.example", "me@private.example")], fail: "destination me@private.example is not verified" });
  await assert.rejects(enforceMailForward(entry, broken.deps), (e) => !e.message.includes("private") && /not verified/.test(e.message));
  assert.equal(broken.dropped(), 1);
});

test("targets.json is valid, holds no destination, and a merge runs a new entry at once", () => {
  const config = JSON.parse(readFileSync(new URL("./targets.json", import.meta.url), "utf8"));
  validateConfig(config);
  assert.ok(config.mailForwards.some((e) => e.address === "hello@flisk.si" && e.like === "hello@flisk.sh"));
  assert.ok(changedIds({}, config).includes("flisk-si-hello"));
  const problems = [];
  validateMailForwards([{ id: "x", zone: "b.example", address: "a@c.example", like: "a@c.example" }], problems);
  assert.equal(problems.length, 2);
});
