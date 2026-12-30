#!/usr/bin/env bash
# Run this once, as an owner of the flisk-sh organization. It makes our GitHub Apps and saves what each one needs in the
# rotation environment of flisk-sh/secrets:
#   gel       flisk-gel       GEL writes to the organization's repositories (ADR-0024)      GEL_APP_ID, GEL_APP_PRIVATE_KEY
#   rotator   flisk-rotator   the daily rotate run writes Actions secrets (ADR-0024)        ROTATOR_APP_ID, ROTATOR_APP_PRIVATE_KEY
#   projects  Flisk Chat Projects      Flisk saves people's changes to their repositories (ADR-0040) PROJECTS_APP_CLIENT_ID, _CLIENT_SECRET, _SLUG
#   ship      Flisk Ship Repositories  Ship reads people's private repositories (ADR-0040)           SHIP_APP_ID, _PRIVATE_KEY, _SLUG
# The last two are also made without a computer, by the workflow setup-app.yml (ADR-0043). Use this when connectors.flisk.si is down.
# Nothing is pasted: GitHub hands each key to this script, which passes it straight to `gh secret set`.
#
#   ./rotator/setup-app.sh                 all four
#   ./rotator/setup-app.sh projects ship   only these
#
# What you do, for each App: click "Create GitHub App" on the page that opens. flisk-gel and flisk-rotator are then also
# installed on All repositories. Safe to run again: an App whose secrets are already saved is skipped.
set -euo pipefail

for name in "$@"; do
  case "$name" in
    gel | rotator | projects | ship) ;;
    *) echo "There is no App called '$name'. Choose from: gel rotator projects ship"; exit 1 ;;
  esac
done
chosen=" $* "
wanted() { [ "$chosen" = "  " ] || [[ "$chosen" == *" $1 "* ]]; }

cd "$(dirname "$0")/.."
repo=flisk-sh/secrets
org=flisk-sh

command -v gh >/dev/null || { echo "Install the GitHub CLI first: https://cli.github.com"; exit 1; }
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' || { echo "Node 22 or newer is needed."; exit 1; }
gh auth status >/dev/null 2>&1 || { echo "Run: gh auth login"; exit 1; }

open_page() { { command -v open >/dev/null && open "$1"; } || { command -v xdg-open >/dev/null && xdg-open "$1"; } || true; }
app_page=""
made=no
started=""
saved=$(gh secret list --repo "$repo" --env rotation --json name --jq '.[].name')

# field <name>: one value of GitHub's answer, which is in $app. The name goes in the environment and not as an argument:
# on some computers `node` is Bun, and Bun does not pass arguments on to code after -e.
# shellcheck disable=SC2016 # the JavaScript below is not shell
field() { printf '%s' "$app" | FIELD="$1" node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => { const name = process.env.FIELD, v = JSON.parse(s)[name]; if (!v) throw new Error(`GitHub sent no ${name}`); process.stdout.write(String(v)); })'; }
# GitHub sends an App's keys only once. So try the reading first: failing after the press leaves an App without keys.
app='{"id":42}'
[ "$(field id)" = 42 ] || { echo "The node on this computer cannot read GitHub's answer: $(command -v node). No App was made. Install Node 22 or newer."; exit 1; }
unset app

