# Launch Claude Code Steps without remote feature flags

- Status: Accepted
- Date: 2026-11-08
- Amends: [ADR-0091](0091-give-a-step-only-the-skills-its-agent-names-load-the-rest-by-name.md) (a Claude Code Step's tools are its allowlist, whatever Anthropic rolls out)

## Context

A Claude Code Step launches with `--tools` naming the tools its Agent allows, `--strict-mcp-config`, and Kitman's and its Kits' MCP servers. The 0.10.52 release probe found an implementer Step with one tool more than that: `EndConversation`.

Claude Code 2.1.319 turns `EndConversation` on in an interactive session (entrypoint `cli`) when its remote feature flag `tengu_umber_kestrel` is on for the account. The flag is a staged rollout that Claude Code caches in `~/.claude.json`, so one machine has the tool while another with the same flags does not. With a Step's exact flags and the flag on, interactive sessions still listed `EndConversation` with `--disallowedTools EndConversation`, and with a `permissions.deny` rule for it in `--settings`. `CLAUDE_CODE_DISABLE_FEATURE_FLAGS=1` removed it: the session listed exactly the 8 allowed tools and ran normally on Opus 5.5. Setting `CLAUDE_CODE_ENTRYPOINT` to a value other than `cli` would also withhold it, but that tells Claude Code it is running on a surface it is not, and Claude Code uses that value for analytics and for login checks against an organization's managed settings.

## Decision

- **Every Claude Code Step launches with `CLAUDE_CODE_DISABLE_FEATURE_FLAGS=1`.** It goes in the `claude` adapter's `env`, which every launch sets: a resumed one, a toolless Judgement and a sandboxed one too.
- **A Claude Code Step's tools are its `--tools` allowlist plus the MCP tools of Kitman's and its Kits' servers.** A remote rollout does not add tools to a Step between Kitman releases. A Claude Code feature that ships on by default reaches Steps with the Claude Code version the Runner has. A feature that is only on by flag stays off.
- **Claude Code's entrypoint is left alone.** Kitman does not set `CLAUDE_CODE_ENTRYPOINT`.

## Consequences

- Claude Code Steps no longer get features still in staged rollout, including model or tool behaviour Anthropic is trying out on the account. When Kitman wants one of those, it turns it on by name.
- A human's own Claude Code sessions, and `kitman sync`, are unchanged.
- If a later Claude Code release lets `--tools` or `--disallowedTools` withhold `EndConversation`, the variable can go. Until then the release probe is how Kitman finds a tool that slips past the allowlist.
