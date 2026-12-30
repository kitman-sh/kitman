# Define adaptable environment services with a dynamic generator API

- Status: Accepted
- Date: 2026-12-30
- Task: KIT-1765
- Amends: [ADR-0112](0112-describe-a-repository-to-kitman-with-define-repository.md) (replaces the QuickJS evaluator with `psychoscript` and adds the dynamic generator API for services) and [ADR-0125](0125-run-every-run-in-a-microvm-of-its-own.md) (extends Environment service support beyond PostgreSQL 16)

## Context

Kitman currently limits repository services to a single PostgreSQL 16 container declared through `sandbox.services: [{ kind: 'postgres', checks: [...] }]`. [`check-postgres-container.ts`](../../packages/agent-runtime/src/check-postgres-container.ts) hardcodes PostgreSQL 16, its `tmpfs` mount, and the `vector` extension. [`environment-snapshots.ts`](../../packages/agent-runtime/src/environment-snapshots.ts) persists only `RunningPostgres`. Repositories cannot declare PostgreSQL 18, additional extensions, Docker Compose stacks, or detached application processes in `kitman.config.ts`.

The prototype in [`docs/research/environments/services.md`](../research/environments/services.md) (`KIT-1762`) confirms that `smolvm 1.45.0` with Docker `29.10.2` and Docker Compose `v5.8.1` runs PostgreSQL 16, PostgreSQL 18, Compose stacks (including `build`), and detached process services together, and survives both VM pause/resume and live checkpoint/restore. It also identifies five concrete runtime constraints that this ADR turns into public contracts.

At the same time, [`packages/sdk/src/repository/sandbox.ts`](../../packages/sdk/src/repository/sandbox.ts) currently evaluates `kitman.config.ts` in QuickJS WASM, which prevents native Effect interruption and Effect-returning host functions during dynamic service authoring.

## Decision

### Holding rules

Six rules govern all service features:

1. **Compose owns container keys.** Kitman delegates image builds, container flags, healthchecks, volumes, and networks to Docker Compose instead of inventing a custom container DSL.
2. **Commands end while services stay.** Checks and `kitman with` exit when their command finishes; declared services remain running for reuse until stopped or reset.
3. **Lazy start on need.** Kitman starts only the services required by the requested check or command, plus their transitive dependencies.
4. **Direct-needs env scoping.** A consumer receives `provides` environment variables only from services it directly needs, never from transitive dependencies.
5. **Base-branch definitions with commit-under-test code.** Service definitions come from the base branch's approved `kitman.config.ts`. Compose `build` contexts, `prepare` commands, and `process()` commands run against the checked-out commit under test.
6. **Strict bar for built-in batteries.** Only `postgres()` ships as a built-in battery. Adding another built-in battery (such as `redis()`) requires a contract that Compose or `process()` cannot express reliably across supported backends.

### Sandbox evaluator: `psychoscript` replaces QuickJS WASM

[`packages/sdk/src/repository/sandbox.ts`](../../packages/sdk/src/repository/sandbox.ts) replaces QuickJS WASM with `psychoscript` (`psychoscript/effect`, npm `0.22.0`, MIT, `peerDependencies: { effect: "^4.1.0" }`, Bun `>= 1.4`). Removing the WASM runtime gives Kitman native Effect interruption and Effect-returning host functions.

- **Module loading stays in place.** `psychoscript` has no filesystem loader and forbids `export`. Kitman keeps `loadModules`, `Bun.Transpiler` (`macro: false`, see [`transpile.ts`](../../packages/sdk/src/repository/transpile.ts)), and in-memory `acorn` strict-mode closure linking.
- **Explicit resource trade-off.** `psychoscript` provides no separate WASM heap-byte cap. Evaluation stays bounded through `limits.timeoutMs`, `limits.maxOutputBytes`, `limits.maxValueDepth`, and fixed string, array, and promise caps. Host processes call `Runtime.warmup` once per process.
- **Plain-JSON intermediate representation (IR).** The generator runs synchronously inside `psychoscript` and compiles to the same plain-JSON `RepositoryProfile` IR (`provides`, `needs`, `prepare`, `env`, `vars`, `directory`, and normalized `inherit()` output). Runner, API, and Web consume that IR without changes to their service contracts.

