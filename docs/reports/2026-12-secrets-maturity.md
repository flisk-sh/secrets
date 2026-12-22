# Where we are with secrets (December 2026)

A short report: what changed, why, how others do it, and what it means for people. The next steps are in [ROADMAP.md](../../ROADMAP.md).

## In short

- Between our own services we are ahead of most small companies. Google did this inside its own network years ago.
- **People see no difference.** The work limits the damage when something leaks. It does not make Flisk easier to use.
- For the keys people bring themselves we are average: they still paste them.
- The vault for people has 20 design ADRs and no code. [ADR-0034](../adr/0034-fewer-keys-before-a-vault.md) proposes to wait with it.

![Five levels, from loose secrets to no stored key, with Flisk and others placed on them](2026-12-radar.svg)

## What we changed, and why

![Before: services send fleet a shared secret that never expires and works for any person](2026-12-before.svg)

![After: each service signs a token for one person, one action and 60 seconds, and the rotator replaces the keys](2026-12-after.svg)

| What | Before | Now | Why | Who notices |
|---|---|---|---|---|
| Calls between services | A shared secret, valid until somebody removes it | A signed JWT, valid for 60 seconds | One leaked secret could act as any person | Nobody, if it works |
| What a caller may do | Everything in fleet | Only the actions on its list | bot does not need what ship needs | Nobody |
| Making the keys | By hand | The rotator, every 60 days | Nobody replaced them | We do: less work |
| Deploy tokens (Cloudflare) | By hand, per repository | The rotator, every 60 days, for 34 targets | Too many repositories to do by hand | We do: new repositories get one by themselves |
| Token format | Our own, `fs1` | Standard JWT, with the `jose` library | Only we would have found the bugs in our own format | Any developer can read it |
| Keys people paste into fleet | Encrypted, no expiry | **The same** | Not part of this work | Nobody |

**Was it about scale?** Partly. Scale is why the rotator exists: 34 deploy targets are too many for a person. The signed calls are about damage: a service account should not be able to act as everybody. It was service accounts, not people's accounts.

**What it does not stop.** Whoever takes over one of our services can still act as that service. Whoever holds a Cloudflare token that may write Workers can change a service or its keys. There is still a private key in each service, so we are on level 4, not 5.

## How others do it

The levels are our judgement. The facts have a source. "Not found" means a short search found nothing public.

| Who | Around 2020 | 2026 | Where they are going |
|---|---|---|---|
| **Google**, inside | Level 5. Each workload has its own certificate, replaced within days ([ALTS paper, 2017][alts]) | The same | - |
| **Google Cloud**, for customers | Long-lived service account keys were the usual way in from outside | Login without keys [since 2021][wif]; new organizations cannot create such keys [by default since 2024][gdef] | Fewer keys by default |
| **Vercel** | Environment variables | OIDC instead of stored keys [since 2024][voidc]. In April 2026 an attacker read customers' variables that were [not marked sensitive][vinc] | ["Death to long-lived static credentials"][vdeath] (October 2026), also for Marketplace partners |
| **Cloudflare** | A secret per Worker | An account-wide store, still [in beta][cfstore]. In 2023 attackers came in with [four credentials it forgot to replace][cf23], out of thousands | Not found |
| **Shopify** (shops) | App tokens did not expire | New public apps must use [expiring tokens since April 2026][shop1] | [All public apps by January 2027][shop2] |
| **Wikipedia** | Passwords in a private settings file | A [private Puppet repository][wm] next to the public one (seen in 2024 tickets) | Not found |
| **PHP** | Its own git server; [malicious commits in 2021][php] | Code on GitHub. Packages: two-factor sign-in is [asked for, not required][pack] | [Two-factor for everybody, publishing without stored tokens][pack] |
| **Flisk** | Did not exist | Level 4 between services, 3 for deploys, 2 for keys people paste | [ROADMAP.md](../../ROADMAP.md) |

## Everybody else

| Group | State |
|---|---|
| Developers on public GitHub | [About 2 million leaked secrets in 2020][gg21], [28.65 million in 2025][gg26]. Of those that worked in 2022, more than 64% still work |
| Laravel (PHP) apps | [More than 260,000 app keys][laravel] taken from GitHub between 2018 and 2025; 63% came from `.env` files |
| Regular people | In one US survey [83% do not use a different password everywhere, and 23% use a password manager][pw] |
| Passkeys | [36% of successful sign-ins][fido] at the companies FIDO measured, 26% a year before |

These numbers come from companies and groups that sell or promote a solution. The direction is clear; the exact numbers are not. The password and passkey pages could not be opened for this report, so those two rows come from search excerpts.

## Are we too opinionated?

For our own services, no. It is now the common standard, and nobody has to learn it.

For people, yes. We designed a whole vault before asking who needs it. What a person feels is simpler:

| Today | What would help |
|---|---|
| Copy a key from a provider and paste it into fleet | Press "Connect" and sign in there |
| Paste a key into an agent | The agent signs in, and the person ticks what it may use |
| Not know who has access | One page with everything connected, and a Disconnect button |

The best secret for a person is one they never see.

[alts]: https://docs.cloud.google.com/security/encryption-in-transit/application-layer-transport-security
[wif]: https://cloud.google.com/blog/products/identity-security/enable-keyless-access-to-gcp-with-workload-identity-federation/
[gdef]: https://cloud.google.com/blog/products/identity-security/introducing-stronger-default-org-policies-for-our-customers
[voidc]: https://vercel.com/changelog/openid-connect-federation-now-generally-available
[vinc]: https://vercel.com/kb/bulletin/vercel-april-2026-security-incident
[vdeath]: https://vercel.com/blog/death-to-long-lived-static-credentials
[cfstore]: https://developers.cloudflare.com/secrets-store/
[cf23]: https://blog.cloudflare.com/thanksgiving-2023-security-incident
[shop1]: https://shopify.dev/changelog/posts/expiring-offline-access-tokens-required-for-public-apps-april-1-2026
[shop2]: https://shopify.dev/changelog/posts/expiring-offline-access-tokens-required-for-all-public-apps-as-of-january-1-2027
[wm]: https://phabricator.wikimedia.org/T361342
[php]: https://php.watch/articles/git-php-net-hack
[pack]: https://blog.packagist.com/an-update-on-composer-packagist-supply-chain-security
[gg21]: https://blog.gitguardian.com/state-of-secrets-sprawl-2021/
[gg26]: https://blog.gitguardian.com/the-state-of-secrets-sprawl-2026/
[laravel]: https://thehackernews.com/2025/07/over-600-laravel-apps-exposed-to-remote.html
[pw]: https://www.passwordmanager.com/2-in-3-americans-are-still-making-these-obvious-and-dangerous-password-mistakes-in-2026/
[fido]: https://fidoalliance.org/passkey-index-2026/
