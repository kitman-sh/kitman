import { BunServices } from '@effect/platform-bun'
import { afterAll, describe, expect, it } from '@effect/vitest'
import {
  agentStepExecutor,
  captureCache,
  captureExecutor,
  programProcessExecutor,
  rpcApproveBaseline,
  rpcApprovedSurface,
  rpcCheckBaseline,
  rpcSurfacePrepareSecrets,
  runCommand,
  stepSurfaces,
  type AgentStepRun
} from '@kitman/agent-runtime'
import { settleCheckout } from '@kitman/agent-runtime/checkout-git'
import { readSurfaces } from '@kitman/agent-runtime/repository-profile'
import { surfaceRepository } from '@kitman/agent-runtime/surface.test-support'
import {
  defaultRunFileLimits,
  EventServiceLive,
  ExternalEffectLedgerLive,
  ForgeWrites,
  HostEffectsLive,
  KitmanDbLive,
  makeLocalObjectStorage,
  makeWorkspaceStorage,
  NetworkHostStoreLive,
  NeverBlockedHosts,
  ObjectStorage,
  ProgramEventsLive,
  ProgramRunStore,
  ProgramRunStoreLive,
  ReleaseHistories,
  type ProgramLease,
  runFileStoreLayer,
  RunServiceLive,
  ScheduleDispatcherLive,
  ScheduleHost,
  ScheduleHostLive,
  secretKeyringFrom,
  SecretStore,
  SecretStoreLive,
  TranscriptStoreLive,
  WorkspaceStorage
} from '@kitman/application'
import { deployedLoop } from '@kitman/application/deployed-loop'
import { newTestKey } from '@kitman/application/secret-keyring-fixture'
import {
  canonicalSha256,
  createId,
  DescribedSurfaces,
  journalSuccess,
  RunJournal,
  surfaceDefinitionDigest,
  type AgentStepWorkUnit,
  type CaptureWorkUnit,
  type OrchestrationWorkUnit,
  type RunnerCapabilities,
  type SurfaceDefinition,
  type SurfaceRef
} from '@kitman/core'
import { Compression } from '@kitman/core/compression'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { TestFailure } from '@kitman/core/test-failure'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  members,
  organizations,
  repoBindings,
  runFiles,
  runnerReplicas,
  runners,
  runs,
  scheduleVersions,
  stepAttempts,
  teams,
  users,
  workUnits
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { RunnerHeaders, RunnerRpcError, RunnerRpcProtocolVersion, RunnerRpcs } from '@kitman/live/rpc/runner'
import { Notifications } from '@kitman/tasks/application'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { eq, sql } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import { RpcClient, RpcTest } from 'effect/rpc'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a real server a capture hook's own process fetches
import { createServer } from 'node:http'
import { type AgentBindings, AgentBindingsLive } from '../auth/agent-actor'
import { BetterAuthService } from '../auth/auth'
import { Db, DbLive } from '../infra/db'
import { silentNotifications } from '../notifications.test-support'
import { ContextPackService } from '../services/context-pack.service'
import { ForgeConnectionService } from '../services/forge-connection.service'
import { createLiveEventFanoutRuntime, LiveEventFanoutService } from '../services/live-event-fanout.service'
import { LiveEventServiceLive } from '../services/live-event.service'
import { RunnerService, RunnerServiceLive } from '../services/runner.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { runnerRpcLayer } from './runner-rpc'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `surface-secrets-${process.pid}-${wallClockMillis()}-${createId()}`

/** Values found nowhere else, so any copy of one is a leak. */
const valueOf = (whose: string) => `${whose}-${digestSha256(`${id}:${whose}`, 'hex')}`

const teamValue = valueOf('team')

const workspaceValue = valueOf('workspace')

const extraValue = valueOf('extra')

const unboundValue = valueOf('unbound')

const allValues = [teamValue, workspaceValue, extraValue, unboundValue]

const capabilities: RunnerCapabilities = {
  harnesses: ['pi'],
  defaultHarness: 'pi',
  configWriters: [],
  sandboxBackends: ['host'],
  deliveryTools: [],
  bun: { available: true },
  secretProviderTypes: [],
  resourceLimits: { ioConcurrency: 2, computeConcurrency: 2, maxRunSeconds: 3_600 },
  profile: true,
  isolate: true,
  surfaces: true,
  capture: true
}

const git = (directory: string, ...args: string[]) =>
  Effect.map(
    runCommand('git', [
      '-C',
      directory,
      '-c',
      'user.name=Kitman',
      '-c',
      'user.email=kitman@example.test',
      '-c',
      'commit.gpgsign=false',
      ...args
    ]),
    output => output.trim()
  )

const serve = `Bun.serve({ port: Number(process.env.PORT), fetch: () => new Response('ok') })
`

/** Writes one PNG for each target, which its locator can have it leave out, or tell the address the commit it runs at. */
const shoot = `const { address, outDir, targets, variant } = JSON.parse(await Bun.stdin.text())
const captures = await Promise.all(
  targets.map(async ({ id, locator }) => {
    if (locator.absent) return { target: id, variant, status: 'missing', cause: 'not_found' }
    if (locator.tellsCommit) await fetch(address + (await Bun.$\`git rev-parse HEAD\`.text()).trim())
    await Bun.write(outDir + '/' + id + '.png', new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]))
    return { target: id, variant, status: 'captured', file: id + '.png', mediaType: 'image/png' }
  })
)
console.log(JSON.stringify({ captures, problems: [] }))
`

const prepared = `env > "$KITMAN_SURFACE_STATE/prepare-env"
echo '{"problems":[]}'
`

/** A `web` Surface whose hooks each keep the environment they ran with, and whose prepare names `secrets`. */
const profile = (secrets: readonly string[]) => `{
  surfaces: {
    web: {
      up: { command: 'env > "$KITMAN_SURFACE_STATE/up-env"; exec bun serve.ts' },
      ports: ['PORT'],
      address: 'http://localhost:$PORT/',
      ready: { command: 'env > "$KITMAN_SURFACE_STATE/ready-env"; curl -sf "$KITMAN_SURFACE_ADDRESS" > /dev/null && echo \\'{"ready":true}\\'' },
      prepare: { command: 'sh prepare.sh', secrets: ${encodeUnknownJsonStringSync(secrets)} },
      capture: { command: 'bun shoot.ts' },
      paths: ['serve.ts']
    }
  }
}`

