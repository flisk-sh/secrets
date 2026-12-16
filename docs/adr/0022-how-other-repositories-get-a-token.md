# ADR-0022: Other repositories get a token through a pull request here

- Date: 2026-12-17

## Status

Proposed. Builds on [ADR-0021](0021-cloudflare-token-rotator.md).

## Context

The rotator works for the targets in `rotator/targets.json`. People and coding agents in other repositories need to know that it exists, how to ask for a token, and what they may rely on. Without that, they do what they did before: ask someone to paste a token.

Most of these readers are agents. They read `AGENTS.md`, follow exact steps, and copy examples as they are.

## Considered options

1. **A pull request that adds a target.** The request, its review and the resulting state are one file in git.
2. **A reusable workflow or action that other repositories call to get a token.** Less to review, but every caller would need access to the powerful parent token.
3. **An issue form.** Easy for people, but someone has to translate each issue into a target.

## Decision

Option 1.

- **`AGENTS.md` is the one page to read.** It has the steps, a target to copy, a deploy workflow to copy, and a table of errors and fixes. Other documents link to it instead of repeating it.
- **`rotator/targets.schema.json` describes every field**, for editors and agents. The tests compare it with the fields the code accepts.
- **Unknown fields are refused.** A misspelled `environment` would otherwise store the token as a repository secret, where every workflow in that repository can read it.
- **The secret is called `CLOUDFLARE_API_TOKEN` everywhere**, in a GitHub environment where the repository has one.
- **Each repository links here** with one line in its own `AGENTS.md`:

  ```markdown
  Cloudflare deploy tokens are made and replaced by flisk-sh/secrets. Never create or paste one: read https://github.com/flisk-sh/secrets/blob/main/AGENTS.md
  ```

## Consequences

Good:

- Who has which permission is visible, reviewed and in git history.
- An agent can prepare the whole request without seeing any credential.

Bad:

- A maintainer still has to add each new repository to the rotator's GitHub token by hand.
- The list is public, so private repositories cannot use it yet.
- A repository without the link will not find this page.
