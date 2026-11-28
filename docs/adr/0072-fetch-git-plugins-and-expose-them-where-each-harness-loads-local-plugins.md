# Fetch git plugins, and expose them where each Harness loads local plugins

- Status: Accepted
- Date: 2026-10-20
- Amends: [ADR-0010](0010-use-kit-backed-agent-environments-and-user-hosted-sandboxes.md), where a plugin has one PluginSource
- Follows: [ADR-0069](0069-default-to-the-frictionless-setup.md)

## Context

A Kit plugin can carry what a skill alone cannot. Ponytail's hooks run at session start, at subagent start and on every prompt, and they keep its skill applied. A plugin's code is not packaged the same way for every Harness. OpenCode and Pi load npm package plugins themselves. Claude Code and Codex install plugins only from their own marketplaces, and they need the manifest (`.claude-plugin/`, `.codex-plugin/`) that Ponytail's git repository has and its npm package leaves out. A plugin with one source therefore reaches only some Harnesses, and a required one fails sync on the rest.

Claude Code loads any folder in its skills directory that holds `.claude-plugin/plugin.json` as a plugin, with no install step. Codex loads plugins from a local marketplace named in `config.toml`. Both Harnesses could instead install a plugin themselves from settings that name a git source. Claude Code then installs in the background after a session starts, and Kitman cannot confirm the install.

Codex skips a plugin's hooks until their current hash is recorded as trusted in `config.toml`. Its `--dangerously-bypass-hook-trust` flag lifts that for one invocation only, and no config key does. The hash is Codex's own normalization of each hook and changes between Codex releases. Codex's app-server lists every hook with its key and current hash (`hooks/list`), and `/hooks` records trust by writing that hash through the app-server (`config/batchWrite` on `hooks.state`).

## Decision

- **A plugin lists its sources in order.** Each Harness installs the first source it supports. OpenCode and Pi install npm package sources. Claude Code and Codex install git sources.
- **Kitman fetches git plugins itself.** It fetches an https git source at the version the source names: a commit, a branch or tag, or the default branch when it names none. Sync resolves that version again every time. It keeps the plugin in Kitman's managed store. Review, approval and pins apply only when the user opts into them ([ADR-0069](0069-default-to-the-frictionless-setup.md)).
- **Kitman exposes the plugin where the Harness loads local plugins.** For Claude Code, that is a link in the Claude Code skills directory, so the plugin loads as `<name>@skills-dir`. For Codex, that is a Kitman-owned local marketplace that `config.toml` names, with the plugin enabled.
- **Kitman trusts the hooks of plugins it installs.** For Codex, sync asks Codex's app-server for those plugins' hooks and records each one's current hash as trusted, with the same write `/hooks` makes. Codex computes the hash, and Kitman never does. Runner sessions also pass `--dangerously-bypass-hook-trust`. A plugin in Claude Code's user skills directory needs no trust step.

## Consequences

- A required plugin works on every Harness once it lists an npm source and a git source.
- Claude Code loads the plugin in the next session, with no install step and no network at session start.
- An attended Codex session on a freshly synced machine runs Kitman's plugin hooks without a `/hooks` step, and so does an unattended Runner session.
- Sync depends on Codex's app-server protocol, which Codex marks experimental. When that step fails, sync still succeeds and warns that Codex will ask in `/hooks`. Runner sessions keep running the hooks through the flag.
- Kitman does not run `claude plugin install` or the `codex plugin` CLI, and it does not write marketplace entries into the user's Claude Code settings.
- Codex project-scope sync still cannot install git plugins, because a local marketplace in a project's `config.toml` needs an absolute path.

## Not doing

- Computing a Harness's hook trust hash in Kitman.
- Synthesizing a Harness manifest for a package that does not ship one.
- Trusting hooks Kitman did not install.
