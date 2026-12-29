# Describe a repository to Kitman with `defineRepository`

- Status: Accepted
- Amended by: [ADR-0125](0125-run-every-run-in-a-microvm-of-its-own.md) (what `sandbox` holds)
- Date: 2026-12-07
- Amended by: [ADR-0143](0143-describe-what-people-see-as-surfaces-and-let-build-look-at-them.md) (`surfaces` replace the reserved `start` command and its conventional task; `sandbox.services` may name surfaces)
- Amends: [ADR-0066](0066-connect-code-hosts-in-one-click.md) (choosing a repository no longer approves the check scripts it declares) and [ADR-0093](0093-ship-one-kit-per-domain-and-no-shipped-layer.md) (the official Kit's Loops assume no stack)

## Context

Kitman's Loops work in whatever repository a Task names, but what Kitman knows about a repository is shaped by one stack. Check detection reads only `package.json` scripts (`typecheck`, `type-check`, `lint`, `test`, `check`), install knows only JavaScript lockfiles, and a skill's `appliesTo.dependencies` reads only `package.json`. A Go, Rust or Python repository gets no checks and no fitting skills until someone approves commands by hand.

What a repository does declare is spread over five places: checks and named commands approved in Kitman (`kitman verify add`, with `--pipeline`, `--reads-target` and `--command`), services in `.kitman/checks.json`, `deploy` defaulting to `.kitman/deploy`, and the repository's standing constraints and network hosts, both kept in Kitman. None of it is versioned with the code, so a branch that changes how its tests run cannot carry that change, and nothing about it is reviewed.

## Decision

1. **Kits carry process, repositories carry their facts, the model carries stack knowledge.** A Loop calls a repository's checks and Repository Commands by name and never a stack's own tools. A Kit may ship stack skills, matched to a repository by `appliesTo`.
2. **A repository describes itself in `kitman.config.ts`.** Its default export is `defineRepository` from `@kitman-sh/sdk/repository`, which tells it apart from a Kit's `defineKit`. It holds:
   - `checks`, each a command or `{ command, directory, pipeline, readsTarget, secrets }` ([ADR-0128](0128-verify-in-an-inner-and-a-gate-tier.md) adds `tier` and `affected`);
   - `commands`, with `setup`, `after-merge` and `deploy` reserved, and any other name a command for a Loop's `command` Step;
   - `surfaces`, what people see and how to bring it up ([ADR-0143](0143-describe-what-people-see-as-surfaces-and-let-build-look-at-them.md));
   - `constraints`, the repository's standing constraints;
   - `network`, the hosts its Steps and checks may reach beyond the default;
   - `repositories`, further repositories of the Workspace, each `{ repository, access, command }`, that one command may `read` or `push` to ([ADR-0126](0126-give-each-work-unit-its-own-access-and-deploy-where-the-app-lives.md) says how it gets them);
   - `signOff`, whether Kitman adds a `Signed-off-by` line to the commits it makes, off unless the repository asks, since the line certifies something only the repository can want;
   - `sandbox`, which holds only `services: [{ kind: 'postgres', checks, surfaces }]`, as `.kitman/checks.json` did, and `registry`, the name of the Registry Connection its pushes use, until the Sandboxing Mission defines the rest;
   - `extends`, a list of configs it builds on.

   The file is code because code composes, types itself and reads the checkout, and the onboarding agent writes it as easily as data. It evaluates once to a plain value: nothing in it runs per Run, and logic belongs in a Loop.

3. **Sharing is `extends`, as in Nuxt.** An entry is a pinned npm package (`@acme/kitman-go@1.4.0`), a git source at a tag or commit (`github:acme/presets/go#v2.1.0`), or a relative path. The config's own entries win over what it extends, an earlier entry wins over a later one, checks merge by name, `false` removes an inherited check, `setup` is replaced whole, and surfaces merge by name and are replaced whole. A floating version is refused, since it would change a repository's gate without a merge. Workspaces and Teams have no repository defaults of their own.
4. **The `kitman` binary evaluates it, hermetically.** The Runner, the CLI and CI run the same evaluator, which the binary carries, so a repository needs neither Node nor the SDK installed. It first fetches what `extends` names, from npm and the forge only, and caches it by digest. It then evaluates without network or environment, with a read-only checkout, importing only `@kitman-sh/sdk/repository` and relative files. A file that fails to evaluate or validate fails the Run; Kitman never falls back to anything else. An unknown key is an error.
5. **The base branch's file is the approved one.** Kitman reads the Repository Profile at the Run's base branch head, so merging is the approval and a branch never defines the gate that judges it. A command's further `repositories` come from the default branch, since a Run can be given any base ([ADR-0126](0126-give-each-work-unit-its-own-access-and-deploy-where-the-app-lives.md)), and for the same reason a private host in `network` counts only where the default branch lists it too. A ChangeRequest that changes `kitman.config.ts`, or a config it extends, needs a person's approval even in a full-auto Team, because the file can give checks Secrets, widen the network and let commands use further repositories. Review flags a change to the repository's task-runner or toolchain files as a change to its own gate.
6. **Conventions are the zero-configuration path.** Without the file, Kitman reads conventional task names from the repository's task runner (mise, just, make or `package.json` scripts): `setup`, `after-merge` and `deploy`, and the checks `lint`, `typecheck`, `type-check`, `test` and `check`. Without a `setup` task, the devcontainer's create command runs, else the lockfile's install: `bun`, `pnpm`, `yarn` or `npm`, `uv sync --frozen`, `go mod download` or `cargo fetch --locked`. A merged task runs as a check because merging it was the approval.
7. **Monorepos pick the nearest file.** A RepoBinding with a path prefix uses the nearest `kitman.config.ts` at or above it, skipping files that export `defineKit`, and commands run from that file's directory. A package that wants its root's config says `extends: ['../../kitman.config.ts']`; nothing merges implicitly.
8. **`appliesTo` reads every common ecosystem and stays a hint.** `dependencies` reads `package.json`, `go.mod`, `Cargo.toml` with its workspace dependencies, and Python's `pyproject.toml` (PEP 621, PEP 735 dependency groups, Poetry, uv) and `requirements*.txt`, with names normalised per PEP 503. An unqualified pattern matches in any ecosystem; a Package URL type (`npm:`, `golang:`, `cargo:`, `pypi:`) narrows it. Matching is within the RepoBinding's prefix. A fitting skill is named in the Step's brief and listed first; one that does not fit can still be loaded by name, and an Agent's own skills are always given.
9. **The CLI.**
   - `kitman validate [path] [--json]` evaluates `kitman.config.ts`, as a Kit or a repository config by its default export, resolves `extends`, prints what resolved and where each part came from, and exits 1 on any error.
   - `kitman verify run [names…] [--sandbox]` runs the resolved checks as a Verification does, on the host unless `--sandbox` asks for a Runner's sandbox. It needs no login, and reads a check's Secrets from environment variables of the same names. Agent Steps run it before they push.
   - `kitman verify list` shows each resolved check and its source.
   - `kitman init` writes `kitman.config.ts` from what it detects when the conventions do not cover the repository.
10. **Onboarding is offered.** When a bound repository resolves no checks, the web and `kitman init` offer a Task to make it ready for agents, filed only when a person accepts. Build delivers it with the software-engineering Kit's `onboard-repository` skill, which adds conventional tasks to the repository's task runner, or `mise.toml` where it has none, and writes `kitman.config.ts` only for what tasks cannot say.
11. **Environments belong to the sandbox.** Toolchains, images, system packages and services are the Sandboxing Mission's, configured under `sandbox`. An environment comes from the repository and its Owner; a Kit adds only what its own Loops and skills need.
12. **One release cuts over** ([ADR-0037](0037-direct-canonical-prelaunch-cutover.md)). It deletes the approved checks and commands Kitman holds, the repository's constraints and network hosts kept in Kitman, `.kitman/checks.json`, the implicit `.kitman/deploy` default, `kitman verify add` and `remove`, `kitman constraint` and `kitman network-host` for a repository, and their API, MCP operations, settings, docs and tables. Before it, an operator script writes each RepoBinding's records as a `kitman.config.ts` draft for its repository, and the cutover check lists every RepoBinding whose records have no merged `kitman.config.ts` on its base branch. Team and Workspace constraints and network hosts stay in Kitman.

## Consequences

- A repository of any stack gets checks, a dev server for browser QA and fitting skills without changing Kitman, and states them where its code is reviewed.
- Kitman, CI, a developer and an agent all gate on the same checks, through the same binary.
- A ChangeRequest that changes the file is verified with the base branch's checks. It can try its new ones as `extra` suggested checks, which `verify` already supports.
- A Kit's skills reach Go, Rust and Python repositories by their dependencies, as they reach JavaScript ones today.
- A non-JavaScript repository's editor has no types for the file unless it adds the SDK as a development dependency. `kitman validate` reports the same errors by key path.
- A repository with no file, no conventional tasks and no lockfile has no checks until someone adds them.

## Rejected alternatives

- **A data file (YAML, TOML, JSON).** YAML is what per-repository CI configuration uses, and TOML takes shell commands verbatim, but either is one more format of Kitman's own, with sharing, conditions and monorepo layouts left to features of the format. Code has them already.
- **No file, conventions and Kitman settings only.** Settings are not versioned with the code, a branch cannot carry a change to them, and review never sees them.
- **Reading the file from the branch under test.** The branch would define its own gate: `test: 'true'` would pass.
- **Imported values in `extends`, as `defineKit` takes them.** The file is evaluated before `setup`, often in a repository with no `package.json`, so a package import has nothing to resolve from. A Kit is built in CI after a full install, so its imports resolve.
- **A new install scope per repository.** [ADR-0076](0076-let-the-workspace-or-a-team-own-work-context-and-keep-private-work-to-its-members.md) removed Codebase, the grouping it would bring back. `appliesTo` matches Kit contents to a repository without one.
- **Arbitrary service containers or Compose services in checks.** They need Docker on every Runner and lose the wiring Kitman does for Postgres. Services wait for the Sandboxing Mission.
- **A deprecation window.** Kitman has no users outside its operator's Workspaces, so keeping the old records would leave two models for agents to read.
