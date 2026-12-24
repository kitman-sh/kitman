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

Check a `kitman.config.ts` before anything runs it. `kitman validate` evaluates the nearest one at or above the path, as a Kit when its default export is `defineKit`, built as `kitman kit build` builds it but written nowhere, and otherwise as a repository config with everything it `extends`. It prints the checks, commands and Surfaces it resolves to, each with the config it comes from, and exits 1 naming the key path of each error. `--json` prints the resolved value:

```sh
kitman validate
kitman validate packages/api --json
```

A Surface describes something a person sees, such as a web app. Declare it under `surfaces` in `defineRepository`. For example, a `web` Surface can use `up: { command: 'bun dev --port $PORT' }`, `ports: ['PORT']`, `address: 'http://localhost:$PORT'` and `paths: ['apps/web/**']`. Give each Surface at least one path glob. A Surface without ports needs a `ready` hook.

Each hook (`up`, `ready`, `prepare` or `capture`) takes either `{ module }`, a path from the config's directory that starts with `./` or an installed package, or `{ command, directory? }`. Only `prepare` can name Secrets. A Surface can also name a guide relative to the config, variants and skills. A Postgres service can list `surfaces` alongside `checks`. Each name must exist after `extends` resolves. A local Surface replaces the inherited definition in full. Set it to `false` to remove it.

Kitman reserves `setup`, `after-merge` and `deploy`. You can declare `start` as an ordinary command. Kitman ignores task-runner tasks named `start` and rejects a `url` on any command.

Run a repository's checks in its checkout as a verification runs them. `kitman verify list` names each check the nearest `kitman.config.ts` resolves, or without one the repository's task runner, and where it comes from: the file, a config it extends or a task runner file. `kitman verify run` runs every one, or only those named, on the host unless `--sandbox` asks for `srt`, and exits 1 when one fails. A check whose test reports name only skipped tests, such as contract tests skipped for want of a database, shows as `skipped` and does not fail the run; each check lists the tests it skipped. A pipeline check runs with this machine's own Docker, so it fails under `--sandbox`, saying so. Neither needs a login, and a check's Secrets are read from environment variables of the same names, so it works offline once what the config extends is cached. `--json` prints each check's result, with `status` `passed`, `failed` or `skipped`:

```sh
kitman verify list
kitman verify run
kitman verify run test --json
```

`kitman surface` brings a Surface the checkout declares up on this machine, without a login. It runs `setup` first, as a verification does. `up` keeps the Surface running until you press Ctrl-C and prints its address and state directory. `run` runs a command against it and exits with that command's code, or as a shell does with 128 plus the signal's number when a signal ends the command. `capture` prints what the capture hook captured as JSON:

```sh
kitman surface up web
kitman surface run web -- bun scripts/measure-layout.ts
kitman surface capture web --targets '[{"id":"home","locator":{"path":"/"}}]' --variant phone --out captures
```

To bring a Surface up, Kitman picks a free port for each name in `ports`, creates a fresh state directory, starts the Postgres that names the Surface under `sandbox.services`, runs `up`, waits until the Surface is ready and then runs `prepare`. When the command ends, fails or is interrupted, it kills every process in `up`'s process group, stops the Postgres and removes the state directory. The hooks and your command get these environment variables:

- each port in `ports`, such as `PORT`;
- `KITMAN_SURFACE_ADDRESS`, the address with its ports filled in;
- `KITMAN_SURFACE_STATE`, the state directory, where `prepare` keeps what later hooks need, such as a signed-in session;
- `POSTGRES_URL`, when a Postgres names the Surface. An `up` command cannot name it in the config, so read it in the script the command runs.

Only `prepare` gets the Secrets it names. `kitman surface` reads them from environment variables of the same names. In a Run, Kitman gives `prepare` the Team or Workspace Secrets that the target branch's config names, and each must name at least one host. The other hooks and your command run without those variables. `setup` runs before the Surface comes up and keeps your shell's environment.

A Surface has 120000 milliseconds (two minutes) to be ready. Set `KITMAN_SURFACE_READY_TIMEOUT_MS` to change that. Kitman ends a `prepare` hook, or one call of a `capture` hook, that takes longer than 600000 milliseconds (ten minutes). Set `KITMAN_SURFACE_HOOK_TIMEOUT_MS` to change that.

A `{ module }` hook runs in Bun, and its default export is the matching function from `@kitman-sh/sdk/surface`:

```ts
import { defineReady } from '@kitman-sh/sdk/surface'

export default defineReady(async ({ address }) => {
  const response = await fetch(address)

  return response.ok ? { ready: true } : { ready: false, reason: `it answers ${response.status}` }
})
```

The installed `kitman` runs a module with `BUN_BE_BUN=1`, so `process.execPath` acts as Bun in it. A program built with `bun build --compile` acts as Bun too when it inherits that variable, so remove it from the environment of such a program when your module starts one.

A `{ command }` hook reads the same input as JSON on stdin and prints the same output as JSON on stdout. Log to stderr. A command `up` is different: it gets no input, and it is the process that keeps running.

| Hook      | Function        | Input                                                                | Output                                                                                                                                               |
| --------- | --------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `up`      | `defineUp`      | `{ address, stateDir, ports }`                                       | Nothing. The function returns once its servers have started, and the process stays alive until Kitman stops it.                                      |
| `ready`   | `defineReady`   | `{ address, stateDir }`                                              | `{ ready: true }` or `{ ready: false, reason }`. Kitman asks again until it is ready. A hook that throws or exits with an error counts as not ready. |
| `prepare` | `definePrepare` | `{ address, stateDir }`                                              | `{ problems: [{ message }] }`. Any problem fails the bring-up.                                                                                       |
| `capture` | `defineCapture` | `{ address, stateDir, outDir, targets: [{ id, locator }], variant }` | `{ captures, problems }`, described below.                                                                                                           |

Without a `ready` hook, a Surface is ready once every port in `ports` accepts connections.

Kitman calls `capture` once for each variant, or for each `--variant` you name, and gives each call its own directory under `--out`. A Surface without variants gets one call with `variant: {}`, named `default`. The hook returns one entry in `captures` for each target, with the `variant` object it was given:

- `{ target, variant, status: 'captured', file, mediaType }`, where `file` is in `outDir`;
- `{ target, variant, status: 'missing', cause }`, where `cause` is `not_found` when the target does not exist at this address, `tool_failed` when it could not be captured or `unsupported` when the tool cannot apply the variant.

Each entry in `problems` is `{ target?, kind, message }`. Its `kind` is one of those causes, or `page_error` for a console or page error while a captured target loaded. In what `kitman surface capture` prints, `variant` is the variant's name. Kitman drops a result for a target or variant it did not ask for, a second result for the same target and a file outside `outDir`, and reports each as a `tool_failed` problem. A target left without a result is `missing` with the cause `tool_failed`, as is every target of a call whose hook fails.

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

Each `run`, `loop`, `agent`, `verify`, `constraint`, `secret`, `deploy`, `dev` and `kit` command takes `--json`. See [Handing work to agents](/docs/handing-work-to-agents) and the [Loop Operations Guide](/docs/loop-operations).

## Search the docs

Kitman's guides and the SDK's types for Kits, Agents and Loops ship with the CLI, so a search matches the version you run and works offline:

```sh
kitman docs search "agent fallbacks"
kitman docs read loop-operations#agents-and-effort
```

Each result names its path, which `kitman docs read` takes; a guide's own path, such as `kits`, reads the whole guide. Both take `--json`. In Code Mode, `kitman.docs.search({ query })` and `kitman.docs.read({ path })` return the same.
