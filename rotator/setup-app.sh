#!/usr/bin/env bash
# Run this once, as an owner of the flisk-sh organization. It makes the GitHub App "flisk-gel" that GEL writes to the
# organization's repositories with (ADR-0024), and saves its App ID and private key in the rotation environment of
# flisk-sh/secrets. Nothing is pasted: GitHub hands the key to this script, which passes it straight to `gh secret set`.
#
# What you do: click "Create GitHub App" on the page that opens, then install the App on All repositories.
# Safe to run again only after deleting the old App; GitHub refuses a second App with the same name.
set -euo pipefail

cd "$(dirname "$0")/.."
repo=flisk-sh/secrets
org=flisk-sh
name=flisk-gel

command -v gh >/dev/null || { echo "Install the GitHub CLI first: https://cli.github.com"; exit 1; }
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' || { echo "Node 22 or newer is needed."; exit 1; }
gh auth status >/dev/null 2>&1 || { echo "Run: gh auth login"; exit 1; }

open_page() { { command -v open >/dev/null && open "$1"; } || { command -v xdg-open >/dev/null && xdg-open "$1"; } || true; }

echo "1/4  The App manifest. A page on this computer opens and sends it to GitHub:"
echo "       name $name, private to $org, no webhook"
echo "       contents, pull requests, workflows and checks: write; metadata: read; no administration"
echo "     On GitHub, click 'Create GitHub App for $org'."

# A one-page server on 127.0.0.1: it posts the manifest to GitHub (a manifest has to be a form POST) and catches the
# one-time code GitHub sends back. It opens the page, prints its address on stderr and the code on stdout, then exits.
# shellcheck disable=SC2016 # the JavaScript below is not shell
code=$(ORG="$org" NAME="$name" node --input-type=module -e '
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
const state = randomBytes(16).toString("hex");
const server = createServer((request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  if (url.pathname === "/done") {
    const code = url.searchParams.get("code");
    if (url.searchParams.get("state") !== state || !/^[\w-]+$/.test(code ?? "")) {
      response.writeHead(400).end("This answer did not come from the page this script opened.");
      return;
    }
    response.writeHead(200, { "content-type": "text/plain" }).end("The App is made. Go back to the terminal.");
    process.stdout.write(code);
    server.close();
    return;
  }
  const manifest = {
    name: process.env.NAME,
    url: "https://github.com/flisk-sh/gel",
    description: "GEL: opens and merges fix pull requests in flisk-sh repositories. See flisk-sh/secrets ADR-0024.",
    public: false,
    hook_attributes: { url: "https://github.com/flisk-sh/gel", active: false },
    redirect_url: `http://127.0.0.1:${server.address().port}/done`,
    default_permissions: { contents: "write", pull_requests: "write", workflows: "write", checks: "write", metadata: "read" },
    default_events: [],
  };
  const value = JSON.stringify(manifest).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Make ${process.env.NAME}</title>
<form method="post" action="https://github.com/organizations/${process.env.ORG}/settings/apps/new?state=${state}">
<input type="hidden" name="manifest" value="${value}"><button>Send the manifest to GitHub</button></form>
<script>document.forms[0].submit()</script>`);
});
server.listen(0, "127.0.0.1", () => {
  const page = `http://127.0.0.1:${server.address().port}/`;
  console.error(`     ${page}`);
  execFile("open", [page], (error) => error && execFile("xdg-open", [page], () => {}));
});
setTimeout(() => { console.error("No answer from GitHub in 15 minutes."); process.exit(1); }, 900_000).unref();
')
[ -n "$code" ] || { echo "GitHub sent no code."; exit 1; }

echo
echo "2/4  Saving GEL_APP_ID and GEL_APP_PRIVATE_KEY in the rotation environment of $repo"
# The code works once, so the answer is kept in a variable (never in a file or an argument) and read twice from it.
app=$(gh api -X POST "app-manifests/$code/conversions")
field() { printf '%s' "$app" | node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => process.stdout.write(String(JSON.parse(s)[process.argv[1]])))' "$1"; }
field id | gh secret set GEL_APP_ID --repo "$repo" --env rotation
field pem | gh secret set GEL_APP_PRIVATE_KEY --repo "$repo" --env rotation
install_url="$(field html_url)/installations/new"
unset app

echo
echo "3/4  Install the App. On the page that opens: choose $org, then 'All repositories', then Install."
echo "     $install_url"
open_page "$install_url"
read -rp "Press Enter when it is installed: " _

echo
echo "4/4  What is left, by pull request in $repo:"
echo "     - set \"enabled\": true on gel-app in rotator/targets.json, and merge;"
echo "     - give the rotator's GitHub token (ROTATOR_GITHUB_TOKEN) Secrets: write on flisk-sh/gel;"
echo "     - then: gh workflow run rotate.yml -R $repo --ref main -f only=gel-app"
echo "       It checks the App reaches every repository and copies its ID and key to flisk-sh/gel."
echo
echo "To revoke it: https://github.com/organizations/$org/settings/installations (Uninstall), or delete the App."
