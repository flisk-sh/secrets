# 0043. A job makes the GitHub Apps, and the owner presses on any device

- Date: 2026-12-27

## Status

Proposed (2026-12-27). It touches secrets, so the owner decides. Changes how [0040](0040-apps-people-install.md) is started. What it saves, and where, stays the same. The page is in [connectors ADR 0167](https://github.com/flisk-sh/connectors/blob/main/docs/adr/0167-make-a-github-app-from-a-phone.md).

## In short

- Making a GitHub App needs a press by the owner. Until now it also needs their computer, with a script running on it.
- Now a job here waits for the press. The owner opens one page on a phone and presses a button for each App.
- The keys go from GitHub straight to this job, which saves them in the `rotation` environment. No page, chat, log or person sees them.

## Context

- `rotator/setup-app.sh` catches GitHub's answer on the owner's computer. On 2026-12-26 it failed after the press, twice. Both Apps exist, and their keys are lost: GitHub sends them once.
- GitHub has no API that makes an App without a press, or a new key for an App that exists.
- GitHub may send its answer to a public address. The answer is a code that works once and for one hour. Whoever uses it first gets the key.
- 0040 refused a page on our Workers, for two reasons: a Worker cannot write its own secrets, and it would be new code that takes in keys.

## Considered options

1. **A job that waits here, and a page that only passes on an encrypted code (chosen).** The Worker takes in no key and stores nothing it can read, so both reasons of 0040 are answered.
2. **The Worker exchanges the code.** Then it holds the key, and needs a right to write secrets here.
3. **The page starts a job with the code as its input.** Inputs of a job in a public repository can be read by everyone.
4. **Keep the script only.** It needs a computer that is on, and a person at it.

## Decision

1. The workflow `setup-app.yml` runs `rotator/setup-app.mjs`. It is started by hand, on `main`, in the environment `rotation`. Its input is a name from a fixed list.
2. **It saves a test secret first and deletes it.** Only when that works does the page get buttons.
3. It makes a key pair in memory and sends the public half to `connectors.flisk.si/setup/app`. GitHub signs a short token for this job, and connectors accepts no other job. No secret is shared between them.
4. The owner presses. connectors encrypts GitHub's code with the public key at once. This job asks for it every ten seconds.
5. The job exchanges the code and checks the App before it saves anything: it belongs to `flisk-sh`, and it has exactly the permissions in `targets.json`.
6. It saves the values that 0040 lists, with the `flisk-rotator` App, and starts `rotate.yml`, which gives them to one Worker. The rest of GitHub's answer is dropped.
7. The buttons are there for five hours, and only while the job runs. So a press can hardly make an App whose key nobody takes.
8. The new Apps are called **Flisk Chat Projects** and **Flisk Ship Repositories**, because the two lost Apps still have the old names. The owner can delete those later.
9. `setup-app.sh` stays for the day connectors is down.

## Consequences

- An owner needs a browser, and nothing else. An agent still cannot make an App: the page lets in the owner's GitHub account only.
- **For a moment the code passes through connectors as plain text.** Somebody who controls that Worker during those hours could use the code first. Our exchange would then fail and the run turns red, or they would hide the code and the page would still say that the App is not made. In both cases the owner deletes the App, which nobody has installed yet.
- A run that waits uses a runner for up to five hours. Public repositories do not pay for that.
- The job can read `ROTATOR_APP_PRIVATE_KEY`, as `rotate.yml` can. It uses it for tokens that reach this repository alone.
- **As soon as the key of Flisk Ship Repositories is saved, private repositories in Ship open**, as 0040 says. Chat stays off until its own switch is on.
- Not tried with the real GitHub yet: GitHub's page in a phone's browser, saving into this repository's own environment with the `flisk-rotator` App, and whether a job can ask for its signed token for five hours. If one of the last two fails, the buttons do not appear or go away. No key is lost.