### Single canonical authoring API

The dynamic generator API is the single canonical authoring syntax for services, docs, and `kitman init`:

- `defineRepository(function* () { ... })` declares a repository configuration.
- `stack(function* () { ... })` defines reusable service bundles.
- Typed `ServiceRef` handles returned by `yield* postgres(...)`, `yield* compose(...)`, `yield* process(...)`, and `yield* inherit(...)` expose typed fields (for example, `db.url`, `db.host`, `db.port`, and declared `provides` keys) and infer `needs` automatically when read.

Kitman has **no** static-object `${services.db.url}` string-interpolation parser and **no** dual-syntax service schema.

Plain-object `defineRepository({ ... })` remains only as a minimal backwards-compatibility shim for existing configs and legacy `sandbox.services: [{ kind: 'postgres', checks: [...] }]` fixtures. All new service capabilities are exposed exclusively through the dynamic generator API.

The following diagram shows how a dynamic repository config compiles to the plain-JSON IR and executes on each backend:

```mermaid
flowchart LR
  Config["kitman.config.ts (generator)"] --> Loader["loadModules + Bun.Transpiler + acorn"]
  Loader --> Eval["psychoscript/effect"]
  Eval --> IR["Plain-JSON RepositoryProfile IR"]
  IR --> Host["vm / local: ServiceExecutor"]
  IR --> Sandbox["srt / docker: prepareRunner"]
```

The following example illustrates the canonical generator API with a reusable stack, managed PostgreSQL, a Compose service, a checkout process, and a check that reads typed `ServiceRef` handles (type imports omitted for brevity):

```ts
import { compose, defineRepository, inherit, postgres, process, stack } from '@kitman-sh/sdk/repository'

const appStack = stack(function* () {
  const db = yield* postgres(18, {
    extensions: ['vector', 'pgcrypto', 'uuid-ossp'],
    provides: { DATABASE_URL: '{url}', PGHOST: '{host}', PGPORT: '{port}' },
    prepare: 'bun run db:migrate'
  })

  const search = yield* compose('search', {
    file: 'compose.yaml',
    vars: { SEARCH_PORT: '7700' },
    provides: { SEARCH_URL: 'http://{host}:{port:7700}' }
  })

  const api = yield* process({
    command: 'bun run apps/api/server.ts',
    directory: 'apps/api',
    port: 3000,
    env: {
      DATABASE_URL: db.url,
      SEARCH_URL: search.provides.SEARCH_URL
    },
    ready: { http: 'http://{host}:{port}/health' },
    provides: { API_URL: 'http://{host}:{port}' }
  })

  return { db, search, api }
})

export default defineRepository(function* () {
  const base = yield* inherit('../../kitman.config.ts')
  const { api } = yield* appStack()

  return {
    ...base,
    checks: {
      ...base.checks,
      integration: {
        command: 'bun test integration',
        needs: [api]
      }
    }
  }
})
```

### Runtime constraints from `KIT-1762`

Every implementation of this ADR must satisfy the five constraints verified in [`docs/research/environments/services.md`](../research/environments/services.md):

