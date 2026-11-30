# Keep a Step's agent to its own credential

- Status: Accepted
- Amended by: [ADR-0104](0104-run-a-loop-an-agent-wrote-inside-the-run-that-made-it.md) (a personal Runner runs the program of a Loop an agent wrote in `srt` or `docker`)
- Date: 2026-11-07
- Supersedes: ADR-0060 where it chooses `host` for a personal Runner

## Context

A personal Runner ran agents on `host` unless its owner chose a sandbox. An agent there ran as its owner's OS user. From inside a Step on such a Runner, `kitman whoami` resolved to the owner's stored `human_oauth` login, as Workspace owner, and the agent could read `~/.config/kitman/auth.json` and the rest of the home directory. The Step's Code Mode `execute` resolved to `delegated_agent`, because `kitman mcp run` loaded the owner's own MCP agent credential from that auth store alongside the step credential. The step credential authorizes only the StepAttempt routes. So an agent could act with all its owner's authority, and the API could not tell its calls from theirs. ADR-0086's override guard was therefore no boundary.

A Run's checks run code the agent wrote, its tests and install scripts, so they are a second route to the same authority.

## Decision

- A personal Runner runs its agents and its checks in `srt` unless its owner sets `KITMAN_RUNNER_SANDBOX`. `docker` runs both in docker, and `host` runs both on the host. A host without what srt needs reports `sandbox_missing` and the Runner stops, rather than falling back to `host`.
- In srt the home directory is unreadable, except for toolchain installs, the directories on the Runner's `PATH`, the `kitman` it starts, the Step's Harness's own login files, and the Run's checkout and clone. A Harness's sessions and history beside its login stay hidden, and a Harness that runs on a copy of its login gets nothing of its directory. Credential paths stay denied within anything allowed back.
- In srt an agent or check gets only `PATH`, `HOME`, the user, shell, `TMPDIR`, locale and time zone of the Runner's environment, its own variables and, for an agent, its Harness's provider keys. A credential exported in the Runner's or herdr-core's environment therefore stays out.
- A Runner whose agents run in srt launches each Harness from the first binary on its `PATH` whose `--version` starts there, and does not offer a Harness with none.
- Where `KITMAN_STEP_CREDENTIAL` is set, `kitman mcp run` serves the StepAttempt tools alone and never reads the auth store. A Step's agent therefore has no Code Mode, on every Runner.
- A check that runs in a sandbox has `KITMAN_CHECK_SANDBOX` set to its backend, so a repository's tests can skip what needs the operator's own machine.
- In srt, Claude Code may write its sessions for the Step's worktree and nothing else in the home directory. The Runner empties that directory first and reads it only through real files inside it.
- A Runner whose agents run in srt does not offer Codex. Codex writes all over `~/.codex`, and letting the agent write there would let it change the owner's own Codex config and hooks.

## Consequences

- From inside a Step or a check in srt, the auth store, SSH keys, registry tokens, GPG keys, keyrings, browser profiles and other Steps' transcripts are not there, nor is a token in the Runner's environment, and `kitman whoami` reports no login. Every Kitman call the agent makes carries its step credential.
- srt refuses Unix sockets and the host's loopback. Tests that need herdr-core, docker, an SSH agent or a database on the host cannot run in a Step or a check. Kitman's own tests skip those under `KITMAN_CHECK_SANDBOX`, and a Runner that sets `POSTGRES_URL` for its checks needs `docker` or `host` for them.
- An agent or check in srt reaches only the hosts its policy allows. Kitman's install skips its Effect source checkout from GitHub in a Step and in a sandboxed check. A check reaches further hosts only where its Runner's owner lists them in `KITMAN_RUNNER_CHECK_HOSTS`; Kitman's own checks need `github.com` there for the pinned Kit sources its release tests fetch.
- A toolchain installed elsewhere in the home directory, or a `PATH` link whose parent is not readable, is missing in srt until it is added. A Harness launcher that writes to the home directory or downloads first, as a mise wrapper does, cannot start in srt, so the installed binary must be on the Runner's `PATH`; probing adds up to 10 seconds to the Runner's start for each binary that does not start.
- `KITMAN_RUNNER_CHECK_HOSTS` applies to every check on its Runner, for every Team. Its owner chose a Runner-wide setting over hosts approved with each check.
- An owner who sets `host` gives agents and checks their own access again, and the docs say so. So does one who wants Codex on a personal Runner, until Codex runs in srt.
- A Runner upgraded on a machine without bubblewrap, socat or ripgrep stops until they are installed or `host` is set.

## Not doing

- A per-Step `CODEX_HOME` with a copied login, so Codex runs in srt. It needs the Runner to renew the login, as it does for Pi; that is its own Task.
- Code Mode on the step credential. The API would need a Step actor and rules for what a Step may read and change; that is its own Task.
- Running a personal Runner's Kit programs in srt. They run a Kit's published bundle, not code the agent wrote.
