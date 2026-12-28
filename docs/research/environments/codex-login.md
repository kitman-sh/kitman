# Can several Environments share one Codex login?

Not at once. Codex renews its login with a refresh token that works once, and nothing makes two Environments take turns.

| How the login is given                      | Do all keep working across a renewal?                                                        |
| ------------------------------------------- | -------------------------------------------------------------------------------------------- |
| One copy per Environment                    | **No.** The first to renew leaves every other copy with a used token                         |
| One shared file, writable, used at once     | **No.** Several can send the same token, and OpenAI says not to share the file this way      |
| One shared file, read-only                  | **No.** Codex renews before it writes, so the new login is lost                              |
| One shared file, writable, strictly in turn | **Yes, against a fake server only.** OpenAI's guide does not endorse it for several machines |

**No renewal against OpenAI's own server was seen.** The refresh token at hand had already been used, so every answer above
rests on a fake sign-in server, Codex's source and OpenAI's documentation.

Someone who took the file would hold more than Codex: see [What a stolen login could reach](#what-a-stolen-login-could-reach).

## What was run

On 2026-12-25 and 2026-12-26, on x64, in VMs of smolvm `1.45.0`:

- **By hand**: three VMs with Codex `0.177.3` against a fake sign-in and model server. That harness was not kept.
- **By hand, live**: one VM with temporary copies of a real login, used with the owner's consent. Only Codex's own
  endpoints were called.
- **In the suite**: two VMs with Codex `0.180.0`, the version Kitman pins, against a fake server.
  [The repeatable test](#the-repeatable-test) describes it.

Each VM had a Codex home of its own with a link to the login's file, except that the three read-only VMs shared a read-only
home. The fake server takes each refresh token once. It could also revoke the newest token when an old one is used again, as
[RFC 9700, section 4.14.2][rfc] describes ("strict" below). **Whether OpenAI's server does that is not known.**

## Each way, across a renewal

### One copy per Environment

The first VM renewed and worked. The other two still held the used token, and both failed to renew. On the strict server
their attempt also revoked the first VM's new token, so its next renewal failed too.

### One shared file that all may write

- **At once**: all three VMs sent the same refresh token. One got a new login and wrote it. In these runs the other two were
  refused, read the new login from the file, and finished their work. That depends on timing: they recover only if the new
  file is there when they look. In one trial of the suite's case, the second VM gave up with "already used".
- **The next renewal** failed for all on the strict server, and worked on one that only refuses the used token. Each was
  run once.
- **In turn**: all three VMs worked through two renewals, even on the strict server.

OpenAI's guide says to use one `auth.json` "per runner or per serialized workflow stream" and "Do not share the same file across
concurrent jobs or multiple machines" ([CI/CD guide][cicd]). Taking turns meets the first half. The guide does not say that
one file mounted into several VMs is fine, even in turn.

### One shared file, read-only

Codex sent the refresh token, the fake server replaced it, and Codex could not write the new one. The file kept the used token,
and the next attempt was refused. This happened with one VM and with three.

## Why

By the source of Codex `0.177.3`:

- **Codex asks first and writes afterwards** ([`manager.rs`][renew]). Its file lock covers the write, not the request to the
  server, and lies in each Codex home ([`storage.rs`][lock]). With a home per VM, no lock is shared.
- **Before it writes, it checks that the file still holds the login it renewed** ([`storage.rs`][compare]). That is a read and
  then a write, so with separate homes nothing shown makes it safe between VMs.
- **It writes a new file beside the old one and renames it** ([`storage_file.rs`][file]). So the directory must be writable, and
  mounted whole.

### When it renews

- When the access token ends within 5 minutes. The age in `last_refresh` counts, from 8 days, only if the access token has no
  readable end ([`manager.rs`][when]). OpenAI's guide names only the 8 days.
- When the server answers 401.

So an old `last_refresh` in a copy of a real login does not force a renewal. In a VM with the fake server it caused none.

## How a used or revoked login shows

`codex exec` ends with exit code 1 and one of these, each followed by "Please log out and sign in again.":

| The server's code           | Codex says: "Your access token could not be refreshed because your refresh token …" |
| --------------------------- | ----------------------------------------------------------------------------------- |
| `refresh_token_reused`      | "was already used."                                                                 |
| `refresh_token_invalidated` | "was revoked."                                                                      |
| `refresh_token_expired`     | "has expired."                                                                      |

The first was also seen from OpenAI's own server. The others were seen only from the fake one.

**A VM with the old login can go on working for a while.** With a refresh token that OpenAI refused as used, an unexpired access
token was still accepted by Codex's own endpoint. That token lasts 10 days. So the failure can come days after the mistake
that caused it.

## What a stolen login could reach

Nothing here was tried. OpenAI says to treat the file "like a password" ([authentication][auth]).

**In the file itself**, readable without any call: the owner's name, email, account and user ids, plan, organizations and groups.

**With the access token.** Codex's sign-in asks for the scopes `openid`, `profile`, `email`, `offline_access`,
`api.connectors.read` and `api.connectors.invoke` ([`server.rs`][scopes]), and the token held all six. By its source, Codex
itself uses the login for:

| Beside running models                                                               | Source                                                       |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| The account, profile, user settings, workspace messages and settings, transcription | [`client.rs`][client]                                        |
| Usage and its analytics, and spending credits that reset a rate limit               | [`rate_limit_resets.rs`][resets], [`analytics.rs`][analytics] |
| Uploading files for hosted apps                                                     | [`mcp_openai_file.rs`][files]                                |
| Listing, installing, removing and sharing plugins                                   | [`remote.rs`][plugins], [`share.rs`][sharing]                |
| Listing connectors, and calling tools of the hosted apps                            | [`connectors`][connectors], [`mcp/mod.rs`][apps]             |
| Codex cloud's saved environments, and its threads                                   | [`environments.rs`][environments], [`lib.rs`][threads]       |

**Connected services, such as Google Drive or Slack, are likely within reach.** That is concluded from the two connector scopes and
the hosted apps above. OpenAI's page says that an app can use what its settings and the connected account's permissions allow
([plugins and apps][plugin-docs]); it does not mention these scopes or this token.

**For how long**: with `offline_access`, a thief can keep renewing until the refresh token expires, is revoked or is used by
someone else. By the tests with copies above, a thief who renews would leave the owner with a used token. Codex's logout
asks the server to revoke the refresh token ([`revoke.rs`][revoke]). What else that ends, and whether an access token already
given then stops working, is not known.

**Not known**, as only trying would tell:

- The user-info address of OpenAI's sign-in server, which its [discovery document][discovery] lists.
- OpenAI's Platform API, which the token names as its audience.
- ChatGPT's conversations, memories and images, which Codex does not call.
- Local computer access with Work Cloud. The documentation rules it out for API keys and "Codex access tokens", which are another
  credential, made for automation. It says nothing of the token in this file.

## What this means for Kitman

- Do not mount one login into Environments that run at the same time, and do not give each a copy.
- Either let one place on the Runner renew the login, or give each Environment a credential of its own, such as an API key.
  Neither was built or tested here; running Codex on the owner's login is KIT-1411.
- Any Environment that can read the file can take it, with all the reach above.

## The repeatable test

`bun run test:environments` has three cases in [`environments-harnesses.test.ts`](../../../apps/cli/src/environments-harnesses.test.ts). In each, two
Environments of Kitman's image run Codex on one login, and its access token is refused so that Codex renews it:

- "renews one Codex login from two Environments that share its file and take turns, against a fake sign-in server": three
  renewals, each with the token from the one before, and all work.
- "loses a Codex login that two Environments renew at once from one shared file, against a fake sign-in server": the server holds
  both requests until both are there, so both carry the same token. At least one Environment finishes. After the next renewal
  neither works.
- "loses a Codex login that two Environments renew from a copy each, against a fake sign-in server": the second is refused, and
  the first fails at its next renewal.

The fake server is the strict one, so the last failure in the second and third case shows what follows if OpenAI revokes that
way, not that it does. The login is made up, and no case reads a person's. The VMs can connect only to the fake server.

The Engine's interface in Kitman mounts directories read-only, so these cases ask smolvm for the writable mount directly.

The cases need KVM and Docker, and are skipped without them, so Kitman's own checks may not run them: a person runs
`bun run test:environments` before a merge.

## Not tested

- A renewal against OpenAI's server: whether using an old token revokes the new one, and whether a read-only file loses a real
  login as it lost the fake one.
- Whether a file lock taken in one VM holds in another.
- Three VMs, a read-only file and the server that is not strict, with Codex `0.180.0`.
- Revoking a login at OpenAI, and anything a thief could do.
- A login kept in a keyring, and arm64.

## Sources

- OpenAI: [authentication][auth], [Codex in CI/CD][cicd], [plugins and apps][plugin-docs] and the
  [discovery document][discovery].
- [RFC 9700][rfc], section 4.14.2.
- Codex `0.177.3`, at commit `58a34cde`: the files linked above.

[auth]: https://learn.chatgpt.com/docs/auth
[cicd]: https://learn.chatgpt.com/docs/auth/ci-cd-auth
[plugin-docs]: https://learn.chatgpt.com/docs/enterprise/apps-and-connectors
[discovery]: https://auth.openai.com/.well-known/openid-configuration
[rfc]: https://www.rfc-editor.org/rfc/rfc9700.txt
[renew]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/login/src/auth/manager.rs#L3857-L3927
[when]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/login/src/auth/manager.rs#L3766-L3784
[lock]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/login/src/auth/storage.rs#L195-L213
[compare]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/login/src/auth/storage.rs#L222-L231
[file]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/login/src/auth/storage_file.rs#L10-L73
[scopes]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/login/src/server.rs#L608-L619
[revoke]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/login/src/auth/revoke.rs
[client]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/backend-client/src/client.rs
[resets]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/backend-client/src/client/rate_limit_resets.rs#L130-L155
[analytics]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/backend-client/src/client/analytics.rs#L35-L60
[files]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/core/src/mcp_openai_file.rs#L272-L286
[plugins]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/core-plugins/src/remote.rs
[sharing]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/core-plugins/src/remote/share.rs
[connectors]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/connectors/src/lib.rs#L274-L283
[apps]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/codex-mcp/src/mcp/mod.rs#L700-L719
[environments]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/cloud-client/src/environments.rs#L59
[threads]: https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/cloud-client/src/lib.rs#L307-L425