1. **PostgreSQL `tmpfs` mount and durability.** PostgreSQL 16 mounts `tmpfs` at `/var/lib/postgresql/data`. PostgreSQL 18 must mount `tmpfs` at `/var/lib/postgresql` (the PG16 path exits `1`; `/var/lib/postgresql/18/docker` leaves a stray `ext4` anonymous volume). Running `docker stop` followed by `docker start` wipes `tmpfs` and re-runs `initdb` on both versions.
2. **Digest pinning, `.env` isolation, and Compose flags.** Docker `29.10.2` replaces multi-arch manifest list digests with single-arch image ID `.RepoDigests` on `docker load`, so production pulls must go through Kitman's Egress interceptor (offline preloads must record loaded `.RepoDigests`). Calling `env -i` alone still loads `.env` files, so `--env-file /dev/null` is mandatory. In Docker Compose `v5.8.1`, `--progress` is a global flag placed before the subcommand.
3. **Detached processes, `/proc` inspection, and port forwarding.** Launch detached processes with `setsid` and terminate by process group (`kill -TERM -<pgid>`). The minimal guest image lacks `ps`, `free`, `nc`, and `bun`, so inspect processes via `/proc/<pid>/stat` and `KITMAN_WORK_UNIT` in `/proc/<pid>/environ`. `PUT /api/v1/machines/{name}/ports` replaces the entire port array and reaches `0.0.0.0` or `eth0` listeners only (`127.0.0.1`-only listeners return TCP RST). Host port collisions return HTTP `409 PORT_IN_USE`. Compose bridge containers must join a shared Docker network or use `--network host` to reach managed PostgreSQL.
4. **Pause/resume and live checkpoint/restore.** Pause (`12.2 s`) and resume (`2.1 s`) preserve active services, and guest clock drift (`-15 s` observed) is handled by `date -s` in [`engine-http.ts`](../../packages/agent-runtime/src/environment/engine-http.ts). Live checkpoint (`23.8 s`, `2.1 GiB`) succeeds with active `virtiofs` mounts. `POST /machines` with both `from` and `ports` returns HTTP `400`, so restore without `ports`, remap host ports with `PUT /ports`, and then call `POST /start`. Detach temporary live `virtiofs` mounts before taking persistent snapshots.
5. **Non-VM backend scope.** `srt` and `docker` backends are PostgreSQL-only ([`check-postgres-container.ts`](../../packages/agent-runtime/src/check-postgres-container.ts), [`check-postgres.ts`](../../packages/agent-runtime/src/check-postgres.ts), and rootless DinD in [`check-docker.ts`](../../packages/agent-runtime/src/check-docker.ts)). [`environment-snapshots.ts`](../../packages/agent-runtime/src/environment-snapshots.ts) persists only `RunningPostgres`.

### Service kind contracts

#### `postgres(version, options?)`

- **`version` (required):** `16 | 18`. There is no default major version.
- **Pinned images and `tmpfs` data paths:**

| Major | Pinned image digest                                                                                    | Source                                                                                        | `tmpfs` target             |
| ----- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- | -------------------------- |
| `16`  | `pgvector/pgvector:0.8.7-pg16@sha256:7b822b0aac60967beb1ea5e576b8602c94c300a157d187f385ae3e0da199b90a` | [`check-postgres-container.ts`](../../packages/agent-runtime/src/check-postgres-container.ts) | `/var/lib/postgresql/data` |
| `18`  | `pgvector/pgvector:0.8.7-pg18@sha256:2358fcba361ed2233a5ed81b5fe4ca779ccb304120ce531a3bf51c0ed7e2bc11` | [`docker-compose.yml`](../../docker-compose.yml)                                              | `/var/lib/postgresql`      |

<!-- prettier-ignore -->
> [!NOTE]
> [`docs/research/environments/services.md`](../research/environments/services.md) tested PG18 digest `sha256:38681dc6eaf55308e2a4c6de392d131652dcfac70e1263e35cd9b5ea3fe39782` (loaded as image ID `sha256:5fac833fecf6fb3a64af0b0b294fb82bdf14cd9045142ef25c8b634dea1724a0` under `docker load`). This ADR pins the PG18 digest from [`docker-compose.yml`](../../docker-compose.yml) so development and service environments stay aligned.

- **Allowlisted extensions:** `vector`, `pgcrypto`, `uuid-ossp`, `pg_trgm`, `citext`, and `hstore`. Extensions are created in both `kitman` and `template1` before handoff to a non-superuser role.
- **`prepare`:** Optional command hook following the `prepare` contract below.
- **`provides` authoring and normalization:**
  - Omitted: normalizes to `{ DATABASE_URL: '{url}' }`.
  - Non-empty string shorthand (for example, `'POSTGRES_URL'`): normalizes to `{ [name]: '{url}' }`.
  - `Record<string, string>`: kept as written.

#### `compose(service, options?)`

