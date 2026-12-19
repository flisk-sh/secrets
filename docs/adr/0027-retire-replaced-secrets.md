# ADR-0027: Hand-made secrets retire themselves once their App works

Status: accepted (2026-12-19)

## Context

ADR-0024 moved GEL's writes and the rotator's own writes to GitHub Apps. The personal tokens they replaced
(`GEL_AUTOFIX_GITHUB_TOKEN` in flisk-sh/gel, `ROTATOR_GITHUB_TOKEN` in the `rotation` environment here) stayed as a
fallback. A fallback nobody removes keeps a long-lived personal token in two places, and removing it was a step left for
a person. The owner asked for this to happen by itself.

## Decision

`targets.json` has a `retire` list. After each rotate run that minted the flisk-rotator App token,
`rotator/retire.mjs` deletes a listed secret when:

1. the secret that replaces it (`replaced_by`, an App id written by `rotator/setup-app.sh`) was written at least `days`
   days ago, and
2. every completed rotate run in those days succeeded (cancelled or skipped runs do not count), and there was one.

Anything else keeps the secret and logs why. A secret already gone is skipped. The App token deletes, never the old
token itself. Deleting a GitHub secret does not revoke the token behind it; it expires on its own.

## Consequences

- With both Apps set up on 2026-12-18, the two tokens go on 2026-12-25 at the earliest.
- The workflows already fall back from the App to nothing, so a deleted fallback changes no behaviour while the Apps work.
- To keep a token longer, take its entry out of `retire`.