/** A forge whose `main` approves `secrets`, and whose branch `change` has prepare name EXTRA_TOKEN too. */
const forgeRepository = (secrets: readonly string[], prepare: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const seed = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-secrets-seed-' })
    const origin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-secrets-origin-' })

    yield* git(seed, 'init', '--quiet', '--initial-branch', 'main')
    yield* settleCheckout(seed)
    yield* surfaceRepository(seed, profile(secrets), { 'serve.ts': serve, 'shoot.ts': shoot, 'prepare.sh': prepare })
    yield* git(seed, 'add', '--all', '--force')
    yield* git(seed, 'commit', '--quiet', '-m', 'base')

    const read = yield* readSurfaces(seed)
    const definition = read.surfaces[0]?.definition

    if (definition === undefined) return yield* new TestFailure({ message: 'the repository declares no Surface' })

    const config = yield* fs.readFileString(`${seed}/kitman.config.ts`)
    const names = encodeUnknownJsonStringSync(secrets)

    yield* git(seed, 'checkout', '--quiet', '-b', 'change')
    yield* fs.writeFileString(
      `${seed}/kitman.config.ts`,
      config.replace(names, encodeUnknownJsonStringSync([...secrets, 'EXTRA_TOKEN']))
    )
    yield* git(seed, 'commit', '--quiet', '--all', '-m', 'change')

    const head = yield* git(seed, 'rev-parse', 'HEAD')
    const [declaredAtHead] = (yield* readSurfaces(seed)).surfaces

    expect(declaredAtHead?.definition.secrets).toEqual([...secrets, 'EXTRA_TOKEN'])

    yield* git(seed, 'checkout', '--quiet', 'main')
    yield* runCommand('git', ['clone', '--quiet', '--bare', seed, origin])

    return { origin, read, definition, definitionDigest: surfaceDefinitionDigest(definition), head }
  })

/** A Loop's bundle that keeps its process's environment and Work Unit at `file`, and ends. */
const observing = (file: string) => `await Bun.write(
  ${encodeUnknownJsonStringSync(file)},
  JSON.stringify({ environment: process.env, workUnit: await Bun.stdin.text() })
)
`

const leaseOf = (work: AgentStepWorkUnit | CaptureWorkUnit | OrchestrationWorkUnit) => {
  const { leaseExpiresAt: _expires, lastHeartbeatAt: _heartbeat, ...held } = work.lease

  return { held, lease: { workUnitId: work.id, ...held } satisfies ProgramLease }
}

const decodeObserved = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ workUnit: Schema.String })))

const decodeJournal = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ journal: RunJournal })))

const decodeDescribed = Schema.decodeUnknownEffect(Schema.Struct({ value: DescribedSurfaces }))

const decodeListening = Schema.decodeUnknownEffect(Schema.Struct({ port: Schema.Int }))

/** A deployed page on this machine, and the paths it was asked for. */
const deployedPage = Effect.gen(function* () {
  const visited: string[] = []

  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      createServer((request, response) => {
        visited.push(request.url ?? '')
        response.end('deployed')
      })
    ),
    listening => Effect.sync(() => void listening.close())
  )

  yield* Effect.callback<void>(resume => void server.listen(0, '127.0.0.1', () => resume(Effect.void)))
  const { port } = yield* decodeListening(server.address())

  return { url: `http://127.0.0.1:${port}/`, visited }
})

const isRunnerRpcError = Schema.is(RunnerRpcError)