# make_app <name> <saved values> <url> <description> <permissions as JSON> [<more of the manifest as JSON>]
# <saved values>: what to keep of GitHub's answer and under which name, as "field:SECRET field:SECRET". The rest of the
# answer is thrown away. Sets `made` to yes or no. Never call it in a condition: that turns `set -e` off inside it, and a
# secret that could not be saved would look saved.
make_app() {
  local pair all=yes names=""
  made=no
  for pair in $2; do
    names="$names ${pair#*:}"
    grep -qx "${pair#*:}" <<<"$saved" || all=no
  done
  if [ "$all" = yes ]; then
    echo "$1:$names are already saved; skipped. Delete them first to make the App again."
    return
  fi
  echo
  echo "$1: a page on this computer opens and sends GitHub the App manifest:"
  echo "       no webhook, permissions $5"
  echo "     On GitHub, click 'Create GitHub App for $org'."
  local code

  # A one-page server on 127.0.0.1: it posts the manifest to GitHub (a manifest has to be a form POST) and catches the
  # one-time code GitHub sends back. It opens the page, prints its address on stderr and the code on stdout, then exits.
  # shellcheck disable=SC2016 # the JavaScript below is not shell
  code=$(ORG="$org" NAME="$1" URL="$3" DESCRIPTION="$4" PERMISSIONS="$5" MORE="${6:-}" node --input-type=module -e '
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
    response.writeHead(200, { "content-type": "text/plain" }).end("The App is made. If no other page opens, go back to the terminal.");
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
    ...JSON.parse(process.env.MORE || "{}"),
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
setTimeout(() => { console.error("No answer from GitHub in an hour. Close its page: a press after this makes an App without keys."); process.exit(1); }, 3_600_000).unref();
')
  [ -n "$code" ] || { echo "GitHub sent no code."; exit 1; }

  # The code works once, so the answer is kept in a variable (never in a file or an argument) and read from it.
  local app value
  app=$(gh api -X POST "app-manifests/$code/conversions")
  for pair in $2; do
    value=$(field "${pair%%:*}") # on its own line, so that a missing value stops the script before anything is saved for it
    printf '%s' "$value" | gh secret set "${pair#*:}" --repo "$repo" --env rotation
  done
  app_page=$(field html_url)
  unset app value
  made=yes
  echo "$1: saved$names in the rotation environment of $repo."
}

# install_app <name>: for the two Apps that work in our own repositories.
install_app() {
  local install_url="$app_page/installations/new"
  echo "$1: install it. On the page that opens: choose $org, then 'All repositories', then Install."
  echo "     $install_url"
  open_page "$install_url"
  read -rp "Press Enter when it is installed: " _
}

if wanted gel; then
  make_app flisk-gel "id:GEL_APP_ID pem:GEL_APP_PRIVATE_KEY" https://github.com/flisk-sh/gel \
    "GEL: opens and merges fix pull requests in flisk-sh repositories. See flisk-sh/secrets ADR-0024." \
    '{"contents":"write","pull_requests":"write","workflows":"write","checks":"write","actions":"read","metadata":"read","administration":"write"}'
  if [ "$made" = yes ]; then install_app flisk-gel; started="$started gel-app"; fi
fi
if wanted rotator; then
  make_app flisk-rotator "id:ROTATOR_APP_ID pem:ROTATOR_APP_PRIVATE_KEY" https://github.com/flisk-sh/secrets \
    "Stores the deploy tokens and App keys of flisk-sh/secrets as Actions secrets. See ADR-0024." \
    '{"contents":"read","secrets":"write","environments":"write","metadata":"read"}'
  if [ "$made" = yes ]; then install_app flisk-rotator; started="$started rotator-app"; fi
fi
# These two are for people outside flisk-sh, so they are public, and each person installs them on repositories of their
# own. Their permissions are also in targets.json (workerApps): the rotate run refuses an App with other ones.
if wanted projects; then
  make_app "Flisk Chat Projects" "slug:PROJECTS_APP_SLUG client_id:PROJECTS_APP_CLIENT_ID client_secret:PROJECTS_APP_CLIENT_SECRET" https://flisk.si \
    "Lets Flisk Chat save changes to the repositories you choose, as pull requests, after your yes." \
    '{"contents":"write","pull_requests":"write","workflows":"write","issues":"read","checks":"read","actions":"read","metadata":"read"}' \
    '{"public":true,"callback_urls":["https://connectors.flisk.si/oauth/github/callback"],"request_oauth_on_install":false}'
  if [ "$made" = yes ]; then started="$started projects-app"; fi
fi
if wanted ship; then
  make_app "Flisk Ship Repositories" "slug:SHIP_APP_SLUG id:SHIP_APP_ID pem:SHIP_APP_PRIVATE_KEY" https://ship.flisk.si \
    "Lets Flisk Ship read the repositories you choose, to put your apps online. It cannot change them." \
    '{"contents":"read","metadata":"read"}' \
    '{"public":true,"setup_url":"https://ship.flisk.si/","setup_on_update":true,"request_oauth_on_install":false}'
  if [ "$made" = yes ]; then started="$started ship-app"; fi
fi

echo
[ -n "$started" ] || { echo "Nothing to do."; exit 0; }
# One run for everything: GitHub keeps only one waiting run of this workflow, so a second one could cancel the first.
if gh workflow run rotate.yml --repo "$repo" --ref main; then
  echo "Done. The rotate run checks$started and passes on what is needed: https://github.com/$repo/actions/workflows/rotate.yml"
else
  echo "Saved, but the rotate run did not start. It runs by itself within three hours."
fi
echo "To revoke an App: https://github.com/organizations/$org/settings/apps (delete it), or uninstall it at https://github.com/organizations/$org/settings/installations."
