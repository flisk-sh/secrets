// Runs setup-app.sh against a stand-in for GitHub: no network, no real App. Run with: node --test rotator/*.test.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { manifestOf } from "./setup-app.mjs";

const SCRIPT = fileURLToPath(new URL("setup-app.sh", import.meta.url));
const { workerApps } = JSON.parse(readFileSync(new URL("targets.json", import.meta.url), "utf8"));

/** `gh` that answers like GitHub and keeps what it is given, and `open` that is the person: it presses the button. */
function setup({ saved = [], failOn = "", answer = {}, node = "" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "setup-app-"));
  const program = (name, code) => {
    writeFileSync(join(dir, name), `#!/usr/bin/env node\n${code}`);
    chmodSync(join(dir, name), 0o755);
  };
  if (node) {
    writeFileSync(join(dir, "node"), `#!/usr/bin/env bash\nreal=${JSON.stringify(process.execPath)}\n${node}\nexec "$real" "$@"\n`);
    chmodSync(join(dir, "node"), 0o755);
  }
  program("gh", `
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(dir, "calls"))}, args.join(" ") + "\\n");
if (args[0] === "secret" && args[1] === "list") console.log(${JSON.stringify(saved.join("\n"))});
if (args[0] === "secret" && args[1] === "set") {
  if (args[2] === ${JSON.stringify(failOn)}) process.exit(1);
  fs.writeFileSync(${JSON.stringify(dir)} + "/saved-" + args[2], fs.readFileSync(0));
}
if (args[0] === "api") {
  const name = args.at(-1).split("/")[1];
  console.log(JSON.stringify({ id: 42, slug: name, client_id: "Iv1." + name, client_secret: "SECRET-client-" + name, webhook_secret: "SECRET-hook", pem: "SECRET-pem-" + name + "\\nline two\\n", html_url: "https://github.com/apps/" + name, ...${JSON.stringify(answer)} }));
}`);
  program("open", `
(async () => {
  const page = await (await fetch(process.argv[2])).text();
  const action = /action="([^"]+)"/.exec(page)[1];
  const manifest = JSON.parse(/name="manifest" value="([^"]+)"/.exec(page)[1].replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&amp;/g, "&"));
  const code = manifest.name.toLowerCase().replaceAll(" ", "-");
  require("node:fs").writeFileSync(${JSON.stringify(dir)} + "/manifest-" + code, JSON.stringify({ action, manifest }));
  await fetch(manifest.redirect_url + "?code=" + code + "&state=" + new URL(action).searchParams.get("state"));
})();`);
  const read = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : null);
  const run = (...args) =>
    new Promise((resolve) => execFile("bash", [SCRIPT, ...args], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, timeout: 30_000 }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, text: stdout + stderr })));
  return { run, read, saved: (name) => read(`saved-${name}`), manifest: (name) => JSON.parse(read(`manifest-${name}`)), calls: () => read("calls") ?? "" };
}

test("one run makes both Apps, saves only what each one needs, and starts one rotate run", async () => {
  const w = setup();
  const { code, text } = await w.run("projects", "ship");
  assert.equal(code, 0, text);
  assert.equal(w.saved("PROJECTS_APP_SLUG"), "flisk-chat-projects");
  assert.equal(w.saved("PROJECTS_APP_CLIENT_ID"), "Iv1.flisk-chat-projects");
  assert.equal(w.saved("PROJECTS_APP_CLIENT_SECRET"), "SECRET-client-flisk-chat-projects");
  assert.equal(w.saved("SHIP_APP_SLUG"), "flisk-ship-repositories");
  assert.equal(w.saved("SHIP_APP_ID"), "42");
  assert.equal(w.saved("SHIP_APP_PRIVATE_KEY"), "SECRET-pem-flisk-ship-repositories\nline two");
  assert.equal(w.calls().match(/^secret set /gm).length, 6, "the private key of one and the client secret of the other are thrown away");
  assert.equal(w.calls().match(/^workflow run rotate\.yml/gm).length, 1);
  assert.doesNotMatch(text + w.calls(), /SECRET-/, "no secret on the screen or in a command");
});

test("each App asks GitHub for exactly the permissions targets.json declares", async () => {
  const w = setup();
  await w.run("projects", "ship");
  for (const [slug, id, more] of [
    ["flisk-chat-projects", "projects-app", { callback_urls: ["https://connectors.flisk.si/oauth/github/callback"], request_oauth_on_install: false }],
    ["flisk-ship-repositories", "ship-app", { setup_url: "https://ship.flisk.si/", setup_on_update: true, request_oauth_on_install: false }],
  ]) {
    const { action, manifest } = w.manifest(slug);
    assert.match(action, /^https:\/\/github\.com\/organizations\/flisk-sh\/settings\/apps\/new\?state=[0-9a-f]{32}$/);
    assert.deepEqual(manifest.default_permissions, workerApps.find((a) => a.id === id).permissions);
    assert.equal(manifest.public, true);
    assert.equal(manifest.hook_attributes.active, false);
    const { redirect_url: _, ...rest } = manifest;
    assert.deepEqual(rest, manifestOf(workerApps.find((a) => a.id === id)), "setup-app.mjs offers the same App");
    for (const [key, value] of Object.entries(more)) assert.deepEqual(manifest[key], value, key);
  }
});

test("an App that is saved is skipped, and a second run with nothing to make starts nothing", async () => {
  const names = ["PROJECTS_APP_SLUG", "PROJECTS_APP_CLIENT_ID", "PROJECTS_APP_CLIENT_SECRET"];
  const w = setup({ saved: names });
  const { code, text } = await w.run("projects");
  assert.equal(code, 0, text);
  assert.match(text, /already saved; skipped/);
  assert.doesNotMatch(w.calls(), /secret set|workflow run|^api/m);
});

test("a secret that cannot be saved, or that GitHub did not send, stops the script", async () => {
  for (const w of [setup({ failOn: "SHIP_APP_ID" }), setup({ answer: { id: undefined, pem: null } })]) {
    const { code, text } = await w.run("ship");
    assert.notEqual(code, 0);
    assert.doesNotMatch(text, /saved SHIP_APP|Done\./);
    assert.doesNotMatch(w.calls(), /workflow run/);
    assert.equal(w.saved("SHIP_APP_PRIVATE_KEY"), null, "nothing empty is saved, or the next run would skip the App");
  }
});

test("a node that is really Bun works: it gives code after -e no arguments", async () => {
  const w = setup({ node: 'if [ "$1" = -e ]; then exec "$real" -e "$2"; fi' });
  const { code, text } = await w.run("projects", "ship");
  assert.equal(code, 0, text);
  assert.equal(w.saved("PROJECTS_APP_CLIENT_SECRET"), "SECRET-client-flisk-chat-projects");
  assert.equal(w.saved("SHIP_APP_PRIVATE_KEY"), "SECRET-pem-flisk-ship-repositories\nline two");
});

test("a node that cannot read GitHub's answer stops the script before an App is made", async () => {
  const w = setup({ node: 'if [ "$1" = -e ] && [ -n "$FIELD" ]; then exit 1; fi' });
  const { code, text } = await w.run("ship");
  assert.equal(code, 1);
  assert.match(text, /No App was made/);
  assert.doesNotMatch(w.calls(), /^api/m);
  assert.equal(w.read("manifest-flisk-ship-repositories"), null);
});

test("an unknown name makes nothing", async () => {
  const w = setup();
  const { code, text } = await w.run("shop");
  assert.equal(code, 1);
  assert.match(text, /no App called 'shop'/);
  assert.equal(w.calls(), "");
});