- **`service` (required):** Service name inside the Compose file.
- **`file` (optional):** Path to one Compose file; defaults to `compose.yaml`. Multi-file `-f` overlays are rejected.
- **`vars` (optional):** `Record<string, string>` passed explicitly to Compose under `env -i` with `--env-file /dev/null`.
- **`prepare` (optional):** Command hook following the `prepare` contract below.
- **`provides` (optional):** `Record<string, string>`; defaults to `{}`.
- **Clean-env execution:** Always invoke Compose as `env -i <explicit vars> docker compose --env-file /dev/null ...`. Place `--progress` before the subcommand. Run `compose down` when a port bind fails so failed `Created` containers are not left behind, and handle ephemeral port `0` remapping.
- **Compose `vars` Secret rule:** A shared `@kitman/core` helper must reject `vars` and mark the configuration snapshot-ineligible if any of the following holds:
  1. A `vars` key equals a declared check `secrets` name.
  2. A `vars` value contains `secret://`.
  3. A `vars` value contains a declared check `secrets` name as a standalone identifier token.

#### `process(options)`

- **`command` (required):** Command line launched detached via `setsid` and terminated by `kill -TERM -<pgid>`.
- **`directory` (optional):** Working directory. If omitted, it defaults to the consumer config directory. If explicitly set, it anchors to the declaring config directory for own and relative configs, and resolves relative to the consumer config directory for fetched configs.
- **`needs` (optional):** Explicit direct dependencies (in addition to dependencies inferred from `ServiceRef` reads).
- **`env` (optional):** `Record<string, string>` environment variables for the process.
- **`port` (optional):** Port allocated for the process; exposed as `PORT` when set. Listeners forwarded across the VM boundary must bind `0.0.0.0` (or `eth0`).
- **`ready` (optional):** Readiness probe supporting HTTP, TCP, command, or worker modes.
- **`prepare` (optional):** Command hook following the `prepare` contract below.
- **`provides` (optional):** `Record<string, string>`; defaults to `{}`.

### `provides` normalization and runtime placeholder tokens

All three service kinds normalize `provides` to `Record<string, string>` in the plain-JSON IR.

Placeholder tokens are resolved at runtime after hosts, ports, and credentials are allocated. They are distinct from authoring-time cross-service references:

- **Allowed runtime tokens:** `{host}`, `{port}`, `{port:N}`, PostgreSQL credentials (`{url}`, `{user}`, `{password}`, `{database}`), and `{vars.NAME}`.
- **Direct-needs tokens in IR:** When a generator reads a property from a `ServiceRef` handle (such as `db.url`), the SDK records the direct dependency in `needs` and emits `{service.NAME}` in the plain-JSON IR. Authors do not write `${services.db.url}` strings.

### `prepare` contract

The `prepare` contract is mirrored in `runtime-services-engine`:

- **`cwd`:** Consumer config directory for `postgres()` and `compose()` (whether own, relative, or fetched). Resolved `directory` (defaulting to the consumer config directory) for `process()`.
- **`env` composition order:** Base environment, then direct `needs` `provides`, then own `env` (`process`) or `vars` (`compose`), then `PORT` (`process` when set), then own resolved `provides`.
- **Timeout:** Default is `120s` (`120000 ms`) with an optional override. On expiry, Kitman kills the process group and fails readiness.
- **Execution target:**
  - Under `vm` and `local` checks, Kitman runs `prepare` via `ServiceExecutor`.
  - Under `srt-linux`, `srt-darwin`, and `docker` checks (on both Runner and local queue), Kitman **must** run `prepare` through the check's sandboxed runner (`prepareRunner`) with sandbox env, network policy, and the `ServiceEndpointResolver`-resolved endpoint. Kitman never runs `prepare` on the Runner host.

### Layering with and without `inherit()`

- **Without `inherit()`:** Entries replace wholesale. Setting a key or service to `false` removes it.
- **With `inherit()`:** Kitman normalizes the base `provides` value to `Record<string, string>` first. A `postgres()` string shorthand replaces wholesale (scalar replace). A `Record<string, string>` merges key-by-key, and `false` deletes individual keys. Lists union. Scalars replace.

### CLI, state directory, and backend matrix

#### CLI commands

