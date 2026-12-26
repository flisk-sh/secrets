# 0042. Flisk's GitHub Apps belong to the organization

- Date: 2026-12-26

## Status

Accepted (2026-12-26, by the owner). Extends [0024](0024-github-app-for-gel-writes.md) and [0040](0040-apps-people-install.md).

## In short

- Nine Flisk apps on GitHub belonged to the owner's personal account, `odykyi`. Six belonged to `flisk-sh`.
- We transfer eight of them to `flisk-sh`, one at a time, and check each before the next. The shared sign-in goes last.
- The sign-in app Flisk Chat stays with `odykyi`, because a move would let it write to our public repositories.
- New apps are made in the organization only.

## Context

GitHub has two kinds of app. A **GitHub App** acts on repositories. An **OAuth App** lets people sign in with GitHub. Both have one owner: a person or an organization. This is what the settings pages showed on 2026-12-26:

| App | Kind | Used for | Owner now | Action |
| --- | --- | --- | --- | --- |
| Flisk Code | GitHub App | coding agent | `flisk-sh` | none |
| flisk-gel | GitHub App | GEL's writes | `flisk-sh` | none |
| flisk-rotator | GitHub App | this rotator | `flisk-sh` | none |
| Flisk Ship | GitHub App | private repositories in Ship | `flisk-sh` | none |
| Flisk Projects | GitHub App | nothing: a leftover without saved keys | `flisk-sh` | none here |
| Flisk Learn | OAuth App | sign-in | `flisk-sh` | none |
| flisk-chat | GitHub App | reviews on pull requests, installed on `flisk-sh` | `odykyi` | transfer |
| Flisk Grow | OAuth App | nothing in Grow's code; made for its old sign-in | `odykyi` | transfer |
| Flisk Pages | OAuth App | sign-in, publish.flisk.si | `odykyi` | transfer |
| Fleet | OAuth App | a higher limit when Fleet looks up accounts at GitHub | `odykyi` | transfer |
| Flisk Analytics | OAuth App | a higher limit when Analytics looks up accounts at GitHub | `odykyi` | transfer |
| Flisk Host | OAuth App | a higher limit when Host looks up accounts at GitHub | `odykyi` | transfer |
| Flisk Inference | OAuth App | nothing while Inference signs people in through login.flisk.si | `odykyi` | transfer |
| Flisk Chat | OAuth App | repository access in Chat, chat.flisk.si | `odykyi` | stays |
| Flisk Login | OAuth App | the shared sign-in, login.flisk.si | `odykyi` | transfer, last |

Most sites now sign people in through login.flisk.si, so several of these apps are no longer used for sign-in themselves.

With a personal owner, only that person can replace a leaked secret or fix an address, and losing that account loses the sign-in of our sites.

## Considered options

1. **Transfer the apps (chosen).** GitHub has a button for it. The app itself stays, so we expect its ID, its secrets and people's sign-ins to stay too. GitHub's pages on transferring [an OAuth App](https://docs.github.com/en/apps/oauth-apps/maintaining-oauth-apps/transferring-ownership-of-an-oauth-app) and [a GitHub App](https://docs.github.com/en/apps/maintaining-github-apps/transferring-ownership-of-a-github-app) do not promise this, so the first transfer is a test.
2. **Make new apps in the organization.** Every Worker would need a new ID and secret, and everybody would have to allow the app again.
3. **Leave them.** No work, but the risk above stays.

## Decision

1. Transfer in this order: Flisk Grow, Flisk Pages, Fleet, Flisk Analytics, Flisk Host, Flisk Inference, flisk-chat, Flisk Login.
2. For an OAuth App, the owner sends it to `flisk-sh`, and an owner of the organization then completes the transfer there.
3. After each one, check that the client ID and the secret listed on its page are the same, that GitHub still accepts the client ID, and that the feature that uses the app works. A site that signs in through login.flisk.si does not test its own app. For flisk-chat, check that it is still installed and that a delivery succeeds.
4. If a check fails, stop, and transfer that app back.
5. Secrets are not replaced as part of the move, so that a failure has one possible cause.
6. The OAuth App Flisk Chat stays with `odykyi` (the owner, 2026-12-26). `flisk-sh` limits what outside OAuth Apps may do with its data, and GitHub lifts that limit for an app it receives. Chat asks people for `public_repo`, so it could then write to our public repositories for members who can push there. The other seven are not used to ask for access to repositories.
7. New Flisk apps are made under `flisk-sh`, with `rotator/setup-app.sh` where it fits.

## Consequences

- Every owner of `flisk-sh`, and anybody given the role of app manager, can change these apps and make new secrets for them. Before, only one person could.
- The rotator does not check these apps. That would be a separate decision.
- The sign-in page on GitHub should show the organization as the app's owner instead of a person.
- Losing the owner's personal account would still stop Chat's access to repositories, but not the sign-in of our sites.

## Result

The eight apps were transferred on 2026-12-26. Every client ID stayed the same, and so did the client secrets of the OAuth Apps. Signing in through Flisk Pages and Flisk Login worked before and after. flisk-chat is still installed on `flisk-sh`, and GitHub's test delivery to it succeeded.
