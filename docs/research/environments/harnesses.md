# Do Codex, Pi and OpenCode work in an Environment with an API key?

With a real provider key: not tested, for want of a key. Against a fake model server, which does not check
the key: yes, all three. Each ran from its maker's release, sent the key from its environment, fixed a failing test with its
shell, called a local MCP server, and resumed its session in a second VM.

| Harness  | Version   | With a real provider key | With a fake model | Helper agent             | Session resumes in a second VM |
| -------- | --------- | ------------------------ | ----------------- | ------------------------ | ------------------------------ |
| Codex    | `0.180.0` | not tested: no key       | yes               | yes, with `--subagents`  | yes                            |
| Pi       | `1.11.0`  | not tested: no key       | yes               | it has none              | yes                            |
| OpenCode | `2.6.7`   | not tested: no key       | yes               | yes, its `subagent` tool | yes                            |

The fake model answers with commands written beforehand. So these results show that the Harness works in an Environment,
not that a model can fix the test, nor that a provider accepts the key.

## What was run

Tested on 2026-12-25 and 2026-12-26, on x64, in VMs of smolvm `1.45.0` whose connections a decider allows or denies one
by one. The VMs ran Kitman's own Environment image, [`docker/environment`](../../../docker/environment/Dockerfile), as its
user `kitman`. The fake model server ran on the machine.

These variables were unset on the machine: `OPENAI_API_KEY`, `CODEX_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`,
`GOOGLE_API_KEY`, `OPENROUTER_API_KEY`, `XAI_API_KEY`, `GROQ_API_KEY`, `MISTRAL_API_KEY`, `DEEPSEEK_API_KEY`, `PI_API_KEY`
and `OPENCODE_API_KEY`.

The suite repeats the start, the key and the fix. The helper agents, the MCP server, the hosts, the session files and
resuming were measured by hand, and have no case.

## Installing

Each maker publishes a Linux program that runs in the image as it is, without Node.js or Bun. The sha256 is that of the
release archive for x64.

| Harness  | Archive                                    | sha256                                                             |
| -------- | ------------------------------------------ | ------------------------------------------------------------------ |
| Codex    | [`codex-x86_64-unknown-linux-musl`][codex] | `5e71d014a798f154f0bf569f7b3b580b6506ddc3981fadbe8c7947c9bb8ea008` |
| Pi       | [`pi-linux-x64`][pi]                       | `347e2f9f2a33eca08b60587e227ea9262772bf1f344708a9b7fc31f7d2bcb6ba` |
| OpenCode | [`opencode-linux-x64`][opencode]           | `528ca8f31e1260ac12e3a1898227637fec5254fd0286f0b56dbe740b8ba87217` |

- Codex is one static program. Pi needs the files beside it in its archive, and glibc. OpenCode's program needs glibc;
  there is a musl build too, which was not run.
- Pi publishes a `SHA256SUMS` file, which has the same hash.

## Hosts

Every host was reached for on port 443. "Seen" means that the decider was asked for it. Denied connections did not stop a
run, apart from OpenCode's catalog.

| Harness  | Seen with the built-in OpenAI provider                                            | Seen with the fake model, beside its server                     |
| -------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Codex    | `api.openai.com`, `chatgpt.com`, `ab.chatgpt.com`, `github.com`, `api.github.com` | `chatgpt.com`, `ab.chatgpt.com`, `github.com`, `api.github.com` |
| Pi       | `api.openai.com`                                                                  | none, with `--offline`                                          |
| OpenCode | `models.opencode.ai`, where the run ended                                         | `models.opencode.ai`                                            |

- Codex tried `api.openai.com` over a WebSocket first. Kitman's proxy [does not carry one](proxy.md); whether Codex then
  falls back to plain HTTPS was not tested. It tried the GitHub hosts even with `check_for_update_on_startup = false`.
- **OpenCode needs `models.opencode.ai` for a built-in model.** With that host denied, `openai/gpt-4o-mini` failed with
  `provider.no-route`, even with another `baseURL` set. A provider of one's own with its models listed in the settings
  works without the host. By its documentation it then calls `api.openai.com` for OpenAI; that was not seen.

The hosts to install from were read in the installers and release pages, not recorded in a VM:

- All three: `github.com`, `objects.githubusercontent.com` and `release-assets.githubusercontent.com`, and
  `registry.npmjs.org` when installed with npm.
- Pi: `pi.dev` for its installer, and `nodejs.org` with npm.
- OpenCode: `opencode.ai` for its installer.

## Signing in with a key

- **Codex**: its own `openai` provider does not take `OPENAI_API_KEY`. It takes `CODEX_API_KEY`, or a key saved by
  `codex login --with-api-key` in `~/.codex/auth.json`. A provider under `[model_providers.<id>]` with
  `env_key = "OPENAI_API_KEY"` and `wire_api = "responses"` does take it.
- **Pi**: its `openai` provider reads `OPENAI_API_KEY`. A provider in `~/.pi/agent/models.json` needs
  `"apiKey": "$OPENAI_API_KEY"`, as a name without the `$` is sent as the key itself, and `"authHeader": true`.
