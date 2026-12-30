# 0040. GitHub Apps that people install are made with one press

- Date: 2026-12-26

## Status

Accepted (2026-12-26, by the owner). It puts the keys of two more Apps in this repository's `rotation` environment. Extends [0024](0024-github-app-for-gel-writes.md).

## In short

- Two new GitHub Apps are waiting: one lets Chat save code, one lets Ship read private repositories.
- The owner runs one command and presses "Create GitHub App" twice, once for each App. Nobody sees or copies a secret.
- The rotate run then checks both Apps and gives each Worker its own values.

## Context

- **Flisk Projects** saves a person's changes to the repositories they chose, as pull requests ([connectors ADR 0160](https://github.com/flisk-sh/connectors/blob/main/docs/adr/0160-github-for-chosen-repositories.md)). Its Worker needs the App's client secret.
- **Flisk Ship** reads the private repositories a person chose ([ship ADR 0045](https://github.com/flisk-sh/ship/blob/main/docs/adr/0045-apps-from-private-repositories.md)). Its Worker needs the App's private key.
- Until now their steps said: fill in GitHub's form, make a secret, copy it into Cloudflare. That is ten steps and a secret on the clipboard, or in the downloads folder.
- `rotator/setup-app.sh` already makes `flisk-gel` and `flisk-rotator` without copying. GitHub calls this the manifest flow: we send the settings, a person presses one button, and GitHub answers with a code that works once. The script exchanges it for the keys.

## Considered options

1. **The same script and the rotate run (chosen).** One command, two presses. It uses what is built and trusted already.
2. **A page on each Worker that receives the code from GitHub.** No command. But connectors and Ship would each need a public address that takes in keys and a place to store them, because a Worker cannot write its own secrets. That is new code for keys, in two repositories, used once.
3. **The script writes straight to Cloudflare.** The owner would also have to sign in to Cloudflare on that computer, and nothing would check the Apps later.
4. **Copy by hand.** The steps we had.

## Decision

1. `rotator/setup-app.sh projects ship` makes both Apps. It saves only what each Worker needs. The other secrets in GitHub's answer are dropped: Flisk Projects' private key and Flisk Ship's client secret are never stored.
2. A new list, `workerApps` in `targets.json`, says which Worker gets which value and exactly which permissions the App may have.
3. Each rotate run checks the values at GitHub and compares the permissions. One permission more, or one less, turns the run red, and nothing is copied. So Ship's promise that its key can only read is checked every three hours.
4. The values reach the Worker with a Cloudflare token that lives one hour at most, as for the other secrets. What proves the App comes last, so a Worker is never half set up.
5. The two Apps stay apart: Ship's key goes to `flisk-ship` only, and the client secret to `flisk-connectors` only.
6. Until an App is made, a run says so and stays green.

## Consequences

- **Private repositories in Ship open as soon as the owner presses the button for Flisk Ship**, because Ship turns the feature on when it has the three values. Saving code from Chat stays off until its own switch is on.
- The `rotation` environment now also holds a key that can read every private repository people give to Flisk Ship. The key does not expire. Only `main` of this repository can use the environment, so whoever can merge here can reach it. This is already true of `flisk-gel`, which can change every repository of ours.
- GitHub has no API that replaces these keys. What to do after a leak is in the [rotator's README](../../rotator/README.md).
- An owner of the organization has to run the script, on a computer with `gh` signed in.
- Not tried with the real GitHub yet: the tests use a stand-in. `flisk-gel` and `flisk-rotator` were made for the same flow. Two things to look at in the first real run: GitHub's answer to the check of the client secret, and that people's sign-ins expire. GitHub's documentation says new Apps have that on by default; the manifest cannot set it.

## Changed 2026-12-30

`Flisk Chat Projects` also has **Workflows: write**, by the owner's choice. Connectors uses it for one file with fixed words, GEL's workflow ([connectors ADR 0177](https://github.com/flisk-sh/connectors/blob/main/docs/adr/0177-one-press-pull-requests-from-platform.md)). An App that exists gets the right by hand, on its permissions page at GitHub, before the change to `targets.json` is merged.
