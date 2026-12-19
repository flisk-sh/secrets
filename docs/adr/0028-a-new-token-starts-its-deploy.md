# ADR-0028: A new deploy token starts the deploy it is for

- Date: 2026-12-19

## Status

Accepted. Amends [ADR-0022](0022-how-other-repositories-get-a-token.md) and [ADR-0026](0026-discover-what-repositories-need.md): "run your deploy to prove the permissions" is now done by the rotator.

## Context

Only a green deploy proves that a token's permissions are enough. Until now a person had to start that deploy after every new or replaced token, or wait for the next push, which for a quiet repository can be weeks after a token with a missing permission was stored.

## Decision

- **After the rotator stores a new deploy token, it sends the repository a `repository_dispatch` event of type `deploy-token-rotated`**, with the target id and secret name in `client_payload`. A deploy workflow that lists the event deploys on it.
- **It sends it as the GEL App** ([ADR-0024](0024-github-app-for-gel-writes.md)), with a token narrowed to that one repository and to contents write, actions read and metadata read. GitHub asks for contents write to send the event. The flisk-rotator App has no such permission, and adding one needs a person to accept it, so no App changes.
- **The rotator waits for the runs the event started**, up to 20 minutes. A failed or unfinished run turns the rotation run red and names the run, and so does a green run whose deploy job was skipped (a job named like "deploy"; without one, any skipped job). A repository where no workflow starts within two minutes gets a warning: its next push is the only proof.
- Plans (`rotate.mjs plan`) and tokens that are not due start nothing. Without the GEL App secrets, the rotator logs that no deploy was started.

## Consequences

Good: a token with a missing permission turns red within minutes of being stored, in this repository, with the failing run named. Nobody starts a deploy by hand.

Every flisk-sh deploy workflow gets the event from GEL's daily Ensure deploy event job (flisk-sh/gel `scripts/deploy-event.mjs`), one self-merging PR per repo, so no repository is changed by hand.

Bad: each new token deploys its repository once more, which ships whatever is on its main branch at that moment. A rotation run takes up to 20 minutes longer per new token.
