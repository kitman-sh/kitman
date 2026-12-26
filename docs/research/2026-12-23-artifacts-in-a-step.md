# Artifacts in a Claude Code Step

- Date: 2026-12-23
- Task: KIT-1273
- Question: can a Step publish a private claude.ai artifact and read its comments, and with which setting?

A Step can publish one today, with the settings Kitman already ships, on a Runner whose sandbox is `host` and whose Steps run on a claude.ai `/login` or a `claude setup-token` token (see [Which login](#which-login)). The earlier test found no tool because it was headless: Claude Code leaves `Artifact` out of `claude -p`.

## Versions and method

| What                            | Value                                                                                                                                         |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code                     | 2.1.355, the version the Runner launches Steps with                                                                                           |
| Kitman                          | `1661e8907`                                                                                                                                   |
| `@anthropic-ai/sandbox-runtime` | 0.0.81                                                                                                                                        |
| Machine                         | Linux, a personal Runner with its sandbox set to `host`                                                                                       |
| Login                           | claude.ai `/login`, a Max plan, with no `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` in the sessions' environment |

Each session's arguments and variables came from `resolveHarnessLaunch` for the `claude` adapter with `tools: ['artifacts']`, and it ran as an interactive session in a herdr-core terminal, as a Step does. Four things differed from a Step. The Runner sets `CLAUDE_CODE_OAUTH_TOKEN` for its Claude Code Steps, and the test sessions did not have it. There was no Run, so a stub MCP server named `kitman` with only `submit_output` stood in for Kitman's. The Agent listed no skills, so `Skill` is absent. The Runner's process containment and Step credentials were left out.

Each session reported its own tools: `tools.list()` under Code Mode, and its direct tools without it. The `-p` rows are from the tool list Claude Code prints when it starts.

## Cases

Every row is Claude Code 2.1.355. "Base tools" are `Bash`, `Read`, `Edit`, `Write`, `Grep`, `Glob`, `Monitor`, `TaskStop` and the stub's `submit_output`; under Code Mode the session calls them through `REPL`.

| Case                               | Sandbox | Settings                                                | Tools listed                                                                                                               |
| ---------------------------------- | ------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 1. As shipped                      | `host`  | The adapter's `env`, unchanged                          | Base tools, `REPL`, **`Artifact`**                                                                                         |
| 2. Feature flags on                | `host`  | Without `CLAUDE_CODE_DISABLE_FEATURE_FLAGS`             | Base tools, `REPL`, `EndConversation`, `mcp__easel__chart`, and 40 `mcp__claude-artifacts__*` tools in place of `Artifact` |
| 3. Artifacts by name               | `host`  | As shipped, with `CLAUDE_CODE_ARTIFACT=1`               | The same as case 1                                                                                                         |
| 4. Code Mode off                   | `host`  | As shipped, with `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=0` | Base tools, **`Artifact`**                                                                                                 |
| Control: no `artifacts` capability | `host`  | As shipped                                              | Base tools, `REPL`                                                                                                         |
| Control: no capability, flags on   | `host`  | Without `CLAUDE_CODE_DISABLE_FEATURE_FLAGS`             | Base tools, `REPL`, `EndConversation`, `mcp__easel__chart`                                                                 |
| Control: headless                  | `host`  | `claude -p`, otherwise as shipped                       | Base tools                                                                                                                 |
| Control: headless, by name         | `host`  | `claude -p` with `CLAUDE_CODE_ARTIFACT=1`               | Base tools, `Artifact`                                                                                                     |
| 1. As shipped                      | `srt`   | The adapter's `env` and the Runner's srt policy         | None: the session starts as "Not logged in", so it can take no turn                                                        |

Case 4 was only needed if cases 1 to 3 listed no tool. It is here because the `browser` capability turns Code Mode off.

- **`ArtifactComments`, `ArtifactData` and `DesignSync` were never listed.** The capability allows them, but this version puts comments and page data in `Artifact` itself, as actions such as `comments`, `reply` and `read_db`. The names are in the binary, so another version or account may list them.
- **The 40 `mcp__claude-artifacts__*` tools of case 2** are `copy_asset`, `copy_file`, `create_from_type`, `db_get`, `db_list`, `db_profiles`, `db_query`, `db_rules_get`, `db_str_replace`, `db_usage`, `db_whoami`, `db_write`, `db_write_files`, `declare_capabilities`, `delete_artifact`, `delete_asset`, `describe_capabilities`, `describe_type`, `get_artifact`, `guide`, `list_artifacts`, `list_assets`, `list_files`, `list_types`, `pin_artifact`, `publish_files`, `read_all_comments`, `read_artifact`, `read_asset`, `read_comments`, `read_declaration`, `read_file`, `read_shared_artifact`, `reply_comment`, `reply_shared_comment`, `resolve_comment`, `unpin_artifact`, `unwatch`, `upload_asset` and `watch`.
- **Turning the flags on is worse.** It removes `Artifact`, adds tools that `--tools` and `--strict-mcp-config` do not hold back, and brings back `EndConversation`, which [ADR-0092](../adr/0092-launch-claude-code-steps-without-remote-feature-flags.md) removed. It is a staged rollout, so another account may see something else.
- **`CLAUDE_CODE_ARTIFACT=1` changes nothing in an interactive session.** It adds the tool to a headless one. The documentation pages listed below do not mention it; a message in the binary does.

## Publishing

Tested in case 1 only, as shipped in the `host` sandbox, with made-up pages. Nothing was published from the other cases that list `Artifact`; an Agent with both `artifacts` and `browser` gets case 4.

| Question         | Result                                                                                                                                                                                                                                                                                                                                    |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Who can open it  | Only the account that published it. The tool reported the audience as `owner` and the page as private. Signed out, the address returned a generic page without the title or content, and the page's own host returned 404                                                                                                                 |
| Publishing again | Kept the same address, from the same session. A second session kept it too, when it read the page first and passed its `url`                                                                                                                                                                                                              |
| Reading comments | Yes. A person left one plain comment on the page, not sent to Claude, and the `comments` action returned its text, author, time and place on the page. The session that read it was not the one that created the page. The tool can reply only in a thread a person sent to Claude, and it cannot start a thread; replying was not tested |
| Sharing          | The tool has no action that shares a page. The owner can make a public link or invite people from the page's Share menu                                                                                                                                                                                                                   |
| Deleting         | `Artifact` offered no delete action in these sessions. The binary holds text for one, so another session may have it. The test pages were deleted with the flags-on session's `delete_artifact` tool, which stops for a person to confirm a delete, even with `--dangerously-skip-permissions`                                            |
| Browser          | Each new page called `xdg-open` on the Runner's machine. With `CLAUDE_CODE_ARTIFACT_AUTO_OPEN=0` it did not                                                                                                                                                                                                                               |

Hosts reached by a session that published twice, read the page and read its comments, from the host names a logging proxy saw:

| Host                                        | Use                                                                      |
| ------------------------------------------- | ------------------------------------------------------------------------ |
| `api.anthropic.com`                         | Every model and artifact request                                         |
| `<artifact id>.frame.claudeusercontent.com` | One connection, taken to be the live watch for comments and new versions |
| `downloads.claude.ai`                       | One connection, taken to be Claude Code's update check                   |

What each connection was for is inferred from its host and timing; the proxy did not open the traffic.

## Which login

Claude Code ranks `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN` above a stored `/login`, and a Claude Code Step gets whichever of them the Runner has, on `host` too. So a Runner set up the way [runner.md](../operations/runner.md) says for a subscription, with a `claude setup-token` token, does not run its Steps on `/login` even when its owner is signed in.

- With an API key a session cannot publish, the documentation says.
- With a `claude setup-token` token it works, though the documentation asks for `/login` and does not mention the token. Tested afterwards on the same machine and version, in headless sessions with `CLAUDE_CODE_ARTIFACT=1`:
  - With the token set and `claude auth status` naming `oauth_token`, a session published a private page. The machine's `/login` was still stored.
  - With a config directory of its own, so with the token and no stored login, a session read that private page's comments. Publishing was not repeated that way.
  - An interactive session on the token, as a Step is, was not tested.

## `srt`

Publishing was not tested in `srt`. On Linux a Step there cannot read the `/login` credentials, and with no token or key the Runner reports Claude Code as unavailable in `srt`. On macOS a Step in `srt` uses its owner's Keychain login in place ([ADR-0117](../adr/0117-pass-a-claude-subscription-login-unchanged-to-claude-code-alone.md)), so it may be able to publish; that was not tested either.

The adapter's allowed hosts are `api.anthropic.com`, `console.anthropic.com` and `claude.ai`. They cover the publish requests seen here, but not `*.frame.claudeusercontent.com`, so the live watch would be refused.

## Recommendation

**Ship the `artifacts` capability as it is, on Runners with the `host` sandbox whose Steps run on a claude.ai `/login` or a `claude setup-token` token, with no API key or `ANTHROPIC_AUTH_TOKEN` set, and add one variable to the `claude` adapter's `env`: `CLAUDE_CODE_ARTIFACT_AUTO_OPEN=0`.** The variable only stops a Step from opening a browser on the Runner's machine; publishing works without it.

It adds one tool to the Step's list: `Artifact`. The capability also allows `ArtifactComments`, `ArtifactData` and `DesignSync`, which Claude Code 2.1.355 does not list. Keep `CLAUDE_CODE_DISABLE_FEATURE_FLAGS=1`, and do not set `CLAUDE_CODE_ARTIFACT`.

What a Step that publishes has to allow for:

- The page belongs to the account the Runner's Claude Code is signed in to, or the one its token was made by, and nobody else can open it until that person shares it.
- A later Step has to be given the address, and must read the page before it publishes there.
- A comment sent to Claude reaches a session that is still running, and Claude may act on it without being asked where its permission mode allows that. Steps run with `--dangerously-skip-permissions`, so such a comment can start work outside the Step's brief. The documentation gives `CLAUDE_CODE_ARTIFACT_COMMENTS_AUTOREACT=0` to stop that, and `CLAUDE_CODE_ARTIFACT_COMMENTS=0`, which also stops the tool reading comments. Neither was tested.
- A person deletes old pages.
- Where `Artifact` is missing or cannot publish, as in `srt` without a usable login, the Step needs another way to show its page.

## Sources

- `packages/agent-runtime/src/harness-adapters.ts`, `harness-detection.ts` and `srt-harness-probe.ts`, and [ADR-0092](../adr/0092-launch-claude-code-steps-without-remote-feature-flags.md)
- Claude Code documentation, read on 2026-12-23: [artifacts](https://code.claude.com/docs/en/artifacts), [environment variables](https://code.claude.com/docs/en/env-vars), [authentication](https://code.claude.com/docs/en/authentication)
- The messages and the `Artifact` tool's description in the installed Claude Code 2.1.355