Kitman adds seven `kitman services` subcommands:

- `kitman services up [names...] [--fresh]`
- `kitman services down [names...]`
- `kitman services status [--json]`
- `kitman services env [names...] [--shell | --json]`
- `kitman services reset [names...]`
- `kitman services logs <name> [-f | --follow] [--tail <n>]`
- `kitman services doctor [--json]` (read-only diagnostics)

In addition:

- `kitman with` runs an arbitrary command with the needed services started and their resolved `provides` injected.
- `kitman verify run` reuses running services by default and accepts `--fresh` to recreate them.

#### Local state directory

Local service state lives under XDG state directories keyed by `sha256(realpath(checkoutRoot))`. The state directory uses mode `0700`. `state.json` and log files use mode `0600`.

#### Backend matrix

| Backend      | `postgres` | `compose`       | `process`       | `prepare` execution                         |
| ------------ | ---------- | --------------- | --------------- | ------------------------------------------- |
| `vm`         | Supported  | Supported       | Supported       | `ServiceExecutor` (inside VM)               |
| `local`      | Supported  | Supported       | Supported       | `ServiceExecutor` (host checkout)           |
| `srt-linux`  | Supported  | Refused by name | Refused by name | `prepareRunner` + `ServiceEndpointResolver` |
| `srt-darwin` | Supported  | Refused by name | Refused by name | `prepareRunner` + `ServiceEndpointResolver` |
| `docker`     | Supported  | Refused by name | Refused by name | `prepareRunner` + `ServiceEndpointResolver` |

On `srt-linux`, `srt-darwin`, and `docker`, configurations that require `compose` or `process` fail loudly and name the refused service.

### Phased rollout

1. Introduce `psychoscript/effect`, the dynamic generator API, and the plain-JSON IR extensions while keeping the plain-object `defineRepository({ ... })` shim, `sandbox.services`, and `commands.start` intact.
2. Ship the `runtime-services-engine` implementation, `ServiceExecutor`, `prepareRunner` sandboxing, and the seven `kitman services` subcommands plus `kitman with` and `kitman verify run --fresh`.
3. Migrate repositories and docs to the dynamic generator API and remove legacy `sandbox.services` in the planned `remove-legacy-sandbox-services` task.

## Consequences

- Repositories can declare PostgreSQL 16 or 18 with allowlisted extensions, Compose stacks, and detached process services in one typed config that compiles to plain JSON.
- Switching to `psychoscript` removes the QuickJS WASM dependency and unlocks native Effect interruption, at the cost of no separate WASM heap-byte cap.
- `srt` and `docker` backends continue to run PostgreSQL-only checks without losing isolation or running `prepare` on the host.
- Restoring VM checkpoints with services requires the two-step `PUT /ports` remap before `POST /start`, and persistent snapshots must detach live `virtiofs` mounts first.
- All new documentation and `kitman init` templates target the dynamic generator API exclusively.

## Rejected alternatives

- **Custom container DSL.** Duplicates Docker Compose semantics for builds, healthchecks, volumes, and networks.
- **Multi-file Compose `-f` overlays.** Obscures which file owns each container key and complicates clean-env reproducibility.
- **Implicit PostgreSQL major version.** Silently breaks repositories when the default major advances from 16 to 18, especially given the `tmpfs` mount path break.
- **Transitive `provides` env injection.** Leaks unrelated credentials and ports into consumers that do not declare a direct need.
- **Secret-bearing Compose `vars`.** Risks persisting Secrets inside VM snapshots and container metadata.
- **Host-side `prepare` for `srt`/`docker` checks.** Bypasses the check sandbox's environment and network policy and exposes the Runner host.
- **Static-object `${services.db.url}` string-interpolation DSL.** Requires a custom expression parser and maintains two authoring syntaxes alongside the dynamic generator.
- **Keeping QuickJS WASM alongside `psychoscript`.** Doubles sandbox maintenance and prevents unified Effect-native host calls.

## Out of scope

- Implementing SDK, runtime, verification, or CLI code.
- Modifying the root `kitman.config.ts`.
- Adding built-in batteries beyond `postgres()`.
