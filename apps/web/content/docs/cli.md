---
title: Kitman CLI
description: Pair a machine, repair a machine or checkout, and work with Kitman from a terminal.
---

# Kitman CLI

You start in the web; see [Getting Started](/docs/getting-started). The CLI is for pairing a machine, repairing one, and working from a terminal. `kitman --help` lists every command, and `kitman <command> --help` (or `-h`) prints one command's usage, options and examples.

## Pair a machine

The **Set up your machine** step shows one command carrying a Pairing Code. It installs Bun, the CLI (`@kitman-sh/cli`) and [herdr-core](/docs/runner-operations#herdr-core) where missing, then runs:

```sh
kitman pair <pairing code>
```

`kitman pair` redeems the code for the same credentials `kitman login` stores and makes its Workspace the active one. It then registers this machine's personal Runner and keeps it running as a user service (systemd on Linux, launchd on macOS), and syncs the Kitman MCP server into each Harness it finds logged in. It asks nothing and opens no browser. A code works once and expires after 10 minutes: a reused, expired or mistyped code is refused, and the web mints another.

## Repair a machine or a checkout

Run this in a repository when something looks wrong:

```sh
kitman init
```

`kitman init` reports what is already set up and repairs only what is missing, asking only where it has to choose:

1. Logs you in through the browser.
2. Picks your Workspace, or creates one.
3. Binds this repository to your Workspace from its git remote, unless the Workspace already has it.
4. Registers your personal Runner for this machine, or restores a lost Runner credential, and keeps it running as a user service.
5. Syncs your harness: the Kitman MCP server and your Kits.
6. Reports the repository's checks: those its `kitman.config.ts` declares, or the `typecheck`, `type-check`, `lint`, `test` and `check` tasks of its task runner (mise, just, make or `package.json` scripts). Where neither gives any, it detects checks under other names, such as a `test:unit` script, or a Go or Rust toolchain's own tests, and writes them to a `kitman.config.ts` for you to commit. It approves nothing in Kitman.
7. Where the repository still resolves no checks, offers to file a Task that makes it ready for agents, and files it only if you accept. A Build of that Task uses the software-engineering Kit's `onboard-repository` skill: it adds conventional tasks to the repository's task runner, or a `mise.toml` where it has none, and proves each check with `kitman verify run`. Settings offers the same Task beside each repository Kitman cannot check.

`kitman init --yes` accepts the defaults without asking, writing the detected `kitman.config.ts` and filing no onboarding Task.

To see this machine's Runners, their service state, Harnesses and SandboxBackends, and what each lacks:

```sh
kitman runner doctor
```

## Use Kitman from a terminal

Start a Run and follow it:

```sh
kitman run start build "add SSO to the admin app"
kitman run wait <run> --until attention
kitman run answer <run> "<option or words>"
kitman run list
```

On a terminal, `kitman run wait` asks each open Question in turn: the options are numbered, the recommended one is marked with why, and Enter takes it. Type a number, the option itself, or your own words where the Question takes them. `kitman run answer <run>` with no answer asks the same way.

Read and act on your Inbox:

```sh
kitman inbox --unread
kitman inbox my-teams
```

Check a `kitman.config.ts` before anything runs it. `kitman validate` evaluates the nearest one at or above the path, as a Kit when its default export is `defineKit`, built as `kitman kit build` builds it but written nowhere, and otherwise as a repository config with everything it `extends`. It prints the checks and commands it resolves to, each with the config it comes from, and exits 1 naming the key path of each error. `--json` prints the resolved value:

```sh
kitman validate
kitman validate packages/api --json
```

Run a repository's checks in its checkout as a verification runs them. `kitman verify list` names each check the nearest `kitman.config.ts` resolves, or without one the repository's task runner, and where it comes from: the file, a config it extends or a task runner file. `kitman verify run` runs every one, or only those named, on the host unless `--sandbox` asks for `srt`, and exits 1 when one fails. A check whose test reports name only skipped tests, such as contract tests skipped for want of a database, shows as `skipped` and does not fail the run; each check lists the tests it skipped. A pipeline check runs with this machine's own Docker, so it fails under `--sandbox`, saying so. Neither needs a login, and a check's Secrets are read from environment variables of the same names, so it works offline once what the config extends is cached. `--json` prints each check's result, with `status` `passed`, `failed` or `skipped`:

```sh
kitman verify list
kitman verify run
kitman verify run test --json
```

Approve the verifications Runs use in the current repository, and list them with `kitman verify list --approved`:

```sh
kitman verify list --approved
kitman verify add test "bun run test"
```

For a repository whose forge runs no pipeline, approve the command that runs it as its pipeline. Conductor runs it on a Runner for each ChangeRequest head and reports the result:

```sh
kitman verify add quality scripts/check.sh --pipeline
```

Approve a check that reads the target branch, such as a migration history test that compares the branch's migrations with the target's, with `--reads-target`. Kitman holds a check's result per tree and reuses it, but this one's result holds only for the target it read, so it runs at every verify. Conductor also runs it again when the target moves while a ChangeRequest waits for a person to merge, and merges the target in when it fails:

```sh
kitman verify add migration-history bun run test:vitest packages/db/src/migration-history.test.ts --reads-target
```

Approve a command that a Loop's `command` Step runs by name, with its own arguments, with `--command`. `verify` never runs it as a check, so `--pipeline` and `--reads-target` are refused with it. Approving the name again without `--command` keeps it a command:

```sh
kitman verify add changelog .kitman/changelog --command
```

Give Kitman a push credential for a container registry as a Registry Connection, for a Team with `--team` or else for the Workspace. The credential comes from stdin, and nobody can read it back. A Team's takes a member of the Team or a Workspace owner or admin; the Workspace's takes an owner or admin. Adding the name again replaces it:

```sh
printf %s "$TOKEN" | kitman registry add images --host registry.gitlab.com --username <deploy token user name> --path-prefix acme/app --team platform
kitman registry list --team platform
kitman registry remove images --team platform
```

On GitLab, use a [deploy token](https://docs.gitlab.com/user/project/deploy_tokens/) with `write_registry` and `read_registry`, as GitLab needs both for a push. `--path-prefix` limits the connection to that path and the repositories below it. Before Kitman keeps the credential it logs in at the registry's token endpoint once, asking to push to `--repository`, or else to the path prefix, and refuses a credential that cannot, with the registry's status. Name with `--repository` one you push to when the prefix is a group or an account: GitLab lists a repository from the first time a push to it is allowed.

The registry must issue tokens that say which repository they are for, as GitLab, Docker Hub and Harbor do. Kitman refuses one that does not, such as GitHub's, whose token holds the credential itself.

A repository names the connection its pushes use in its `kitman.config.ts`. Kitman takes the Team's connection of that name, else the Workspace's:

```ts
import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({ sandbox: { registry: 'images' } })
```

Set up this machine's Harnesses from your Kits: the Workspace's, your Teams' and your own, with the Kitman MCP server. `--harness` narrows it to one of `claude`, `codex`, `opencode`, `pi` or `antigravity`. Antigravity gets its skills in `~/.agents/skills`, which other agents also read, and its plugins beside your own in `~/.gemini/config/plugins`. A sync removes the skills and plugins it wrote before and writes the Kits' again, so a skill or plugin of yours that shares a name with a Kit's is replaced:

```sh
kitman sync
kitman sync --harness codex
```

List the Kits deployed and installed on the Workspace, a Team or yourself, and add, pin or remove one; see the [Kits Guide](/docs/kits):

```sh
kitman kit list --team API
kitman kit add @acme/research --me
kitman kit remove @acme/research
```

Each `run`, `loop`, `agent`, `verify`, `constraint`, `secret`, `registry`, `deploy`, `dev` and `kit` command takes `--json`. See [Handing work to agents](/docs/handing-work-to-agents) and the [Loop Operations Guide](/docs/loop-operations).

## Search the docs

Kitman's guides and the SDK's types for Kits, Agents and Loops ship with the CLI, so a search matches the version you run and works offline:

```sh
kitman docs search "agent fallbacks"
kitman docs read loop-operations#agents-and-effort
```

Each result names its path, which `kitman docs read` takes; a guide's own path, such as `kits`, reads the whole guide. Both take `--json`. In Code Mode, `kitman.docs.search({ query })` and `kitman.docs.read({ path })` return the same.
