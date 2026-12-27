# 0032. Discovery covers private repositories, and never names them

Status: accepted, 2026-12-27. The `flisk-rotator` App already has "Contents: read", and discovery has read private
repositories since 2026-12-21. The owner chose to keep that access.

## Context

Discovery ([ADR-0026](0026-discover-what-repositories-need.md)) reads public repositories only, and `targets.json` is a
public file, so a private repository had no way to get a deploy token ([ADR-0022](0022-how-other-repositories-get-a-token.md),
"private repositories cannot use it yet"). The owner decided that a repository can stay private and still get its token
from here, never one made by hand. This repository and its run logs are public, so the name of a private repository
must not appear in either.

## Decision

- Discovery lists every repository of the organization (`type=all`), not only public ones, and applies the same rules
  to a private one: not a fork, not archived, a workflow reads the secret, a Wrangler config, and everyone who can push
  to it can push to `flisk-sh/gel`.
- Before anything is logged, the run masks each private repository's full name and its name alone (which is also the
  id of its targets) with the `::add-mask::` workflow command. GitHub Actions then shows `***` for them in the rest of
  the job, in discovery's lines and in every rotation line after them. The summary counts private repositories; it
  does not list them.
- A private repository is never added to `targets.json`. Discovery is its only way in.
- A private repository also gets `CLOUDFLARE_ACCOUNT_ID`, next to its token: on the GitHub Free plan the organization
  secret does not reach it. A value that is already there is left alone.
- The `flisk-rotator` App reads files with "Contents: read": for a public repository it did not need it, for a
  private one it does. It stays read-only.

## Considered options

- **A token made by hand in each private repository.** Rejected by the owner: nobody makes or pastes tokens.
- **A private list of targets in another repository.** Not chosen: a second file and a second token to read it, where
  discovery already finds what a repository needs.
- **Make the repository public.** Not an option where the owner keeps it private.

## Consequences

Good: a private repository gets its token the same way a public one does, within three hours, with nothing to ask for.

Bad: the `flisk-rotator` App needs "Contents: read" on all repositories. Until the owner grants it, discovery reads
nothing from a private repository and adds nothing for it; nothing breaks. `targets.json` declares the new permission,
and the daily App check turns red until the App has it, so merge this only after granting it.

Bad: whoever gets the App's key can read every private repository, besides overwriting Actions secrets (ADR-0024).

Bad: masking works only inside GitHub Actions. A run elsewhere, such as `node rotator/rotate.mjs` on a laptop, prints
the names to that terminal.
