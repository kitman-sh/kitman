---
name: onboard-repository
description: Make a repository Kitman resolves no checks for ready for agents. Use when a Task asks to make a repository ready for agents, or when kitman verify list shows no checks.
---

# Onboard a repository

Kitman gates every agent's change on the repository's checks. A repository with no `kitman.config.ts` and none of the conventional tasks has no checks, so nothing an agent does in it can be verified. Your job is to give it checks that pass, stated where the repository's own developers will run them too.

## 1. Learn how the repository is built and tested

Read its README, CONTRIBUTING, CI configuration (`.gitlab-ci.yml`, `.github/workflows`, …) and toolchain files (`go.mod`, `Cargo.toml`, `pyproject.toml`, `package.json`, …). Prefer the commands CI already runs over ones you invent: they are the ones the maintainers trust.

Run `kitman verify list` to confirm what Kitman resolves today.

## 2. Add conventional tasks to the repository's task runner

Kitman reads these task names from mise, a justfile, a Makefile or `package.json` scripts, in that order:

- checks: `lint`, `typecheck` (or `type-check`), `test`, `check`
- Repository Commands: `setup` (prepares a fresh checkout), `after-merge`, `deploy`

Add the checks the repository can run to the task runner it already has. Only where it has none, add a `mise.toml` with `[tasks.<name>]` entries, for example for Go:

```toml
[tasks.lint]
run = "go vet ./..."

[tasks.test]
run = "go test ./..."
```

Add a `setup` task only when the lockfile's install (`go mod download`, `cargo fetch --locked`, `uv sync --frozen`, a JavaScript package manager's install) is not enough to prepare a fresh checkout.

Each check must be fast and deterministic and must not change the checkout: no `--fix`, no watch mode, no formatting that writes files.

## 3. Write `kitman.config.ts` only for what tasks cannot say

Tasks cannot give a check a working directory other than the task runner's, Secrets, a pipeline or `readsTarget` flag, a `tier` or `affected` command, a Surface, standing constraints, network hosts, further repositories a command uses or Postgres services. Write a `kitman.config.ts` only when the repository needs one of those:

```ts
import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  surfaces: {
    web: {
      up: { command: 'bun run dev --port $PORT' },
      ports: ['PORT'],
      address: 'http://localhost:$PORT',
      paths: ['apps/web/**']
    }
  }
})
```

A `kitman.config.ts` replaces the conventions entirely, so once you write one, declare every check in it. Run `kitman validate` on it, and `kitman surface run <name> -- true` for each Surface it declares, which fails when the Surface does not come up.

## 3b. Offer a Surface when a frontend is detected

When readiness reports `offerSurface: true` or the onboarding Task asks about adding a Surface, ask the person with a `Question` whether to add a Surface before writing one (recommended: yes), with options naming each published capture package and `"Something else"`:

- `@kitman-sh/capture-agent-browser` (web apps)
- `@kitman-sh/capture-agent-desktop` (desktop apps)
- `Something else`

On **yes**, write a `surfaces` entry in `kitman.config.ts` with:

- `paths` covering the app's directory, for example `['apps/web/**']`
- a `ready` hook
- `capture: { module: '<chosen-capture-package>' }` (or the tool the person chose for `"Something else"`)

Then run `kitman validate` and `kitman surface run <name> -- true` to confirm the Surface comes up.

On **no**, write no `surfaces` entry, and say in your Output's summary that the person declined. A Step's agent cannot record that for them, so add that Kitman keeps offering a Surface until a Workspace owner or admin stops it: with `repoBindings.declineSurfaceOffer` in the SDK, or by asking their own agent, outside this Run, to decline it.

## 4. Prove each check

Run `kitman verify run` from the repository's root, or from the binding's directory in a monorepo. Every check it lists must pass. When one fails, fix the task, not the code it checks, unless the Task says otherwise; when a check cannot pass without a change to the code, leave it out and say why in your Output.

If `mise` refuses an untrusted config, run `mise trust` locally; do not commit anything that trusts it.

## 5. Report

Kitman reads a repository's checks at the base branch, so it does not resolve the ones you added until they are merged. Name every check you added in the Output's `checks`, with its task's name and the command that runs it, such as `{ "name": "test", "command": "mise run test" }`, so Kitman can verify this change with them. For a check in `kitman.config.ts`, give the command and, as `workingDirectory`, the directory it declares.

In your Output's summary, list each check, the command it runs and the file that declares it, and say which commands came from the repository's CI. Changing the task runner's or toolchain's files changes the repository's own gate, so say so in the ChangeRequest's summary for its reviewer.