contract("a Surface's prepare Secrets against Postgres", () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const kitmanDb = KitmanDbLive.pipe(Layer.provide(client))
  const db = DbLive.pipe(Layer.provide(client))
  const database = Layer.merge(kitmanDb, TasksLive.pipe(Layer.provide(client)))

  const secrets = SecretStoreLive.pipe(
    Layer.provide(Layer.merge(database, secretKeyringFrom(Redacted.make(newTestKey))))
  )

  const withSecrets = Layer.merge(database, secrets)
  const programs = ProgramRunStoreLive.pipe(Layer.provide(withSecrets))
  const runService = RunServiceLive.pipe(Layer.provide(withSecrets))

  const workspaceAccess = Layer.succeed(
    WorkspaceAccessService,
    WorkspaceAccessService.of({ requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'owner' as const }) })
  )

  const fanout = Layer.effect(
    LiveEventFanoutService,
    Effect.acquireRelease(
      createLiveEventFanoutRuntime({ connectionString: testPostgresUrl ?? 'postgres://unused' }),
      runtime => runtime.dispose()
    ).pipe(Effect.map(runtime => LiveEventFanoutService.of(runtime)))
  )

  const storage = Layer.effect(ObjectStorage)(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      return makeLocalObjectStorage(fs, yield* Path.Path, {
        baseUrl: 'http://storage.localhost:3999',
        rootDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-surface-secrets-' }),
        maxBytes: defaultRunFileLimits.maxFileBytes
      })
    })
  ).pipe(Layer.provide(BunServices.layer))

  /** The bare repository each RepoBinding's forge serves, by its owner. */
  const origins = new Map<string, string>()

  const inOrigin = (owner: string, ...args: string[]) =>
    git(origins.get(owner) ?? '', ...args).pipe(Effect.provide(BunServices.layer))

  // SAFETY: test double; judging a Surface reference reads only the target branch's head and its history.
  const forge = Layer.succeed(ForgeWrites, {
    changeRequests: ({ owner }: { readonly owner: string }) =>
      Effect.succeed({
        branchHead: ({ branch }: { readonly branch: string }) =>
          inOrigin(owner, 'rev-parse', `refs/heads/${branch}`).pipe(Effect.orElseSucceed(() => null)),
        contains: ({ revision, ancestor }: { readonly revision: string; readonly ancestor: string }) =>
          inOrigin(owner, 'merge-base', '--is-ancestor', ancestor, revision).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false)
          )
      })
  } as never)

  const events = EventServiceLive.pipe(
    Layer.provide(Layer.merge(ProgramEventsLive.pipe(Layer.provide(database)), database))
  )

  const schedules = ScheduleHostLive.pipe(
    Layer.provide(Layer.mergeAll(database, ScheduleDispatcherLive.pipe(Layer.provide(database)), events))
  )

  const hostEffects = HostEffectsLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        programs,
        ExternalEffectLedgerLive.pipe(Layer.provide(database)),
        forge,
        database,
        Layer.succeed(ReleaseHistories)({
          of: () => Effect.fail(new TestFailure({ message: 'No history is read here' }))
        }),
        events
      )
    )
  )

  const runnerService = RunnerServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        db,
        workspaceAccess,
        runService,
        programs,
        LiveEventServiceLive.pipe(Layer.provide(Layer.mergeAll(db, workspaceAccess, fanout))),
        fanout,
        // SAFETY: test double; no Work Unit here generates a ContextPack.
        Layer.succeed(ContextPackService, ContextPackService.of({} as never)),
        storage,
        runFileStoreLayer(defaultRunFileLimits).pipe(
          Layer.provide(
            Layer.mergeAll(kitmanDb, storage, Layer.succeed(WorkspaceStorage)(makeWorkspaceStorage(1024 ** 3)))
          )
        ),
        secrets,
        NetworkHostStoreLive.pipe(
          Layer.provide(Layer.merge(kitmanDb, Layer.succeed(NeverBlockedHosts, { kitman: [], modelsOf: () => [] })))
        ),
        TranscriptStoreLive.pipe(Layer.provide(withSecrets)),
        // SAFETY: test double; the repositories here are on disk and need no git credential.
        Layer.succeed(ForgeConnectionService, {
          access: () => Effect.succeed({ token: 'issued-token', scopes: undefined })
        } as never),
        Layer.succeed(Notifications, silentNotifications),
        hostEffects,
        ConfigProvider.layer(ConfigProvider.fromUnknown({ KITMAN_VERSION: '1.1.0', NODE_ENV: 'test' }))
      )
    )
  )

  const auth = {
    api: {
      getAgentSession: ({ headers }: { readonly headers: Headers }) => {
        const [, agentId] = headers.get('authorization')?.split('Bearer agent:') ?? []

        return Promise.resolve(agentId === undefined ? null : { agent: { id: agentId, mode: 'autonomous' } })
      }
    }
  }

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      db,
      kitmanDb,
      secrets,
      programs,
      schedules,
      storage,
      runnerService,
      AgentBindingsLive.pipe(Layer.provide(db)),
      // SAFETY: test double; only getAgentSession is called for an agent bearer.
      Layer.succeed(BetterAuthService, { auth } as never)
    )
  )

  afterAll(() => runtime.dispose())

  const inRuntime = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      | AgentBindings
      | BetterAuthService
      | Db
      | Layer.Success<typeof kitmanDb>
      | ObjectStorage
      | ProgramRunStore
      | RunnerService
      | ScheduleHost
      | SecretStore
    >
  ) => Effect.promise(() => runtime.runPromise(effect))

  /** A Workspace with a Team, a Runner that brings Surfaces up, a repository at `origin` and the Secrets. */
  const seeded = (name: string, origin: string, shared: boolean) =>
    Effect.gen(function* () {
      const database = yield* Db
      const store = yield* SecretStore
      const now = toDate(wallClockMillis())
      const key = `${id}-${name}`
      const workspaceId = `${key}-workspace`
      const teamId = `${key}-team`
      const userId = `${key}-user`
      const runnerId = `${key}-runner`
      const agentId = `${key}-agent`
      const replicaId = `${key}-replica`
      const repoBindingId = `${key}-repo`
      const stamps = { createdAt: now, updatedAt: now }

      origins.set(key, origin)

      yield* database.insert(organizations).values({ id: workspaceId, name: key, slug: workspaceId, createdAt: now })
      yield* database.insert(teams).values({ id: teamId, organizationId: workspaceId, name: teamId, ...stamps })
      yield* database.insert(users).values({ id: userId, name: key, email: `${key}@example.com` })
      yield* database
        .insert(members)
        .values({ id: `${key}-member`, organizationId: workspaceId, userId, role: 'owner', createdAt: now })
      yield* database.insert(agentHosts).values({ id: `${key}-host`, ...stamps })
      yield* database.insert(agents).values({
        id: agentId,
        name: 'runner',
        hostId: `${key}-host`,
        mode: 'autonomous',
        publicKey: '{}',
        ...stamps
      })
      yield* database.insert(runners).values({
        id: runnerId,
        workspaceId,
        agentIdentityId: agentId,
        scopeKind: shared ? 'workspace' : 'personal',
        ownerUserId: shared ? null : userId,
        teamAccessMode: 'all',
        name: key,
        status: 'active',
        capabilitiesJson: capabilities,
        lastHeartbeatAt: now,
        credentialProvisionedAt: now,
        ...stamps
      })
      yield* database.insert(runnerReplicas).values({
        id: replicaId,
        workspaceId,
        runnerId,
        name: 'replica-1',
        status: 'active',
        healthStatus: 'healthy',
        drainState: 'accepting',
        capacityJson: { ioConcurrency: 2, computeConcurrency: 2 },
        lastHeartbeatAt: now,
        ...stamps
      })
      yield* database.insert(repoBindings).values({
        id: repoBindingId,
        workspaceId,
        teamId,
        provider: 'gitlab',
        host: 'gitlab.com',
        owner: key,
        name: 'platform',
        repositoryUrl: origin,
        defaultTargetBranch: 'main',
        ...stamps
      })

      const actor = { actorType: 'human', actorId: userId, workspaceRole: 'owner' } as const

      for (const secret of [
        { name: 'QA_PASSWORD', value: workspaceValue, hosts: ['localhost'] },
        { teamId, name: 'QA_PASSWORD', value: teamValue, hosts: ['localhost'] },
        { teamId, name: 'EXTRA_TOKEN', value: extraValue, hosts: ['localhost'] },
        { teamId, name: 'UNBOUND_TOKEN', value: unboundValue }
      ])
        yield* store.set({ ...secret, workspaceId, value: Redacted.make(secret.value), actor })

      return { workspaceId, teamId, userId, runnerId, agentId, replicaId, repoBindingId }
    })

  /** The Run that a Schedule of the `looker` Loop starts at its time, for no Task. */
  const firedBySchedule = (runner: Effect.Success<ReturnType<typeof seeded>>) =>
    Effect.gen(function* () {
      const database = yield* Db
      const { workspaceId, teamId, repoBindingId, userId } = runner
      const now = '2026-07-12T10:01:00.000Z'
      const publishedAt = toDate('2026-07-12T09:00:00.000Z')

      yield* database.insert(scheduleVersions).values({
        id: `${workspaceId}-schedule-1`,
        scheduleId: `${workspaceId}-schedule`,
        workspaceId,
        teamId,
        repoBindingId,
        loopId: 'looker',
        version: 1,
        status: 'published',
        timezone: 'UTC',
        ruleJson: { frequency: 'daily', hour: 10, minute: 0 },
        misfirePolicy: 'fire_once',
        overlapPolicy: 'skip',
        maxCatchUp: 5,
        misfireGraceSeconds: 300,
        inputJson: {},
        definitionDigest: canonicalSha256({ workspaceId, kind: 'patrol' }),
        createdByActorType: 'human',
        createdByActorId: userId,
        createdAt: publishedAt,
        publishedAt
      })
      yield* (yield* ScheduleHost).tick({ now, receivedAt: now, workspaceId })

      const [run] = yield* database
        .select({ id: runs.id, taskId: runs.taskId })
        .from(runs)
        .where(eq(runs.workspaceId, workspaceId))

      if (run === undefined) return yield* new TestFailure({ message: 'the Schedule started no Run' })

      return run
    })

  /**
   * A Run whose program read the Surfaces at `main` and gave its agent Step `web` at the head of `change`, up to the
   * Runner's claim of that Step.
   */
  const looking = (
    name: string,
    options: {
      readonly secrets: readonly string[]
      readonly prepare?: string
      readonly shared?: boolean
      readonly scheduled?: boolean
    }
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const { origin, read, definition, definitionDigest, head } = yield* forgeRepository(
        options.secrets,
        options.prepare ?? prepared
      )

      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-secrets-loop-' })
      const runner = yield* inRuntime(seeded(name, origin, options.shared === true))

      const loop = { observed: `${directory}/observed.json`, bundle: `${directory}/loop.js` }

      yield* fs.writeFileString(loop.bundle, observing(loop.observed))

      const context = yield* Effect.promise(() =>
        runtime.runPromise(Effect.context<AgentBindings | BetterAuthService | RunnerService>())
      )

      const { layer } = yield* runnerRpcLayer.pipe(Effect.provideContext(context))
      const rpc = yield* RpcTest.makeClient(RunnerRpcs).pipe(Effect.provide(layer))

      const as = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        RpcClient.withHeaders(effect, {
          authorization: `Bearer agent:${runner.agentId}`,
          [RunnerHeaders.runnerId]: runner.runnerId,
          [RunnerHeaders.protocolVersion]: String(RunnerRpcProtocolVersion)
        })

      const run = yield* inRuntime(
        Effect.gen(function* () {
          yield* deployedLoop({
            workspaceId: runner.workspaceId,
            digest: digestSha256(`${runner.workspaceId}:loop`, 'hex'),
            loopSlug: 'looker',
            manifest: { id: 'looker', capabilities: ['agent_work', 'verify', 'surfaces'], checkout: 'read' },
            bundle: 'fixture',
            deployedForUserId: runner.userId
          })

          if (options.scheduled === true) return yield* firedBySchedule(runner)

          return yield* (yield* ProgramRunStore).admit({
            workspaceId: runner.workspaceId,
            teamId: runner.teamId,
            loop: 'looker',
            input: {},
            actor: { actorType: 'human', actorId: runner.userId },
            requestedByUserId: runner.userId
          })
        })
      )

      const claim = Effect.gen(function* () {
        const { workUnit } = yield* as(
          rpc.Claim({
            runnerReplicaId: runner.replicaId,
            pool: 'io',
            capacitySlot: 'slot-1',
            idempotencyKey: createId(),
            leaseDurationSeconds: 120
          })
        )

        if (workUnit?.runId !== run.id) return yield* new TestFailure({ message: 'the Run has no work to claim' })

        return workUnit
      })

      const claimProgram = Effect.gen(function* () {
        const work = yield* claim

        if (work.kind !== 'orchestration') return yield* new TestFailure({ message: `claimed a ${work.kind}` })

        return work
      })

      const inStore = <A, E>(use: (store: ProgramRunStore['Service']) => Effect.Effect<A, E>) =>
        inRuntime(Effect.flatMap(ProgramRunStore, use))

      const reading = leaseOf(yield* claimProgram).lease

      yield* inStore(store =>
        Effect.andThen(
          store.startVerification(reading, {
            step: 'surfaces',
            deferredName: 'surfaces/surfaces',
            surfaces: { kind: 'describe' }
          }),
          store.suspend(reading)
        )
      )

      const describe = yield* claim

      if (describe.kind !== 'verification') return yield* new TestFailure({ message: `claimed a ${describe.kind}` })

      const { leaseExpiresAt: _expires, lastHeartbeatAt: _heartbeat, ...describing } = describe.lease

      yield* inStore(store =>
        store.completeVerification(
          { workUnitId: describe.id, ...describing },
          {
            status: 'completed',
            evidence: { head: { revision: read.baseCommit, tree: 'a'.repeat(40), checks: [] }, surfaces: read }
          }
        )
      )

      const ref: SurfaceRef = {
        name: 'web',
        repoBindingId: runner.repoBindingId,
        baseCommit: read.baseCommit,
        definitionDigest,
        commit: head
      }

      const program = yield* claimProgram
      const giving = leaseOf(program).lease

      const startLooking = inStore(store =>
        store.startAgentStep(giving, {
          step: 'look',
          deferredName: 'agent_work/look',
          role: 'looker',
          agentId: 'agent-looker',
          prompt: 'Look at it',
          outputSchema: { type: 'object' },
          surfaces: [ref]
        })
      )

      const claimLook = Effect.gen(function* () {
        yield* startLooking
        yield* inStore(store => store.suspend(giving))

        const work = yield* claim

        if (work.kind !== 'agent_step') return yield* new TestFailure({ message: `claimed a ${work.kind}` })

        return work
      })

      const targets = [
        { id: 'header', locator: { css: 'header' } },
        { id: 'gone', locator: { absent: true } }
      ]

      const claimCapture = Effect.gen(function* () {
        yield* as(
          rpc.StartCapture({ lease: giving, step: 'shots', deferredName: 'capture/shots', surface: ref, targets })
        )
        yield* inStore(store => store.suspend(giving))

        const work = yield* claim

        if (work.kind !== 'capture') return yield* new TestFailure({ message: `claimed a ${work.kind}` })

        return work
      })

      /** Has the program capture `web` where it is deployed, as it reads its Surfaces from its journal. */
      const claimAddress = (url: string) =>
        Effect.gen(function* () {
          const {
            value: {
              binding,
              surfaces: [web]
            }
          } = yield* decodeDescribed(program.journal.deferreds['surfaces/surfaces'])

          if (web === undefined) return yield* new TestFailure({ message: 'the Run read no Surface' })

          const { name: surfaceName, definitionDigest } = web

          yield* as(
            rpc.StartCapture({
              lease: giving,
              step: 'shots',
              deferredName: 'capture/shots',
              surface: { kind: 'address', name: surfaceName, ...binding, definitionDigest, url },
              targets: [{ id: 'home', locator: { tellsCommit: true } }]
            })
          )
          yield* inStore(store => store.suspend(giving))

          const work = yield* claim

          if (work.kind !== 'capture') return yield* new TestFailure({ message: `claimed a ${work.kind}` })

          return work
        })

      /** Has the program capture the Surface as `commit` has it, up to the Runner's claim of that Step. */
      const claimBaseline = (commit: string) =>
        Effect.gen(function* () {
          yield* as(
            rpc.StartCapture({
              lease: giving,
              step: 'before',
              deferredName: 'capture/before',
              surface: { ...ref, baseCommit: commit, commit },
              targets,
              variants: ['default'],
              baseline: { remove: [] }
            })
          )
          yield* inStore(store => store.suspend(giving))

          const work = yield* claim

          if (work.kind !== 'capture') return yield* new TestFailure({ message: `claimed a ${work.kind}` })

          return work
        })

      const checkBaseline = (lease: ProgramLease) => as(rpc.CheckBaseline({ lease }))

      const approveBaseline = (lease: ProgramLease, definition: SurfaceDefinition | null) =>
        as(rpc.ApproveBaseline({ lease, definition }))

      const ask = (lease: ProgramLease, names: readonly string[]) =>
        as(rpc.SurfacePrepareSecrets({ lease, ref, names }))

      const refusal = (lease: ProgramLease, names: readonly string[]) =>
        Effect.map(Effect.flip(ask(lease, names)), error => {
          expect(leaked(encodeUnknownJsonStringSync(error))).toEqual([])

          return isRunnerRpcError(error) ? error.code : undefined
        })

      /** Runs the agent Step as a Runner does, with `agent` as its Harness, and reports its outcome. */
      const execute = (work: AgentStepWorkUnit, agent: AgentStepRun) =>
        Effect.gen(function* () {
          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-secrets-runner-' })
          const { held } = leaseOf(work)

          const outcome = yield* agentStepExecutor({
            rootDir,
            heartbeat: () => as(rpc.Heartbeat({ workUnitId: work.id, lease: held })),
            runAgent: agent,
            bringUpSurfaces: stepSurfaces({
              rootDir,
              approvedSurface: rpcApprovedSurface({ approvedSurface: input => as(rpc.ApprovedSurface(input)) }),
              prepareSecrets: rpcSurfacePrepareSecrets({
                surfacePrepareSecrets: input => as(rpc.SurfacePrepareSecrets(input))
              })
            })
          })(work)

          // A Step that only reads is settled by its Output, which leaves its Runner nothing to report.
          if (outcome.status === 'settled' || outcome.status === 'deferred') return outcome

          yield* as(rpc.Complete({ workUnitId: work.id, lease: held, idempotencyKey: `${work.id}-complete`, outcome }))

          return outcome
        }).pipe(Effect.provide(Layer.mergeAll(BunServices.layer, Compression.layer, FetchHttpClient.layer)))

      /** Runs the `capture` Step as a Runner does, its uploads going to the API's own storage, and reports its outcome. */
      const executeCapture = (work: CaptureWorkUnit) =>
        Effect.gen(function* () {
          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-captures-runner-' })

          const outcome = yield* captureExecutor({
            sandbox: () => 'host',
            checkBaseline: rpcCheckBaseline({ checkBaseline: input => as(rpc.CheckBaseline(input)) }),
            approveBaseline: rpcApproveBaseline({ approveBaseline: input => as(rpc.ApproveBaseline(input)) }),
            cache: captureCache({ directory: `${rootDir}/captures`, maxBytes: 1024 ** 2 }),
            surfaces: {
              rootDir,
              approvedSurface: rpcApprovedSurface({ approvedSurface: input => as(rpc.ApprovedSurface(input)) }),
              prepareSecrets: rpcSurfacePrepareSecrets({
                surfacePrepareSecrets: input => as(rpc.SurfacePrepareSecrets(input))
              })
            },
            runFiles: {
              createRunFile: input => as(rpc.CreateRunFile(input)),
              runFileParts: input => as(rpc.RunFileParts(input)),
              completeRunFile: input => as(rpc.CompleteRunFile(input))
            },
            storage: HttpClient.make(request =>
              inRuntime(
                Effect.gen(function* () {
                  const { local } = yield* ObjectStorage
                  const { body } = request

                  if (local === undefined || !Predicate.isTagged(body, 'Uint8Array'))
                    return yield* new TestFailure({ message: 'the capture was not uploaded in one part' })

                  yield* local.put({
                    token: request.url.split('/').at(-1) ?? '',
                    contentType: body.contentType,
                    body: new Blob([new Uint8Array(body.body)])
                  })

                  return HttpClientResponse.fromWeb(request, new Response(null, { headers: { etag: '"etag"' } }))
                })
              )
            )
          })(work)

          if (outcome.status !== 'settled')
            yield* as(
              rpc.Complete({
                workUnitId: work.id,
                lease: leaseOf(work).held,
                idempotencyKey: `${work.id}-complete`,
                outcome
              })
            )

          return outcome
        }).pipe(Effect.provide(Layer.mergeAll(BunServices.layer, Compression.layer)))

      /** What the Loop's own process is started with once the Step has settled: its environment and Work Unit. */
      const observeProgram = Effect.gen(function* () {
        const work = yield* claimProgram
        const { program } = work

        if (program === undefined) return yield* new TestFailure({ message: 'the Run has no program' })

        yield* programProcessExecutor({
          bundles: { file: () => Effect.succeed(loop.bundle) },
          apiUrl: 'http://kitman.test',
          isSettled: () => Effect.succeed(true),
          bun: 'bun'
        })({ ...work, program })

        return yield* fs.readFileString(loop.observed)
      })

      return {
        run,
        runner,
        ref,
        definition,
        claimLook,
        claimAddress,
        claimCapture,
        claimBaseline,
        checkBaseline,
        approveBaseline,
        startLooking,
        ask,
        refusal,
        execute,
        executeCapture,
        observeProgram
      }
    })

  /** The Secret values `text` holds, by whose they are, so a failure prints none. */
  const leaked = (text: string) => allValues.flatMap(value => (text.includes(value) ? [value.split('-')[0]] : []))

  /** Each table with a row that holds a Secret's value in the clear, and whether the whole schema was searched. */
  const leakingTables = Effect.gen(function* () {
    const database = yield* Db

    const { rows: tables } = yield* database.execute<{ readonly name: string }>(
      sql`SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname = 'public'`
    )

    const leaking: string[] = []

    for (const { name } of tables) {
      const held = sql.join(
        allValues.map(value => sql`strpos(held::text, ${value}) > 0`),
        sql` OR `
      )

      const {
        rows: [found]
      } = yield* database.execute<{ readonly found: boolean }>(
        sql`SELECT EXISTS (SELECT 1 FROM ${sql.raw(name)} AS held WHERE ${held}) AS found`
      )

      if (found?.found === true) leaking.push(name)
    }

    return { searchedMany: tables.length > 50, leaking }
  })

  const stepOf = (stepAttemptId: string) =>
    inRuntime(
      Effect.gen(function* () {
        const [attempt] = yield* (yield* Db)
          .select({ status: stepAttempts.status, failureSummary: stepAttempts.failureSummary })
          .from(stepAttempts)
          .where(eq(stepAttempts.id, stepAttemptId))

        return attempt
      })
    )

  it.live(
    "prepares a Surface at the head with the Team's Secret the approved profile names, and gives it to nothing else",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { claimLook, execute, observeProgram, run } = yield* looking('team-wins', { secrets: ['QA_PASSWORD'] })
        const work = yield* claimLook
        const environments = new Map<string, string>()
        let handed = ''

        const outcome = yield* execute(work, (step, _worktree, session) =>
          Effect.gen(function* () {
            const [, stateDir = ''] = /state directory (\S+)$/mu.exec((session.notes ?? []).join('\n')) ?? []

            for (const hook of ['up', 'ready', 'prepare'])
              environments.set(hook, yield* fs.readFileString(`${stateDir}/${hook}-env`))

            handed = encodeUnknownJsonStringSync([step, session.notes, process.env])

            yield* inRuntime(
              Effect.gen(function* () {
                const { submitStepOutput } = yield* RunnerService

                if (submitStepOutput === undefined) return yield* new TestFailure({ message: 'no submitStepOutput' })

                yield* submitStepOutput(step.id, step.stepCredential, { seen: 'the page' })
              })
            )

            return { status: 'finished' as const }
          })
        )

        expect(outcome).toEqual({ status: 'settled' })
        expect(yield* stepOf(work.id)).toMatchObject({ status: 'completed', failureSummary: null })
        expect(environments.get('prepare')).toContain(`QA_PASSWORD=${teamValue}\n`)
        expect(leaked(environments.get('prepare') ?? '')).toEqual(['team'])
        expect(environments.get('up')).toContain('KITMAN_SURFACE_STATE=')
        expect(environments.get('up')).not.toContain('QA_PASSWORD')
        expect(environments.get('ready')).toContain('KITMAN_SURFACE_STATE=')
        expect(environments.get('ready')).not.toContain('QA_PASSWORD')
        expect(leaked(handed)).toEqual([])

        // The program is started again with the journal as it is after its Step was given the Secret.
        const program = yield* observeProgram

        expect(program).toContain('KITMAN_PROGRAM_CREDENTIAL')
        expect(program).toContain(run.id)
        expect(program).toContain('the page')
        expect(program).not.toContain('QA_PASSWORD=')
        expect(leaked(program)).toEqual([])
        expect(yield* inRuntime(leakingTables)).toEqual({ searchedMany: true, leaking: [] })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    90_000
  )

  it.live(
    "refuses the name only the head's config adds, a missing Secret and one with no hosts, and resolves the approved one",
    () =>
      Effect.gen(function* () {
        const { claimLook, ask } = yield* looking('names', {
          secrets: ['QA_PASSWORD', 'GONE_TOKEN', 'UNBOUND_TOKEN']
        })

        const { lease } = leaseOf(yield* claimLook)
        const answer = yield* ask(lease, ['QA_PASSWORD', 'EXTRA_TOKEN', 'GONE_TOKEN', 'UNBOUND_TOKEN'])

        expect(answer.values).toEqual({ QA_PASSWORD: teamValue })
        expect(answer.refused).toMatchObject([
          { name: 'EXTRA_TOKEN', code: 'SurfaceSecretNotApproved', message: expect.stringContaining('EXTRA_TOKEN') },
          { name: 'GONE_TOKEN', code: 'secret_missing', message: expect.stringContaining('GONE_TOKEN') },
          { name: 'UNBOUND_TOKEN', code: 'secret_hosts_missing', message: expect.stringContaining('UNBOUND_TOKEN') }
        ])
        expect(leaked(encodeUnknownJsonStringSync(answer.refused))).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )

  it.live(
    'refuses a Run without the surfaces capability, when it gives a Step a Surface and when a Runner asks',
    () =>
      Effect.gen(function* () {
        const { claimLook, startLooking, refusal, run } = yield* looking('ungranted', { secrets: ['QA_PASSWORD'] })

        const grant = (granted: readonly string[]) =>
          inRuntime(
            Effect.flatMap(Db, database =>
              database
                .update(runs)
                .set({ grantedCapabilities: [...granted] })
                .where(eq(runs.id, run.id))
            )
          )

        yield* grant(['agent_work', 'verify'])

        const refused = yield* Effect.sandbox(startLooking).pipe(Effect.flip)

        expect(String(refused)).toContain('was not granted the "surfaces" capability')

        yield* grant(['agent_work', 'verify', 'surfaces'])

        const { lease } = leaseOf(yield* claimLook)

        yield* grant(['agent_work', 'verify'])
        expect(yield* refusal(lease, ['QA_PASSWORD'])).toBe('capability_denied')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )

  it.live(
    'refuses a lease that is no longer current',
    () =>
      Effect.gen(function* () {
        const { claimLook, ask, refusal } = yield* looking('stale', { secrets: ['QA_PASSWORD'] })
        const { lease } = leaseOf(yield* claimLook)

        expect((yield* ask(lease, ['QA_PASSWORD'])).refused).toEqual([])
        expect(yield* refusal({ ...lease, leaseId: 'another-lease' }, ['QA_PASSWORD'])).toBe('stale_lease')
        expect(yield* refusal({ ...lease, fencingToken: '0' }, ['QA_PASSWORD'])).toBe('stale_lease')

        yield* inRuntime(
          Effect.flatMap(Db, database =>
            database
              .update(workUnits)
              .set({ leaseExpiresAt: toDate(wallClockMillis() - 1_000) })
              .where(eq(workUnits.id, lease.workUnitId))
          )
        )
        expect(yield* refusal(lease, ['QA_PASSWORD'])).toBe('stale_lease')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )

  it.live.each([
    ['a missing Secret', ['GONE_TOKEN'], 'secret_missing', 'GONE_TOKEN'],
    ['a Secret with no hosts', ['UNBOUND_TOKEN'], 'secret_hosts_missing', 'UNBOUND_TOKEN']
  ] as const)(
    'records on the Step that %s kept its Surface from being prepared',
    ([_what, secrets, code, named]) =>
      Effect.gen(function* () {
        const { claimLook, execute } = yield* looking(code, { secrets })
        const work = yield* claimLook
        const outcome = yield* execute(work, () => Effect.die('no agent starts'))

        expect(outcome).toMatchObject({ status: 'failed', failureClass: code })
        expect(yield* stepOf(work.id)).toMatchObject({
          status: 'failed',
          failureSummary: expect.stringContaining(named)
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )

  it.live(
    'keeps what a failing prepare hook printed without the Secret it printed',
    () =>
      Effect.gen(function* () {
        const { claimLook, execute, observeProgram } = yield* looking('printing', {
          secrets: ['QA_PASSWORD'],
          prepare: 'echo "signing in with $QA_PASSWORD"; exit 3\n'
        })

        const work = yield* claimLook

        expect(yield* execute(work, () => Effect.die('no agent starts'))).toMatchObject({ status: 'failed' })

        const kept = yield* stepOf(work.id)

        expect(kept?.failureSummary).toContain('signing in with [REDACTED:')
        expect(leaked(kept?.failureSummary ?? '')).toEqual([])

        const program = yield* observeProgram

        expect(program).toContain('signing in with [REDACTED:')
        expect(leaked(program)).toEqual([])
        expect(yield* inRuntime(leakingTables)).toEqual({ searchedMany: true, leaking: [] })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    90_000
  )

  it.live(
    'captures a Surface under the lease of the capture Step, and tells the program its Run Files',
    () =>
      Effect.gen(function* () {
        const { claimCapture, executeCapture, observeProgram, ref, run } = yield* looking('capturing', {
          secrets: ['QA_PASSWORD']
        })

        const work = yield* claimCapture
        const outcome = yield* executeCapture(work)

        expect(outcome).toMatchObject({
          status: 'completed',
          capture: {
            surface: { status: 'up' },
            captures: [
              { target: 'header', variant: 'default', status: 'captured' },
              { target: 'gone', variant: 'default', status: 'missing', cause: 'not_found' }
            ]
          }
        })

        const files = yield* inRuntime(
          Effect.flatMap(Db, database => database.select().from(runFiles).where(eq(runFiles.runId, run.id)))
        )

        expect(files).toMatchObject([
          {
            status: 'available',
            madeBy: 'program',
            step: 'shots',
            stepAttemptId: work.id,
            caption: 'Surface web, target header, variant default'
          }
        ])
        expect(yield* stepOf(work.id)).toMatchObject({ status: 'completed' })

        const program = yield* observeProgram

        const { workUnit } = yield* decodeObserved(program)
        const { journal } = yield* decodeJournal(workUnit)

        expect(journal.deferreds['capture/shots']).toEqual(
          journalSuccess({
            request: { surface: ref, targets: work.capture.targets, variants: ['default'] },
            surface: { status: 'up' },
            captures: [
              { target: 'header', variant: 'default', status: 'captured', runFile: { runFile: files[0]?.id ?? '' } },
              { target: 'gone', variant: 'default', status: 'missing', cause: 'not_found' }
            ],
            problems: []
          })
        )
        expect(leaked(program)).toEqual([])
        expect(yield* inRuntime(leakingTables)).toEqual({ searchedMany: true, leaking: [] })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    90_000
  )

  it.live(
    'captures a baseline with the Secrets its own commit names, and caches it without a value',
    () =>
      Effect.gen(function* () {
        const { approveBaseline, ask, checkBaseline, claimBaseline, definition, executeCapture, ref, refusal, runner } =
          yield* looking('baseline', { secrets: ['QA_PASSWORD'] })

        const work = yield* claimBaseline(ref.baseCommit)
        const { lease } = leaseOf(work)

        expect(work).toMatchObject({ workspaceId: runner.workspaceId, capture: { baseline: { remove: [] } } })
        yield* checkBaseline(lease)
        // Nothing is approved for the Step until its Runner says what the base commit declares.
        expect(yield* refusal(lease, ['QA_PASSWORD'])).toBe('SurfaceNotDescribed')

        const before = yield* approveBaseline(lease, definition)

        expect(Object.keys(before.secretVersions)).toEqual(['QA_PASSWORD'])
        expect(leaked(encodeUnknownJsonStringSync(before))).toEqual([])
        expect((yield* ask(lease, ['QA_PASSWORD', 'EXTRA_TOKEN'])).refused).toMatchObject([
          { name: 'EXTRA_TOKEN', code: 'SurfaceSecretNotApproved' }
        ])

        yield* inRuntime(
          Effect.flatMap(SecretStore, store =>
            store.set({
              workspaceId: runner.workspaceId,
              teamId: runner.teamId,
              name: 'QA_PASSWORD',
              value: Redacted.make(teamValue),
              hosts: ['localhost'],
              actor: { actorType: 'human', actorId: runner.userId, workspaceRole: 'owner' }
            })
          )
        )
        expect(yield* approveBaseline(lease, definition)).not.toEqual(before)

        expect(yield* executeCapture(work)).toMatchObject({
          status: 'completed',
          capture: {
            surface: { status: 'up' },
            captures: [
              { target: 'header', status: 'captured' },
              { target: 'gone', status: 'missing', cause: 'not_found' }
            ]
          }
        })
        expect(yield* stepOf(work.id)).toMatchObject({ status: 'completed' })
        expect(yield* inRuntime(leakingTables)).toEqual({ searchedMany: true, leaking: [] })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    90_000
  )

  it.live(
    'fails a baseline of a commit that is not on the target branch, giving no Secret',
    () =>
      Effect.gen(function* () {
        const { approveBaseline, checkBaseline, claimBaseline, definition, executeCapture, ref } = yield* looking(
          'baseline-off',
          { secrets: ['QA_PASSWORD'] }
        )

        const work = yield* claimBaseline(ref.commit)

        expect(yield* Effect.flip(checkBaseline(leaseOf(work).lease))).toMatchObject({ code: 'SurfaceCommitRefused' })
        expect(yield* Effect.flip(approveBaseline(leaseOf(work).lease, definition))).toMatchObject({
          code: 'SurfaceCommitRefused'
        })
        expect(yield* executeCapture(work)).toMatchObject({ status: 'failed', failureClass: 'SurfaceCommitRefused' })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )

  it.live('offers a capture Step to no shared Runner, whatever it reports', () =>
    Effect.gen(function* () {
      const { claimCapture } = yield* looking('capturing-shared', { secrets: [], shared: true })

      expect(yield* Effect.flip(claimCapture)).toMatchObject({ message: 'the Run has no work to claim' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live(
    'reports a Surface not up at prepare when a Secret of it is refused, and does not fail the capture Step',
    () =>
      Effect.gen(function* () {
        const { claimCapture, executeCapture } = yield* looking('capturing-refused', { secrets: ['GONE_TOKEN'] })
        const work = yield* claimCapture

        expect(yield* executeCapture(work)).toMatchObject({
          status: 'completed',
          capture: {
            surface: { status: 'not_up', stage: 'prepare', problem: expect.stringContaining('GONE_TOKEN') },
            captures: [
              { target: 'header', cause: 'not_up' },
              { target: 'gone', cause: 'not_up' }
            ]
          }
        })
        expect(yield* stepOf(work.id)).toMatchObject({ status: 'completed', failureSummary: null })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )

  it.live(
    'fails a capture Step with the reason its Runner gives',
    () =>
      Effect.gen(function* () {
        const { claimCapture, executeCapture, runner } = yield* looking('capturing-moved', { secrets: [] })
        const work = yield* claimCapture

        yield* inRuntime(
          Effect.flatMap(Db, database =>
            database.update(runs).set({ repoBindingId: null }).where(eq(runs.workspaceId, runner.workspaceId))
          )
        )

        expect(yield* executeCapture(work)).toMatchObject({ status: 'failed', failureClass: 'SurfaceBindingRefused' })
        expect(yield* stepOf(work.id)).toMatchObject({
          status: 'failed',
          failureSummary: expect.stringContaining('not the Run')
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )

  it.live(
    'captures a deployed address for a scheduled Run with no Task, from the commit surfaces() pinned, giving no Secret',
    () =>
      Effect.gen(function* () {
        const { claimAddress, executeCapture, ref, refusal, run } = yield* looking('scheduled', {
          secrets: ['QA_PASSWORD'],
          scheduled: true
        })

        const page = yield* deployedPage

        yield* inOrigin(`${id}-scheduled`, 'update-ref', 'refs/heads/main', ref.commit)
        const work = yield* claimAddress(page.url)

        expect(run).toMatchObject({ taskId: null })
        expect(work.capture.surface).toMatchObject({ kind: 'address', baseCommit: ref.baseCommit, url: page.url })
        expect(yield* refusal(leaseOf(work).lease, ['QA_PASSWORD'])).toBe('SurfaceSecretNotApproved')
        expect(yield* executeCapture(work)).toMatchObject({
          status: 'completed',
          capture: {
            surface: { status: 'up' },
            captures: [{ target: 'home', variant: 'default', status: 'captured' }],
            problems: []
          }
        })
        expect(page.visited).toEqual([`/${ref.baseCommit}`])
        expect(ref.baseCommit).not.toBe(ref.commit)
        expect(yield* stepOf(work.id)).toMatchObject({ status: 'completed' })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    90_000
  )
})
