# Pass a Claude subscription login unchanged to Claude Code alone

- Status: Accepted
- Date: 2026-12-23
- Amends: [ADR-0090](0090-give-a-step-secret-references-and-swap-the-values-outside-its-sandbox.md) (a Claude subscription login is the exception to "an agent never holds a value", and its Steps' TLS to Anthropic is not opened)

## Context

Anthropic's [terms for Claude Code](https://code.claude.com/docs/en/legal-and-compliance), read on 2026-12-23, say developers "may not collect, store, or intermediate Claude.ai credentials or session tokens". ADR-0090 did: the Runner copied `~/.claude/.credentials.json` into each Step, swapped its access token in the srt proxy and renewed it every minute. Pi and OpenCode Steps got a Claude subscription the same way. API keys are not affected by those terms.

`claude setup-token` makes a long-lived token that Anthropic documents for scripts, which Claude Code reads from `CLAUDE_CODE_OAUTH_TOKEN`.

## Decision

- **The owner's token goes to Claude Code as it is.** A Claude Code Step in srt or on `host` gets `CLAUDE_CODE_OAUTH_TOKEN` from the Runner's environment under the same name and unchanged. No reference, registry entry or file is made for it. Checks, Commands, Loop programs and other Harnesses never get it.
- **Its traffic is not opened.** In srt such a Step still runs under `kitman srt-step`, but connections to `anthropic.com`, `claude.ai`, `claude.com` and their subdomains pass without TLS termination. The Step's host allowlist still applies to them.
- **An API key goes first.** With `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` set, on the Runner or as a Step's Secret, the Step does not get the subscription token, and in srt it holds only the key's reference, which the proxy swaps as ADR-0090 says.
- **Nothing is copied or renewed.** The Runner no longer reads `~/.claude/.credentials.json` for a Step, and srt denies it. On Linux, a Runner whose agents run in srt and that has only that file reports Claude Code as having no login it can use, and says to run `claude setup-token`. On `host`, and on macOS with the Keychain, Claude Code uses its owner's own login in place.
- **Pi and OpenCode never get a Claude subscription.** The `anthropic` entry of their copied login is left out when it is an OAuth login, and the Runner does not renew it. An Anthropic API key there stays. A Step that needs the missing login goes on to its Agent's next choice. An OpenCode Step on `host` is the exception: Kitman gives it no copy, so OpenCode reads its owner's own login in place, with any Claude subscription in it.
- **It is not a Secret.** A check or Command whose Secrets include `CLAUDE_CODE_OAUTH_TOKEN` fails before it runs, in every sandbox. So does an agent Step outside docker, with `secret_name_reserved`.

## Consequences

- An agent on a subscription can read its token, and so can whatever it runs. Someone who steals it can spend the subscription's usage as its owner until the token expires, a year after it was made, or is revoked. srt's allowlist limits where an agent can send it but does not rule a leak out: it could go into a file, an Output or a request to an allowed host. The Runner's owner accepted this on 2026-12-23. An API key avoids it.
- srt's `refuseOpaqueTunnels` also refuses the tunnels these Steps need, and cannot be set per host, so it is off in them. A tunnel the filter cannot see into then reaches allowed hosts. It can carry a reference, but never the value, since only the filter swaps one.
- In these Steps a reference sent to Anthropic's hosts is not swapped. A Console API key stored in `~/.claude.json` is therefore left out of the Step's copy.
- The Runner no longer keeps a Claude login fresh. A Step whose token is refused starts again with the same token up to 3 times before it goes on to its Agent's next choice. When the token expires, its owner makes another and restarts the Runner.

## Not doing

- docker, where a Step still signs in with its own Secrets.
- Other makers' logins in Pi, OpenCode and Codex, which the Runner carries as before.
