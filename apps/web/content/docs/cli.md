---
title: Kitman CLI
description: Pair a machine, repair a machine or checkout, and work with Kitman from a terminal.
---

# Kitman CLI

You start in the web; see [Your first fetch](/docs/start/first-fetch). The CLI is for pairing a machine, repairing one, and working from a terminal. `kitman --help` lists every command, and `kitman <command> --help` (or `-h`) prints one command's usage, options and examples.

## Pair a machine

The **Set up your machine** step shows one command carrying a Pairing Code. It installs Bun, the CLI (`@kitman-sh/cli`) and [herdr-core](/docs/runner-operations#herdr-core) where missing, then runs:

```sh
kitman pair <pairing code> --api-url <your API's address>
```

The CLI keeps the address, so later commands need no `--api-url`. `kitman pair` redeems the code for the same credentials `kitman login` stores and makes its Workspace the active one. It then registers this machine's personal Runner and keeps it running as a user service (systemd on Linux, launchd on macOS), and syncs the Kitman MCP server into each Harness it finds logged in. It asks nothing and opens no browser. A code works once and expires after 10 minutes: a reused, expired or mistyped code is refused, and the web mints another.

`kitman pair <pairing code> --deploy <repository> <target> [--allow <name>,<name>]` joins a machine that should only deploy; see [Deploy Targets](/docs/missions-and-views#what-each-deploy-target-runs).

### Join a machine for virtual machines

Add `--vm` on a Linux machine with KVM, x86_64 or arm64, to join it as a Runner that works in virtual machines:

```sh
kitman pair <pairing code> --vm
```

The install command takes it too, after the code, and then installs only the CLI. **Run work in virtual machines (new)**, under the pairing command in the web, adds it for you, and the web then shows how far the machine is, or what stopped it and the fix. The machine needs no Docker, herdr-core or Harness. The command first starts and stops a virtual machine, before it registers anything. Then it registers the Runner, sets its [sandbox](/docs/runner-operations#runner-settings) to `vm`, starts its services, and runs a first check in a virtual machine, whose time it prints. It ends by saying what agents still need, such as an API key for Claude Code, and where to put it.

If the machine cannot start virtual machines, or a later step fails, the command says why and what to run. Then run the same command again: it goes on where it stopped and registers one Runner.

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

To run one Run in another sandbox than your Runners are set to, add `--sandbox`: `vm` runs its agents and checks in virtual machines, and `current` in the sandbox your Runner has besides `vm`. Its Child Runs keep it. Only you can choose it, not an agent. The Run waits, saying why, while no Runner can run it there:

```sh
kitman run start build ENG-142 --sandbox vm
```

The Run's page and `kitman run show` say which sandbox each Step used.

Read and act on your Decision Inbox:

```sh
kitman inbox
kitman inbox --progress
kitman inbox --closed --filter pm
kitman decide question:<id> <option id>
kitman decide question:<id> --reply "Why is this needed?"
kitman decide <decision> --overturn
```

Check a `kitman.config.ts` before anything runs it. `kitman validate` evaluates the nearest one at or above the path, as a Kit when its default export is `defineKit`, built as `kitman kit build` builds it but written nowhere, and otherwise as a repository config with everything it `extends`. It prints the checks, commands, Surfaces, constraints, network hosts, image or Dockerfile, platform and sandbox services it resolves to, each with the config it comes from and a `build` command with its platforms, and exits 1 naming the key path of each error. `--json` prints the resolved value:

```sh
kitman validate
kitman validate packages/api --json
```

A Surface describes something a person sees, such as a web app. Declare it under `surfaces` in `defineRepository`. For example, a `web` Surface can use `up: { command: 'bun dev --port $PORT' }`, `ports: ['PORT']`, `address: 'http://localhost:$PORT'` and `paths: ['apps/web/**']`. Give each Surface at least one path glob. A Surface without ports needs a `ready` hook.

Each hook (`up`, `ready`, `prepare` or `capture`) takes either `{ module }`, a path from the config's directory that starts with `./` or an installed package, or `{ command, directory? }`. Only `prepare` can name Secrets. A Surface can also name a guide relative to the config, variants and skills. A Postgres service can list `surfaces` alongside `checks`. Each name must exist after `extends` resolves. A local Surface replaces the inherited definition in full. Set it to `false` to remove it.

Kitman reserves `setup`, `after-merge` and `deploy`. You can declare `start` as an ordinary command. Kitman ignores task-runner tasks named `start` and rejects a `url` on any command.

Run a repository's checks in its checkout as a verification runs them. `kitman verify list` names each check the nearest `kitman.config.ts` resolves, or without one the repository's task runner, and where it comes from: the file, a config it extends or a task runner file. `kitman verify run` runs every one, or only those named, on the host unless `--sandbox` asks for `srt`, and exits 1 when one fails. A check whose test reports name only skipped tests, such as contract tests skipped for want of a database, shows as `skipped` and does not fail the run; each check lists the tests it skipped. A pipeline check runs with this machine's own Docker, so it fails under `--sandbox`, saying so. Neither needs a login, and a check's Secrets are read from environment variables of the same names, so it works offline once what the config extends is cached. `--changed` runs only what your changes concern: each check's `changedCommand`, else its `affected`, and none whose `paths` match no changed file. It leaves out `gate` checks, which run once before a change lands, unless you name one, and says what it left out. `--json` prints each check's result, with `status` `passed`, `failed` or `skipped`. In a repository without a config, `kitman verify list --json` also gives the task runner's `conventionalCommands`, such as `setup`:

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

A repository's checks and the commands a Loop's `command` Step runs by name are declared in its `kitman.config.ts`, reviewed and merged with its code; Kitman keeps none of them. Mark a check as the repository's pipeline with `pipeline: true`, for a forge that runs none, or as reading the target branch with `readsTarget: true`, such as a migration history test, so its result is never reused:

```ts
import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  checks: {
    test: 'bun run test',
    quality: { command: 'scripts/check.sh', pipeline: true },
    'migration-history': { command: 'bun run test:vitest packages/db/src/migration-history.test.ts', readsTarget: true }
  },
  commands: { changelog: '.kitman/changelog' }
})
```

If the repository requires a `Signed-off-by` line on every commit, such as one with a DCO check, set `signOff: true`. Kitman then signs off its own commits there as `Kitman <runner@kitman.invalid>`, from the first Step after the change is on the base branch. Without it, Kitman's commits have no such line. Conductor spends no fix on a sign-off check that fails: it names the commits without one, and lands past the check where the target branch does not require it.

A command that works in another repository, such as one that exports this one to a public copy, needs that repository named for it in `repositories`, with `read` or `push`:

```ts
import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  commands: { export: 'scripts/export.sh' },
  repositories: [{ repository: 'acme/site', access: 'push', command: 'export' }]
})
```

Name it as `owner/name`, or `host/owner/name` when the Workspace has that name on two forges. It must be connected to the same Workspace, in a Team your Runner serves; a private Team's repository is only for that Team's own Runs. While that command runs, and for nothing else, git reaches `https://github.com/acme/site.git`, or the same URL on its own forge, with a token for that one repository. Use that HTTPS URL with its `.git` and the owner and name as they are on the forge; git uses no token for any other form. When the Run's base branch lists any repository for a command, Kitman takes the list, and that command, from the repository's default branch, and the command must run at a revision that branch holds. A base branch without the entry, such as an older release branch, gives the command none. `deploy` may then be given only tags the default branch holds. Its Step may set no `env` for it but `KITMAN_DEPLOY_TARGET`. `setup`, `start` and `after-merge` can't have one, since Kitman also runs them for agents and checks. Where Kitman cannot make a GitLab token for the repository, enter one as below, to fetch and also to push for `push`; without it the command fails before it starts.

`kitman validate` checks the file and lists what it gives.

Enter a GitLab token for a repository where Kitman cannot make one: a GitLab older than 19.2, or one that refuses to. Each purpose, `fetch` or `push`, takes its own token, limited to that project. On GitLab 19.2 or newer, `agent` takes one too, for agents in virtual machines to read the project and comment, and that token may hold no other permission. The token comes from stdin, and nobody can read it back. Kitman asks GitLab what it may do and refuses one that has ended, reaches another project or lacks the purpose's permission. Whoever may bind the repository may do this, but never an agent:

```sh
printf %s "$TOKEN" | kitman repo token set platform/api --purpose fetch
kitman repo token list platform/api
kitman repo token remove platform/api --purpose fetch
```

Older than 19.2, use a project access token with `read_repository` to fetch or `write_repository` to push. From 19.2, use a fine-grained personal access token with Code: Download to fetch or Code: Push to push, and with Personal Access Token: Read, so Kitman can check it.

In the web, **Settings → Forges** lists under each GitLab connection how Runners reach its repositories, those without a token first. There whoever may bind the repository enters, replaces or removes a token, and the dialog names the permissions to choose and opens the GitLab page that makes it.

Give Kitman a push credential for a container registry as a Registry Connection, for a Team with `--team` or else for the Workspace. The credential comes from stdin, and nobody can read it back. A Team's takes a member of the Team or a Workspace owner or admin; the Workspace's takes an owner or admin. Adding the name again replaces it:

```sh
printf %s "$TOKEN" | kitman registry add images --host registry.gitlab.com --username <deploy token user name> --path-prefix acme/app --team platform
kitman registry list --team platform
kitman registry remove images --team platform
```

On GitLab, use a [deploy token](https://docs.gitlab.com/user/project/deploy_tokens/) with `write_registry` and `read_registry`, as GitLab needs both for a push. `--path-prefix` limits the connection to that path and the repositories below it. A [build that pushes images](/docs/loop-operations#pushing-the-images) pushes to exactly that path, so give the full repository. Before Kitman keeps the credential it logs in at the registry's token endpoint once, asking to push to `--repository`, or else to the path prefix, and refuses a credential that cannot, with the registry's status. Name with `--repository` one you push to when the prefix is a group or an account: GitLab lists a repository from the first time a push to it is allowed.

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

Set a Secret from stdin, for the Workspace, for a Team, or for the deploys of a repository to one Deploy Target. Those deploys get its value once a person has approved their deploy files; see [Missions and views](/docs/missions-and-views):

```sh
printf %s "$TOKEN" | kitman secret set GRAFANA_TOKEN --host grafana.example.com --team API
printf %s "$TOKEN" | kitman secret set NPM_TOKEN --deploy-target npm
printf %s "$TOKEN" | kitman secret set NPM_TOKEN --deploy-target npm --repository acme/app
```

Each `run`, `loop`, `agent`, `verify`, `secret`, `registry`, `deploy`, `dev` and `kit` command takes `--json`. See [Handing work to agents](/docs/handing-work-to-agents) and the [Loop Operations Guide](/docs/loop-operations).

## Find related work

Search your Workspace or one Team for related items by Task key, source reference, or free text:

```sh
kitman similar KIT-42
kitman similar decision:dec-1 --kinds task,decision --limit 10
kitman similar --text "runner sandbox timeout" --team platform
```

The command calls the Kitman API and accepts these kinds: `task`, `memory`, `decision`, `run_output`, `review_finding`, and `kitman_feedback`. A Task key resolves through your active Workspace's Task lookup before the search runs.

- Pass `--kinds` with a comma-separated list to restrict the returned kinds.
- Pass `--team` to scope the search to one Team instead of the whole Workspace.
- Pass `--limit` with an integer from `1` to `50` to set the page size.
- Pass `--json` to print the API response directly.

Each result prints its rank, kind, Task key or id, title, Owner, and link. When the API falls back to text matching only, the output starts with a `found by words only` header and the fallback reason.

Manage Workspace and Team embedders, inspect Runner embedder reports, and list duplicate suggestions:

```sh
kitman embedder show
kitman embedder set none
kitman embedder status
kitman embedder usage --since 2026-12-01
kitman embedder failed
kitman embedder retry task:01a24bdb-0dcb-7686-9a3a-1326da9e0995
kitman team embedder platform off
kitman runner embedders my-runner
kitman task suggestions KIT-42 --limit 5
```

See [Finding related work](/docs/finding-related-work) for Runner configuration, privacy routes, blue/green switching, and offline behavior.

## Search the docs

Kitman's guides and the SDK's types for Kits, Agents and Loops ship with the CLI, so a search matches the version you run and works offline:

```sh
kitman docs search "agent fallbacks"
kitman docs read loop-operations#agents-and-effort
```

Each result names its path, which `kitman docs read` takes; a guide's own path, such as `kits`, reads the whole guide. Both take `--json`. In Code Mode, `kitman.docs.search({ query })` and `kitman.docs.read({ path })` return the same.