- **OpenCode**: a provider in `~/.config/opencode/opencode.json` names the variable in `env` and uses the package
  `@opencode/ai/providers/openai-compatible`.

## Shell, MCP and helper agents

- **Codex**: `codex exec` with `--dangerously-bypass-approvals-and-sandbox` ran commands with `exec_command`. It called a
  stdio server under `[mcp_servers.<name>]` in `~/.codex/config.toml`, run with `--trust`. With `--subagents` a helper's
  report came back to its parent. It waits for input until its stdin is closed.
- **Pi**: `pi -p` ran commands with `bash`. It called a stdio server in `~/.pi/agent/mcp.json`. By default Pi puts MCP
  tools behind its code mode; `"exposure": "direct"` offers them by name. A helper agent needs an extension from someone
  else, so none was tried.
- **OpenCode**: `opencode run --standalone --auto` ran commands with `shell`. It called a server under `mcp.servers` with
  `"type": "local"` and `"codemode": false`. Its `explore` agent's report came back to its parent.

## Sessions

In each case the model was sent the whole earlier conversation from the second VM: the test's output, the MCP server's answer
and, for Codex and OpenCode, the helper's report.

| Harness  | The session                                                               | Copied to the second VM, and how it was resumed                                                                   |
| -------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Codex    | `~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl`           | that file alone, with `codex exec resume <thread id>`; or all of `~/.codex`, with `codex exec resume --last`      |
| Pi       | `~/.pi/agent/sessions/--<directory>--/<time>_<session id>.jsonl`          | that file alone, with `pi -p --offline --session <file>`                                                          |
| OpenCode | `~/.local/share/opencode/opencode.db`, an SQLite database of all sessions | that file; or one session, with `opencode session export --standalone` and `opencode session import --standalone` |

- Codex also keeps SQLite files in `~/.codex`: `state_5`, `thread_history_1`, `turn_metadata_1`, `memories_1`, `queue_1`,
  `goals_1` and `logs_2`. Resuming did not need them.
- Pi keeps its settings and state beside its sessions: `models.json`, `mcp.json`, `models-store.json` and `auth.json`.
- OpenCode also writes `~/.local/share/opencode/log/opencode.log`, `~/.local/share/opencode/repos/` and
  `~/.cache/opencode/bin/`.
- A saved login lies near these files, in `~/.codex/auth.json` or `~/.pi/agent/auth.json`. Copying the whole directory
  copies it too.

## The repeatable test

`bun run test:environments` has one case for each Harness, "has … fix a failing test in an Environment with an API key and
a fake model", in [`environments.test.ts`](../../../apps/cli/src/environments.test.ts). The key is made up.

Each case unpacks the pinned release in a VM of Kitman's image whose decider allows only the fake model server. The model
has the Harness run the failing test, then fix it and run it again. The case checks that both outputs came back to the
model, that each request carried the key, and that the test then passes in the VM.

The machine downloads the release and checks its sha256, and the VM fetches it from there. So the case does not cover
installing from the maker's hosts. smolvm's resolver is closed in that VM, so the case does not record the hosts above
either.

The cases need KVM and Docker, and are skipped without them, so Kitman's own checks may not run them: a person runs
`bun run test:environments` before a merge.

## Not tested

- Any real provider: whether it accepts the key, its limits and retries, and hosts seen only after a real sign-in.
- The Harnesses behind Kitman's own proxy, with a Secret reference in place of the key.
- Providers other than an OpenAI-compatible one.
- arm64. The suite pins those archives too, but none was run.
- Resuming in another version of a Harness.

Still to decide, in KIT-1369 or later: whether an Environment may reach `models.opencode.ai`, or Kitman lists OpenCode's
models in its settings.

## Sources

- Codex 0.180.0: [configuration](https://github.com/openai/codex/blob/rust-v0.180.0/docs/config.md) and
  [its tools' protocol](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/protocol/src/models.rs).
- Pi: [models](https://github.com/earendil-works/pi/blob/v1.11.0/packages/coding-agent/docs/models-configuration.md),
  [MCP](https://github.com/earendil-works/pi/blob/v1.11.0/packages/coding-agent/docs/mcp.md),
  [sessions](https://github.com/earendil-works/pi/blob/v1.11.0/packages/coding-agent/docs/sessions.md) and
  [the installer](https://pi.dev/install.sh).
- OpenCode: [providers](https://opencode.ai/docs/providers.md), [the settings' schema](https://opencode.ai/config.json) and
  [the installer](https://opencode.ai/v2/install).
- smolvm 1.45.0:
  [the decider's protocol](https://github.com/smol-machines/smolvm/blob/v1.45.0/crates/smolvm-protocol/src/mediated_egress.rs).

[codex]: https://github.com/openai/codex/releases/download/rust-v0.180.0/codex-x86_64-unknown-linux-musl.tar.gz
[pi]: https://github.com/earendil-works/pi/releases/download/v1.11.0/pi-linux-x64.tar.gz
[opencode]: https://github.com/anomalyco/opencode/releases/download/v2.6.7/opencode-linux-x64.tar.gz
