#!/usr/bin/env bash
# Run this once, as an owner of the flisk-sh organization. It makes the two GitHub Apps of ADR-0024 and saves each App ID
# and private key in the rotation environment of flisk-sh/secrets:
#   flisk-gel      GEL writes to the organization's repositories with it        GEL_APP_ID, GEL_APP_PRIVATE_KEY
#   flisk-rotator  the daily rotate run writes Actions secrets with it         ROTATOR_APP_ID, ROTATOR_APP_PRIVATE_KEY
# Nothing is pasted: GitHub hands each key to this script, which passes it straight to `gh secret set`.
#
# What you do, for each App: click "Create GitHub App" on the page that opens, then install it on All repositories.
# Safe to run again: an App whose two secrets are already saved is skipped.
set -euo pipefail

cd "$(dirname "$0")/.."
repo=flisk-sh/secrets
org=flisk-sh

command -v gh >/dev/null || { echo "Install the GitHub CLI first: https://cli.github.com"; exit 1; }
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' || { echo "Node 22 or newer is needed."; exit 1; }
gh auth status >/dev/null 2>&1 || { echo "Run: gh auth login"; exit 1; }

open_page() { { command -v open >/dev/null && open "$1"; } || { command -v xdg-open >/dev/null && xdg-open "$1"; } || true; }
saved=$(gh secret list --repo "$repo" --env rotation --json name --jq '.[].name')

# make_app <name> <id secret> <key secret> <url> <description> <permissions as JSON>
make_app() {
  if grep -qx "$2" <<<"$saved" && grep -qx "$3" <<<"$saved"; then
    echo "$1: $2 and $3 are already saved; skipped. Delete them first to make the App again."
    return
  fi
  echo
  echo "$1: a page on this computer opens and sends GitHub the App manifest:"
  echo "       private to $org, no webhook, permissions $6"
  echo "     On GitHub, click 'Create GitHub App for $org'."
  local code

  # A one-page server on 127.0.0.1: it posts the manifest to GitHub (a manifest has to be a form POST) and catches the
  # one-time code GitHub sends back. It opens the page, prints its address on stderr and the code on stdout, then exits.
  # shellcheck disable=SC2016 # the JavaScript below is not shell
  code=$(ORG="$org" NAME="$1" URL="$4" DESCRIPTION="$5" PERMISSIONS="$6" node --input-type=module -e '
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
const state = randomBytes(16).toString("hex");
let port;
let done = false;
const server = createServer((request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  // A browser also asks for /favicon.ico, sometimes after the code has arrived: answer only the two pages, and only once.
  if (done || !["/", "/done"].includes(url.pathname)) {
    response.writeHead(404).end();
    return;
  }
  if (url.pathname === "/done") {
    const code = url.searchParams.get("code");
    if (url.searchParams.get("state") !== state || !/^[\w-]+$/.test(code ?? "")) {
      response.writeHead(400).end("This answer did not come from the page this script opened.");
      return;
    }
    done = true;
    response.writeHead(200, { "content-type": "text/plain" }).end("The App is made. Go back to the terminal.");
    // stdout is a pipe, which Node writes asynchronously on macOS: exit only once the code is out.
    process.stdout.write(code, () => process.exit(0));
    return;
  }
  const manifest = {
    name: process.env.NAME,
    url: process.env.URL,
    description: process.env.DESCRIPTION,
    public: false,
    hook_attributes: { url: process.env.URL, active: false },
    redirect_url: `http://127.0.0.1:${port}/done`,
    default_permissions: JSON.parse(process.env.PERMISSIONS),
    default_events: [],
  };
  const value = JSON.stringify(manifest).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Make ${process.env.NAME}</title>
<form method="post" action="https://github.com/organizations/${process.env.ORG}/settings/apps/new?state=${state}">
<input type="hidden" name="manifest" value="${value}"><button>Send the manifest to GitHub</button></form>
<script>document.forms[0].submit()</script>`);
});
server.listen(0, "127.0.0.1", () => {
  port = server.address().port;
  const page = `http://127.0.0.1:${port}/`;
  console.error(`     ${page}`);
  execFile("open", [page], (error) => error && execFile("xdg-open", [page], () => {}));
});
setTimeout(() => { console.error("No answer from GitHub in 15 minutes."); process.exit(1); }, 900_000).unref();
')
  [ -n "$code" ] || { echo "GitHub sent no code."; exit 1; }

  # The code works once, so the answer is kept in a variable (never in a file or an argument) and read from it.
  local app install_url
  app=$(gh api -X POST "app-manifests/$code/conversions")
  field() { printf '%s' "$app" | node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => process.stdout.write(String(JSON.parse(s)[process.argv[1]])))' "$1"; }
  field id | gh secret set "$2" --repo "$repo" --env rotation
  field pem | gh secret set "$3" --repo "$repo" --env rotation
  install_url="$(field html_url)/installations/new"
  unset app
  echo "$1: saved $2 and $3 in the rotation environment of $repo."

  echo "$1: install it. On the page that opens: choose $org, then 'All repositories', then Install."
  echo "     $install_url"
  open_page "$install_url"
  read -rp "Press Enter when it is installed: " _
}

make_app flisk-gel GEL_APP_ID GEL_APP_PRIVATE_KEY https://github.com/flisk-sh/gel \
  "GEL: opens and merges fix pull requests in flisk-sh repositories. See flisk-sh/secrets ADR-0024." \
  '{"contents":"write","pull_requests":"write","workflows":"write","checks":"write","actions":"read","metadata":"read","administration":"write"}'
make_app flisk-rotator ROTATOR_APP_ID ROTATOR_APP_PRIVATE_KEY https://github.com/flisk-sh/secrets \
  "Stores the deploy tokens and App keys of flisk-sh/secrets as Actions secrets. See ADR-0024." \
  '{"contents":"read","secrets":"write","environments":"write","metadata":"read"}'

echo
echo "Done. The next rotate run uses flisk-rotator, checks both Apps, and copies GEL's ID and key to flisk-sh/gel."
echo "To start it now (after the pull request that added gel-app is merged):"
echo "  gh workflow run rotate.yml -R $repo --ref main -f only=gel-app"
echo "To revoke an App: https://github.com/organizations/$org/settings/installations (Uninstall), or delete it."
