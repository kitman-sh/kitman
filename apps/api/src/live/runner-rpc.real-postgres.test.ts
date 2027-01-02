import { encodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import { toJsonObject } from '@kitman/core/runtime-type'
import { resourcePool, type ResourceClass, type ResourcePool } from '@kitman/core/resource-class'
import { afterAll, describe, expect, it } from '@effect/vitest'
import {
  defaultRunFileLimits,
  HostEffects,
  KitmanDbLive,
  makeLocalObjectStorage,
  makeWorkspaceStorage,
  ObjectStorage,
  KitStore,
  KitStoreLive,
  ApplicationError,
  DeployFileReader,
  NetworkHostStore,
  type NetworkHostChange,
  NetworkHostStoreLive,
  NeverBlockedHosts,
  PolicyStoreLive,
  ProgramRunStore,
  ProgramRunStoreLive,
  type ProgramLease,
  resumeIn,
  runFileStoreLayer,
  RunServiceLive,
  SecretKeyringLive,
  RegistryConnectionStore,
  SecretStore,
  environmentsOf,
  sizesOf,
  unclaimedEnvironmentsOf,
  type StepQuestion,
  TranscriptStoreLive,
  WorkspaceStorage,
  sendSteer
} from '@kitman/application'
import { newTestKey } from '@kitman/application/secret-keyring-fixture'
import {
  createId,
  surfaceDefinitionDigest,
  type SurfaceDefinition,
  type SurfaceRef,
  journalFailure,
  JournalStepFailed,
  journalSuccess,
  LiveEventTypes,
  mintProgramCredential,
  mintStepCredential,
  type DeployFile,
  type HarnessProviders,
  type ProgramCrash,
  type ReportedSize,
  type ReportedUnclaimedEnvironment,
  type RunnerCapabilities,
  type RunnerHeartbeatInput
} from '@kitman/core'
import { Compression } from '@kitman/core/compression'
import { digestSha256 } from '@kitman/core/crypto'
import { isUnansweredQuestion, StepOutputSubmissionResult } from '@kitman/core/loop'
import { standardResponse } from '@kitman/core/schema'
import { TestFailure } from '@kitman/core/test-failure'
import {
  type CheckStalled,
  makeCheckHistory,
  rpcCommandRepositories,
  runCommand,
  verificationExecutor
} from '@kitman/agent-runtime'
import { makeCheckEnvironments } from '@kitman/agent-runtime/check-environments'
import { Engine, EnvironmentImage, GiB } from '@kitman/agent-runtime/environment/engine'
import { makeInMemoryEngine } from '@kitman/agent-runtime/environment/in-memory-engine.test-support'
import { currentDate, toDate, toIso, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  auditEvents,
  controlCommands,
  deployApprovals,
  eventDispatches,
  events,
  forgeTokens as forgeTokenRows,
  repoTokens as repoTokenRows,
  integrations,
  kitBundles,
  kitResources,
  kits,
  kitVersions,
  npmKitVersions,
  organizations,
  teams,
  runnerTeamGrants,
  liveEvents as liveEventRows,
  members,
  missions,
  networkHosts,
  policyBlocks,
  questions,
  releases,
  repoBindings,
  resourceClaims,
  runFiles as runFileRows,
  runIntents,
  runJournalActivities,
  runnerLogins,
  runnerLosses,
  runnerReplicas,
  runners,
  runs,
  runnerWorkspaceAttachments,
  runVerifications,
  stepAttemptCheckpoints,
  stepAttempts,
  tasks,
  teamDeliverySettings,
  transcriptEntries,
  users,
  workUnits
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { BunServices } from '@effect/platform-bun'
import { Notifications } from '@kitman/tasks/application'
import { GateStartNotAllowed } from '@kitman/tasks/domain'
import {
  Canceled,
  LeaseRevoked,
  NetworkHostsChanged,
  RunnerHeaders,
  RunnerRpcError,
  RunnerRpcProtocolVersion,
  RunnerRpcs,
  Settled,
  UpdateAvailable,
  WorkAvailable
} from '@kitman/live/rpc/runner'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { EffectDrizzleQueryError } from 'drizzle-orm/effect-core/errors'
import * as Cause from 'effect/Cause'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Context from 'effect/Context'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Logger from 'effect/Logger'
import * as Predicate from 'effect/Predicate'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Path from 'effect/Path'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import * as Schedule from 'effect/Schedule'
import * as Stream from 'effect/Stream'
import * as TestClock from 'effect/testing/TestClock'
import { RpcClient, RpcTest } from 'effect/rpc'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import { GateStarted, refusedStep, requested } from '@kitman-sh/sdk/program'
import { deployedLoop } from '@kitman/application/deployed-loop'
import { type AgentBindings, AgentBindingsLive } from '../auth/agent-actor'
import { BetterAuthService } from '../auth/auth'
import { AppConfig } from '../infra/config'
import { Db, DbLive } from '../infra/db'
import { ContextPackService } from '../services/context-pack.service'
import { recordedTokenCall } from '../forge-gateway/replay.test-support'
import { CredentialEncryptionServiceLive } from '../services/credential-encryption.service'
import { ForgeConnectionService, type RepositoryAccess } from '../services/forge-connection.service'
import { ForgeTokens, ForgeTokensLive } from '../services/forge-tokens.service'
import { RepoBindingService, RepoBindingServiceLive } from '../services/repo-binding.service'
import { RepoTokens, RepoTokensLive } from '../services/repo-tokens.service'
import { HostResolver } from '../services/forge-http'
import { createLiveEventFanoutRuntime, LiveEventFanoutService } from '../services/live-event-fanout.service'
import { LiveEventServiceLive } from '../services/live-event.service'
import { BadRequestError, HttpError } from '../http-error'
import { silentNotifications } from '../notifications.test-support'
import type { ActorContext } from '../auth/actor-context'
import { RunnerService, RunnerServiceLive, stepCredentialSecret } from '../services/runner.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { runnerRpcLayer, RunnerStillHeldCacheTtlMs } from './runner-rpc'

const postgresUrl = testPostgresUrl

const contract = postgresUrl === undefined ? describe.skip : describe

const id = `runner-rpc-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const runnerId = `${id}-runner`

const agentId = `${id}-agent`

const replicaId = `${id}-replica`

const loopDigest = digestSha256(`${id}:loop`, 'hex')

const capabilities: RunnerCapabilities = {
  harnesses: [],
  configWriters: [],
  sandboxBackends: ['host'],
  deliveryTools: [],
  bun: { available: true },
  secretProviderTypes: [],
  resourceLimits: { ioConcurrency: 2, computeConcurrency: 2, maxRunSeconds: 3_600 },
  profile: true,
  isolate: true
}

const seed = Effect.gen(function* () {
  const db = yield* Db
  const now = toDate(wallClockMillis())
  const teamId = `${id}-team`
  const hostId = `${id}-host`

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db
    .insert(teams)
    .values({ id: teamId, organizationId: workspaceId, name: teamId, createdAt: now, updatedAt: now })
  yield* db.insert(agentHosts).values({ id: hostId, createdAt: now, updatedAt: now })
  yield* db.insert(agents).values({
    id: agentId,
    name: 'runner',
    hostId,
    mode: 'autonomous',
    publicKey: '{}',
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runners).values({
    id: runnerId,
    workspaceId,
    agentIdentityId: agentId,
    scopeKind: 'workspace',
    teamAccessMode: 'all',
    name: 'RPC contract runner',
    status: 'active',
    capabilitiesJson: capabilities,
    lastHeartbeatAt: now,
    credentialProvisionedAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runnerReplicas).values({
    id: replicaId,
    workspaceId,
    runnerId,
    name: 'replica-1',
    status: 'active',
    healthStatus: 'healthy',
    drainState: 'accepting',
    capacityJson: { ioConcurrency: 2, computeConcurrency: 2 },
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })
})

const cancelCommand = (runId: string) =>
  Effect.gen(function* () {
    const db = yield* Db

    yield* db.insert(controlCommands).values({
      id: `${id}-cancel`,
      workspaceId,
      teamId,
      targetJson: { kind: 'run', id: runId },
      kind: 'cancel',
      payloadJson: { kind: 'cancel', data: {} },
      requestedByJson: { actorType: 'human', actorId: 'user-1' },
      idempotencyKey: `${id}-cancel`,
      status: 'accepted',
      createdAt: toDate(wallClockMillis())
    })
  })

const runnerToken = 'runner-contract-token'

/** A Runner of its own Workspace, which nothing else claims work in; `personal` makes it its owner's. */
const ownRunner = (name: string, scope: 'workspace' | 'personal') =>
  Effect.gen(function* () {
    const db = yield* Db
    const now = toDate(wallClockMillis())
    const key = `${id}-${name}`

    const runner = {
      workspaceId: `${key}-workspace`,
      hostId: `${key}-host`,
      agentId: `${key}-agent`,
      runnerId: `${key}-runner`,
      replicaId: `${key}-replica`,
      ownerId: `${key}-owner`
    }

    yield* db
      .insert(organizations)
      .values({ id: runner.workspaceId, name: key, slug: runner.workspaceId, createdAt: now })
    yield* db.insert(users).values({ id: runner.ownerId, name: key, email: `${key}@example.com` })
    yield* db.insert(members).values({
      id: `${key}-member`,
      organizationId: runner.workspaceId,
      userId: runner.ownerId,
      role: 'member',
      createdAt: now
    })
    yield* db.insert(agentHosts).values({ id: runner.hostId, createdAt: now, updatedAt: now })
    yield* db.insert(agents).values({
      id: runner.agentId,
      name: 'runner',
      hostId: runner.hostId,
      mode: 'autonomous',
      publicKey: '{}',
      createdAt: now,
      updatedAt: now
    })
    yield* db.insert(runners).values({
      id: runner.runnerId,
      workspaceId: runner.workspaceId,
      agentIdentityId: runner.agentId,
      ...(scope === 'personal'
        ? { scopeKind: 'personal', ownerUserId: runner.ownerId, teamAccessMode: 'all' }
        : { scopeKind: 'workspace', teamAccessMode: 'all' }),
      name: key,
      status: 'active',
      capabilitiesJson: capabilities,
      lastHeartbeatAt: now,
      credentialProvisionedAt: now,
      createdAt: now,
      updatedAt: now
    })
    yield* db.insert(runnerReplicas).values({
      id: runner.replicaId,
      workspaceId: runner.workspaceId,
      runnerId: runner.runnerId,
      name: 'replica-1',
      status: 'active',
      healthStatus: 'healthy',
      drainState: 'accepting',
      capacityJson: { ioConcurrency: 2, computeConcurrency: 2 },
      lastHeartbeatAt: now,
      createdAt: now,
      updatedAt: now
    })

    return runner
  })

const wake = (workspace: string) =>
  Effect.flatMap(Db, db =>
    db.execute(sql`SELECT pg_notify('kitman_work_signal_fanout', ${JSON.stringify({ workspaceId: workspace })})`)
  )

const protocol = { [RunnerHeaders.protocolVersion]: String(RunnerRpcProtocolVersion) }

const headers = { authorization: `Bearer ${runnerToken}`, 'x-kitman-runner-id': runnerId, ...protocol }

const storageOrigin = 'http://storage.localhost:3999'

const isRunnerRpcError = Schema.is(RunnerRpcError)

/** A GitLab from before fine-grained tokens. */
const olderGitlab = 'gitlab.older.test'

const dayMs = 86_400_000

/** When a connection told of its Runners' tokens a moment ago stops giving them its own. */
const inThirtyDays = () => toDate(wallClockMillis() + 30 * dayMs)

const TokenRequest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    expires_at: Schema.String,
    granular_scopes: Schema.Array(
      Schema.Struct({
        access: Schema.String,
        permissions: Schema.Array(Schema.String),
        project_ids: Schema.Array(Schema.Finite)
      })
    )
  })
)

/** The status GitLab refuses a token's making, its check or its revocation with, when it does. */
type GitlabRefusals = { make?: number | undefined; check?: number | undefined; revoke?: number | undefined }

type MadeToken = {
  readonly id: string
  readonly token: string
  readonly name: string
  readonly permissions: readonly string[]
  readonly projects: readonly number[]
  revoked: boolean
}

/** A token a person made at GitLab: what it may do on one project, as GitLab tells it. */
type PersonsToken = {
  readonly scope: 'read_repository' | 'write_repository' | 'granular'
  readonly expiresOn?: string
  /** What a `granular` one may do. */
  readonly permissions?: readonly string[]
}

/** GitLab.com and an older GitLab, answering with the recorded calls; each token it makes has an id of its own. */
const fakeGitlab = () => {
  const tokens: MadeToken[] = []
  const personsTokens = new Map<string, PersonsToken>()
  const versionsAsked: string[] = []
  const refuses: GitlabRefusals = {}
  let requests = 0

  const answer = (url: URL, method: string, body: string, token: string | undefined) => {
    const persons = personsTokens.get(token ?? '')

    if (persons !== undefined && url.pathname === '/api/v4/personal_access_tokens/self')
      return Response.json({
        id: 41,
        revoked: false,
        active: true,
        scopes: [persons.scope],
        user_id: 9001,
        expires_at: persons.expiresOn ?? null,
        ...(persons.permissions === undefined
          ? undefined
          : {
              granular_scopes: [{ access: 'selected_memberships', project_id: 1001, permissions: persons.permissions }]
            })
      })

    if (url.pathname === '/api/v4/users/9001') return Response.json({ username: 'project_1001_bot_a1b2', bot: true })

    if (url.pathname === '/api/v4/version') {
      versionsAsked.push(url.hostname)

      return Response.json({ version: url.hostname === olderGitlab ? '18.11.2-ee' : '19.8.0-pre' })
    }

    if (method === 'GET' && url.pathname.startsWith('/api/v4/projects/')) return Response.json({ id: 1001 })

    if (method === 'POST' && url.pathname === '/api/v4/user/personal_access_tokens') {
      if (refuses.make !== undefined)
        return Response.json({ message: 'Not permitted to create' }, { status: refuses.make })

      const asked = Option.getOrThrow(Schema.decodeOption(TokenRequest)(body))
      const permissions = asked.granular_scopes.flatMap(scope => scope.permissions)
      const projects = asked.granular_scopes.flatMap(scope => scope.project_ids)
      const recorded = recordedTokenCall(permissions.includes('push_code') ? 'make-push' : 'make-download').response

      const made = {
        id: String(3000 + tokens.length),
        token: `made-${tokens.length}`,
        name: asked.name,
        permissions,
        projects
      }

      tokens.push({ ...made, revoked: false })

      return Response.json(
        {
          ...toJsonObject(recorded.body),
          id: Number(made.id),
          token: made.token,
          granular_scopes: projects.map(project_id => ({ access: 'selected_memberships', permissions, project_id }))
        },
        { status: recorded.status }
      )
    }

    const revoked = tokens.find(token => url.pathname === `/api/v4/personal_access_tokens/${token.id}`)

    if (method === 'GET' && revoked !== undefined)
      return refuses.check === undefined
        ? Response.json({ id: Number(revoked.id), active: !revoked.revoked })
        : Response.json({ message: 'refused' }, { status: refuses.check })

    if (method === 'DELETE' && revoked !== undefined) {
      if (refuses.revoke !== undefined) return Response.json({ message: 'refused' }, { status: refuses.revoke })
      revoked.revoked = true

      return new Response(null, { status: recordedTokenCall('revoke-download').response.status })
    }

    return Response.json({ message: `Nothing recorded for ${method} ${url.href}` }, { status: 501 })
  }

  const fetch: typeof globalThis.fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      requests += 1

      const token = request.headers.get('authorization')?.replace('Bearer ', '')

      return request.text().then(body => answer(new URL(request.url), request.method, body, token))
    },
    { preconnect: () => undefined }
  )

  return { fetch, tokens, personsTokens, refuses, versionsAsked, requests: () => requests }
}

contract('Runner RPC group against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(postgresUrl ?? 'postgres://unused') })
  const kitmanDb = KitmanDbLive.pipe(Layer.provide(client))
  const db = DbLive.pipe(Layer.provide(client))
  const notifyingDb = Layer.merge(kitmanDb, TasksLive.pipe(Layer.provide(client)))

  const deployFiles: readonly DeployFile[] = [
    { path: '.kitman/deploy', status: 'read', kind: 'file', hash: 'd'.repeat(40) }
  ]

  const programs = ProgramRunStoreLive.pipe(
    Layer.provide(Layer.merge(notifyingDb, Layer.succeed(DeployFileReader, { at: () => Effect.succeed(deployFiles) })))
  )

  const runService = RunServiceLive.pipe(Layer.provide(notifyingDb))

  const workspaceAccess = Layer.succeed(
    WorkspaceAccessService,
    WorkspaceAccessService.of({
      requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'owner' as const })
    })
  )

  const fanout = Layer.effect(
    LiveEventFanoutService,
    Effect.acquireRelease(
      createLiveEventFanoutRuntime({ connectionString: postgresUrl ?? 'postgres://unused' }),
      runtime => runtime.dispose()
    ).pipe(Effect.map(runtime => LiveEventFanoutService.of(runtime)))
  )

  // SAFETY: test double; claiming an orchestration Work Unit generates no ContextPack.
  const contextPacks = Layer.succeed(ContextPackService, ContextPackService.of({} as never))

  const liveEvents = LiveEventServiceLive.pipe(Layer.provide(Layer.mergeAll(db, workspaceAccess, fanout)))

  const storage = Layer.effect(ObjectStorage)(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      return makeLocalObjectStorage(fs, yield* Path.Path, {
        baseUrl: storageOrigin,
        rootDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-runner-rpc-' }),
        maxBytes: defaultRunFileLimits.maxFileBytes
      })
    })
  ).pipe(Layer.provide(BunServices.layer))

  const runFilesKeeping = (maxFilesPerRun: number) =>
    runFileStoreLayer({ ...defaultRunFileLimits, maxFilesPerRun }).pipe(
      Layer.provide(Layer.mergeAll(kitmanDb, storage, Layer.succeed(WorkspaceStorage)(makeWorkspaceStorage(1024 ** 3))))
    )

  /** The Secret names each delivery asked for. */
  const deliveryAsked: (readonly string[])[] = []

  /** A check's Secret is delivered; every other fails, as a Secret that does not decrypt or a failed query does. */
  const refusedDelivery = ({ names }: { readonly names: readonly string[] }) =>
    Effect.suspend(() => {
      deliveryAsked.push(names)

      return deliveredOrRefused(names)
    })

  /** The Secrets the Workspace holds. */
  const workspaceSecrets = new Map([
    ['CHECK_TOKEN', 'check-token-value'],
    ['WEB_TOKEN', 'web-token-value']
  ])

  const deliveredOrRefused = (names: readonly string[]) =>
    names.every(name => workspaceSecrets.has(name))
      ? Effect.succeed({
          values: new Map(names.map(name => [name, Redacted.make(workspaceSecrets.get(name) ?? '')] as const)),
          destinations: new Map(
            names.map(name => [name, { scope: 'team' as const, hosts: ['proxy.example.test'], version: 'v1' }] as const)
          )
        })
      : Effect.fail(
          names.includes('ROTATED_TOKEN')
            ? new ApplicationError('secret_undecryptable', 'The Secret does not decrypt')
            : new EffectDrizzleQueryError({
                query: 'select "value" from "secrets"',
                params: ['the token a Secret holds'],
                cause: new Error('the query failed')
              })
        )

  // SAFETY: test double; a Transcript asks only for the Run's redactor, and a Step or deploy here only for Secrets.
  const secrets = Layer.succeed(SecretStore, {
    redactor: () => Effect.succeed(<A>(value: A) => value),
    deliver: refusedDelivery,
    deliverToStep: refusedDelivery,
    deliverToDeploy: () => Effect.succeed(new Map([['NPM_TOKEN', Redacted.make('the-target-value')]]))
  } as never)

  /** What each forge token was asked for, and undefined for one that reaches all its connection does. */
  const tokensAsked: (RepositoryAccess | undefined)[] = []

  /** Connections whose forge gives no token, by id, with what it answers. */
  const tokenFailures = new Map<string, Error>()

  // SAFETY: test double; Kitman asks a connection only for its token here.
  const forgeConnections = Layer.succeed(ForgeConnectionService, {
    access: (connection: typeof integrations.$inferSelect, repository?: RepositoryAccess) =>
      Effect.suspend(() => {
        tokensAsked.push(repository)
        const failure = tokenFailures.get(connection.id)

        return failure === undefined
          ? Effect.succeed({ token: 'issued-token', scopes: undefined })
          : Effect.fail(failure)
      })
  } as never)

  const repoTokens = RepoTokensLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        db,
        forgeConnections,
        SecretKeyringLive.pipe(
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ KITMAN_SECRET_KEYRING: newTestKey })))
        )
      )
    )
  )

  // SAFETY: test double; encryption reads only its key, and no repository here has a webhook to name a URL for.
  const config = Layer.succeed(AppConfig, {
    credentialEncryptionKey: Redacted.make(`${id}-credential-key`)
  } as never)

  const encryption = CredentialEncryptionServiceLive.pipe(Layer.provide(config))

  const forgeTokens = ForgeTokensLive.pipe(
    Layer.provide(Layer.mergeAll(db, forgeConnections, repoTokens, TasksLive.pipe(Layer.provide(client)), encryption))
  )

  const repositories = RepoBindingServiceLive.pipe(
    Layer.provide(Layer.mergeAll(db, forgeConnections, encryption, config))
  )

  const networkHostStore = NetworkHostStoreLive.pipe(
    Layer.provide(Layer.merge(kitmanDb, Layer.succeed(NeverBlockedHosts, { kitman: [], modelsOf: () => [] })))
  )

  const gitlab = fakeGitlab()

  const web: SurfaceDefinition = {
    name: 'web',
    address: 'http://localhost:$PORT',
    up: { command: 'serve' },
    ports: ['PORT'],
    secrets: [],
    variants: {},
    postgres: false,
    paths: ['apps/web/**'],
    skills: []
  }

  // SAFETY: test double; the Runners here ask only for the approved definition of a Surface, and whether a forge proved a commit.
  const approvedSurfaces = Layer.succeed(HostEffects, {
    approvedSurface: (_lease: ProgramLease, ref: SurfaceRef) =>
      ref.definitionDigest === surfaceDefinitionDigest(web)
        ? Effect.succeed(web)
        : Effect.fail(new ApplicationError('SurfaceDefinitionMismatch', 'Surface web is another')),
    greenRevision: () => Effect.undefined
  } as never)

  /** The push tokens asked for, and by whom. */
  const pushTokensAsked: { readonly workspaceId: string; readonly teamId?: string; readonly name: string }[] = []

  const registryConnections = RegistryConnectionStore.of({
    add: () => Effect.die('no Runner adds one'),
    remove: () => Effect.die('no Runner removes one'),
    list: () => Effect.die('no Runner lists them'),
    pushToken: asked =>
      Effect.sync(() => {
        pushTokensAsked.push(asked)

        return {
          host: 'registry.example.com',
          repository: 'acme/app',
          token: Redacted.make('short-lived-token'),
          expiresAt: toDate('2999-01-01T00:00:00.000Z')
        }
      })
  })

  const runnerServiceKeeping = (maxFilesPerRun: number) =>
    // Fresh, so each limit gets its own RunnerService rather than the one first built.
    Layer.fresh(RunnerServiceLive).pipe(
      Layer.provide(
        Layer.mergeAll(
          db,
          workspaceAccess,
          runService,
          programs,
          liveEvents,
          fanout,
          contextPacks,
          storage,
          runFilesKeeping(maxFilesPerRun),
          secrets,
          networkHostStore,
          PolicyStoreLive.pipe(Layer.provide(kitmanDb)),
          Layer.succeed(RegistryConnectionStore, registryConnections),
          TranscriptStoreLive.pipe(
            Layer.provide(Layer.mergeAll(kitmanDb, secrets, Layer.succeed(Notifications, silentNotifications)))
          ),
          forgeTokens,
          Layer.succeed(Notifications, silentNotifications),
          approvedSurfaces,
          ConfigProvider.layer(ConfigProvider.fromUnknown({ KITMAN_VERSION: '1.1.0' }))
        )
      )
    )

  const runnerService = runnerServiceKeeping(defaultRunFileLimits.maxFilesPerRun)

  /** A RunnerService under which a Run keeps at most five Run Files. */
  class FiveFilesRunnerService extends Context.Service<FiveFilesRunnerService, RunnerService['Service']>()(
    'FiveFilesRunnerService'
  ) {}

  const fiveFilesRunnerService = Layer.effect(FiveFilesRunnerService)(RunnerService.use(Effect.succeed)).pipe(
    Layer.provide(runnerServiceKeeping(5))
  )

  const auth = {
    api: {
      getAgentSession: ({ headers: request }: { readonly headers: Headers }) =>
        Promise.resolve(
          request.get('authorization') === `Bearer ${runnerToken}`
            ? { agent: { id: agentId, mode: 'autonomous' } }
            : request.get('authorization')?.startsWith('Bearer agent:')
              ? { agent: { id: request.get('authorization')?.slice('Bearer agent:'.length), mode: 'autonomous' } }
              : null
        )
    }
  }

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      db,
      runnerService,
      fiveFilesRunnerService,
      storage,
      forgeTokens,
      repoTokens,
      repositories,
      programs,
      Layer.succeed(FetchHttpClient.Fetch, gitlab.fetch),
      Layer.succeed(HostResolver, () => Effect.succeed(['93.184.215.14'])),
      KitStoreLive.pipe(Layer.provide(kitmanDb)),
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
      | ForgeTokens
      | KitStore
      | ObjectStorage
      | ProgramRunStore
      | RepoBindingService
      | RepoTokens
      | RunnerService
    >
  ) => Effect.promise(() => runtime.runPromise(effect))

  const rpcClientOf = (runners: 'default' | 'fiveFiles') =>
    Effect.gen(function* () {
      const context = yield* Effect.promise(() =>
        runtime.runPromise(Effect.context<AgentBindings | BetterAuthService | FiveFilesRunnerService | RunnerService>())
      )

      const served =
        runners === 'fiveFiles'
          ? Context.add(context, RunnerService, Context.get(context, FiveFilesRunnerService))
          : context

      const { layer } = yield* runnerRpcLayer.pipe(Effect.provideContext(served))

      return yield* RpcTest.makeClient(RunnerRpcs).pipe(Effect.provide(layer), Effect.provideContext(served))
    })

  const rpcClient = rpcClientOf('default')

  it.live(
    'claims, heartbeats, refuses a stale fence, pushes a cancellation and completes once over the RPC test client',
    () =>
      Effect.gen(function* () {
        yield* inRuntime(seed)

        const run = yield* inRuntime(
          Effect.gen(function* () {
            const store = yield* ProgramRunStore
            yield* Effect.provide(
              deployedLoop({
                workspaceId,
                digest: loopDigest,
                loopSlug: 'rpc-contract',
                manifest: { id: 'rpc-contract', capabilities: [], checkout: 'none' },
                bundle: 'fixture'
              }),
              kitmanDb
            )

            return yield* store.admit({
              workspaceId,
              teamId,
              loop: 'rpc-contract',
              input: {},
              actor: { actorType: 'human', actorId: 'user-1' },
              requestedByUserId: 'user-1'
            })
          })
        )

        const rpc = yield* rpcClient
        const authorized = <A, E, R>(effect: Effect.Effect<A, E, R>) => RpcClient.withHeaders(effect, headers)

        const ask = (key: string) =>
          authorized(
            rpc.Claim({
              runnerReplicaId: replicaId,
              capacitySlot: 'slot-1',
              pool: 'io',
              idempotencyKey: `${id}-${key}`
            })
          )

        const untaken = (yield* ask('untaken')).workUnit

        if (untaken === undefined) return yield* new TestFailure({ message: 'expected a Work Unit to give back' })
        const { leaseExpiresAt: _expires, lastHeartbeatAt: _heartbeat, ...untakenLease } = untaken.lease
        const giveBack = authorized(rpc.Release({ workUnitId: untaken.id, lease: untakenLease, unstarted: true }))
        yield* giveBack

        const claimed = yield* ask('claim')
        // Its lease has ended, so giving it back again leaves the new one alone.
        yield* giveBack

        const work = claimed.workUnit

        if (work?.kind !== 'orchestration' || work.runId !== run.id)
          return yield* new TestFailure({ message: "expected the Run's orchestration Work Unit" })

        const capacity = (ioConcurrency: number) =>
          inRuntime(
            Effect.flatMap(Db, db =>
              db
                .update(runnerReplicas)
                .set({ capacityJson: { ioConcurrency, computeConcurrency: 2 } })
                .where(eq(runnerReplicas.id, replicaId))
            )
          )

        // Capacity is live leases: a full replica has no work for another slot, but keeps a slot's own retried claim.
        yield* capacity(1)

        const full = yield* authorized(
          rpc.Claim({
            runnerReplicaId: replicaId,
            capacitySlot: 'slot-2',
            pool: 'io',
            idempotencyKey: `${id}-full-claim`
          })
        )

        expect(full.workUnit).toBeUndefined()

        const retried = yield* authorized(
          rpc.Claim({ runnerReplicaId: replicaId, capacitySlot: 'slot-1', pool: 'io', idempotencyKey: `${id}-claim` })
        )

        expect(retried.workUnit?.id).toBe(work.id)
        yield* capacity(2)

        const lease = {
          leaseOwnerId: work.lease.leaseOwnerId,
          runnerReplicaId: work.lease.runnerReplicaId,
          leaseId: work.lease.leaseId,
          attempt: work.lease.attempt,
          fencingToken: work.lease.fencingToken,
          capacitySlot: work.lease.capacitySlot
        }

        const signals = yield* authorized(
          Stream.runCollect(
            Stream.takeUntil(rpc.Signals({ runnerReplicaId: replicaId }), Predicate.isTagged('Canceled'))
          )
        ).pipe(Effect.timeout('10 seconds'), Effect.forkChild)

        yield* Effect.sleep('200 millis')
        yield* inRuntime(cancelCommand(run.id))

        const received = yield* Fiber.join(signals)

        expect(received[0]).toEqual(WorkAvailable.make({}))
        expect(received.at(-1)).toEqual(Canceled.make({ workUnitId: work.id, leaseId: work.lease.leaseId }))

        expect(yield* authorized(rpc.Heartbeat({ workUnitId: work.id, lease }))).toEqual({
          settled: false,
          networkRevision: expect.any(String)
        })

        const stale = yield* Effect.flip(
          authorized(rpc.Heartbeat({ workUnitId: work.id, lease: { ...lease, fencingToken: 'stale-fence' } }))
        )

        expect(stale).toBeInstanceOf(RunnerRpcError)
        expect(stale.status).toBe(409)

        const completion = {
          workUnitId: work.id,
          lease,
          idempotencyKey: `${work.id}:${lease.fencingToken}`,
          outcome: { status: 'canceled' as const, failureSummary: 'Cancellation requested' }
        }

        yield* authorized(rpc.Complete(completion))
        yield* authorized(rpc.Complete(completion))

        expect(yield* authorized(rpc.Heartbeat({ workUnitId: work.id, lease }))).toEqual({ settled: true })
      }).pipe(Effect.scoped),
    30_000
  )

  it.live(
    "a Kit Run's program credential writes its own journal, and nothing else",
    () =>
      Effect.gen(function* () {
        const bundle = new TextEncoder().encode(`${id}:package`)
        const digest = digestSha256(bundle, 'hex')

        const run = yield* inRuntime(
          Effect.gen(function* () {
            const packages = yield* KitStore
            yield* packages.uploadBundle({ bundle, digest })
            yield* packages.deploy({
              workspaceId,
              teamId,
              name: `@acme/${id}`,
              digest,
              declarations: {
                loops: [
                  {
                    id: 'packaged',
                    title: 'Packaged',
                    input: {},
                    output: {},
                    agents: {},
                    checkout: 'none',
                    when: [],
                    offers: [],
                    capabilities: []
                  }
                ],
                agents: {}
              },
              protocolVersion: 1,
              provenance: { clean: true },
              expectedVersion: null,
              actor: { actorType: 'human', actorId: 'user-1', userId: 'user-1' }
            })

            return yield* (yield* ProgramRunStore).admit({
              workspaceId,
              teamId,
              loop: 'packaged',
              input: {},
              actor: { actorType: 'human', actorId: 'user-1' },
              requestedByUserId: 'user-1'
            })
          })
        )

        const runner = yield* rpcClient
        const asRunner = <A, E, R>(effect: Effect.Effect<A, E, R>) => RpcClient.withHeaders(effect, headers)

        const claimed = yield* asRunner(
          runner.Claim({
            runnerReplicaId: replicaId,
            capacitySlot: 'slot-2',
            pool: 'io',
            idempotencyKey: `${id}-package-claim`
          })
        )

        const work = claimed.workUnit

        if (work?.kind !== 'orchestration' || work.runId !== run.id || work.program === undefined)
          return yield* new TestFailure({ message: "expected the Kit Run's orchestration Work Unit" })

        expect(work.loopDigest).toBe(digest)
        expect(work.program.loopId).toBe('packaged')

        const lease = {
          workUnitId: work.id,
          leaseOwnerId: work.lease.leaseOwnerId,
          runnerReplicaId: work.lease.runnerReplicaId,
          leaseId: work.lease.leaseId,
          attempt: work.lease.attempt,
          fencingToken: work.lease.fencingToken,
          capacitySlot: work.lease.capacitySlot
        }

        const { workUnitId: _, ...held } = lease
        const program = yield* rpcClient

        const asProgram = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          RpcClient.withHeaders(effect, {
            authorization: `Bearer ${work.program?.credential}`,
            'x-kitman-runner-id': runnerId,
            'x-kitman-rpc-protocol': '1'
          })

        const status = <A, R>(effect: Effect.Effect<A, RunnerRpcError, R>) =>
          Effect.map(Effect.flip(asProgram(effect)), error => error.status)

        const record = (name: string, forLease = lease) =>
          program.RecordActivity({ lease: forLease, name, attempt: 1, exit: journalSuccess(null) })

        yield* asProgram(record('first'))

        expect(yield* status(record('elsewhere', { ...lease, workUnitId: `${id}-other` }))).toBe(403)
        expect(
          yield* status(
            program.Claim({
              runnerReplicaId: replicaId,
              capacitySlot: 'slot-3',
              pool: 'io',
              idempotencyKey: `${id}-program-claim`
            })
          )
        ).toBe(403)
        expect(yield* status(program.Heartbeat({ workUnitId: work.id, lease: held }))).toBe(403)

        // The replica is checked before the Work Unit, though a lease call reads both at once.
        const unknown = yield* Effect.flip(
          asRunner(
            runner.Heartbeat({
              workUnitId: `${id}-missing-unit`,
              lease: { ...held, runnerReplicaId: `${id}-missing-replica` }
            })
          )
        )

        expect({ status: unknown.status, message: unknown.message }).toEqual({
          status: 404,
          message: 'RunnerReplica not found'
        })
        expect(
          (yield* Effect.flip(asRunner(runner.Heartbeat({ workUnitId: `${id}-missing-unit`, lease: held })))).message
        ).toBe('Work Unit not found')

        yield* asRunner(runner.Release({ workUnitId: work.id, lease: held }))

        expect(yield* status(record('after-release'))).toBe(403)
      }).pipe(Effect.scoped),
    30_000
  )

  it.live('a program the Runner reports canceled lets its claims go, and one it reports failed keeps them', () =>
    Effect.gen(function* () {
      const rpc = yield* rpcClient
      const authorized = <A, E, R>(effect: Effect.Effect<A, E, R>) => RpcClient.withHeaders(effect, headers)
      const digest = digestSha256(`${id}:claiming`, 'hex')

      yield* inRuntime(
        Effect.provide(
          deployedLoop({
            workspaceId,
            digest,
            loopSlug: 'rpc-claiming',
            manifest: { id: 'rpc-claiming', capabilities: ['claim'], checkout: 'none' },
            bundle: 'fixture'
          }),
          kitmanDb
        )
      )

      const heldAfter = (status: 'canceled' | 'failed') =>
        Effect.gen(function* () {
          const run = yield* inRuntime(
            Effect.flatMap(ProgramRunStore, store =>
              store.admit({
                workspaceId,
                teamId,
                loop: 'rpc-claiming',
                input: {},
                actor: { actorType: 'human', actorId: 'user-1' },
                requestedByUserId: 'user-1'
              })
            )
          )

          let claimed = yield* authorized(
            rpc.Claim({
              runnerReplicaId: replicaId,
              capacitySlot: `slot-${status}`,
              pool: 'io',
              idempotencyKey: createId()
            })
          )

          let work: Extract<NonNullable<typeof claimed.workUnit>, { readonly kind: 'orchestration' }> | undefined

          for (let tries = 0; work === undefined && tries < 10; tries++) {
            if (claimed.workUnit?.kind === 'orchestration' && claimed.workUnit.runId === run.id) work = claimed.workUnit
            else
              claimed = yield* authorized(
                rpc.Claim({
                  runnerReplicaId: replicaId,
                  capacitySlot: `slot-${status}`,
                  pool: 'io',
                  idempotencyKey: createId()
                })
              )
          }

          if (work === undefined) return yield* new TestFailure({ message: "expected the Run's orchestration" })

          const lease = {
            leaseOwnerId: work.lease.leaseOwnerId,
            runnerReplicaId: work.lease.runnerReplicaId,
            leaseId: work.lease.leaseId,
            attempt: work.lease.attempt,
            fencingToken: work.lease.fencingToken,
            capacitySlot: work.lease.capacitySlot
          }

          yield* authorized(
            rpc.ClaimResource({
              lease: { ...lease, workUnitId: work.id },
              step: 'deploy',
              deferredName: 'claim/deploy',
              resource: `deploy-${status}-${createId().slice(-8)}`.toLowerCase(),
              action: 'claim'
            })
          )
          yield* authorized(
            rpc.Complete({
              workUnitId: work.id,
              lease,
              idempotencyKey: `${work.id}:${lease.fencingToken}`,
              outcome: { status, failureSummary: `Program ${status}` }
            })
          )

          return yield* inRuntime(
            Effect.flatMap(Db, db => db.select().from(resourceClaims).where(eq(resourceClaims.runId, run.id)))
          )
        })

      expect(yield* heldAfter('canceled')).toEqual([])
      expect(yield* heldAfter('failed')).toEqual([expect.objectContaining({ keptReason: 'Program failed' })])
    }).pipe(Effect.scoped)
  )

  it.live("lists a Workspace's Runners with each one's own Team grants", () =>
    Effect.gen(function* () {
      const workspace = `${id}-grants`
      const now = toDate(wallClockMillis())
      const [one, two, three] = ['one', 'two', 'three'].map(name => `${workspace}-team-${name}`)
      const [selected, other, open] = ['selected', 'other', 'open'].map(name => `${workspace}-runner-${name}`)

      if (one === undefined || two === undefined || three === undefined)
        return yield* new TestFailure({ message: 'no Teams' })

      if (selected === undefined || other === undefined || open === undefined)
        return yield* new TestFailure({ message: 'no Runners' })

      const listed = yield* inRuntime(
        Effect.gen(function* () {
          const db = yield* Db

          yield* db.insert(organizations).values({ id: workspace, name: workspace, slug: workspace, createdAt: now })
          yield* db.insert(teams).values(
            [one, two, three].map(team => ({
              id: team,
              organizationId: workspace,
              name: team,
              createdAt: now,
              updatedAt: now
            }))
          )
          yield* db.insert(agentHosts).values({ id: `${workspace}-host`, createdAt: now, updatedAt: now })
          yield* db.insert(agents).values(
            [selected, other, open].map(runner => ({
              id: `${runner}-agent`,
              name: 'runner',
              hostId: `${workspace}-host`,
              mode: 'autonomous',
              publicKey: '{}',
              createdAt: now,
              updatedAt: now
            }))
          )
          yield* db.insert(runners).values(
            [selected, other, open].map(runner => ({
              id: runner,
              workspaceId: workspace,
              agentIdentityId: `${runner}-agent`,
              scopeKind: 'workspace',
              teamAccessMode: runner === open ? 'all' : 'selected',
              name: runner,
              status: 'active',
              capabilitiesJson: capabilities,
              credentialProvisionedAt: now,
              createdAt: now,
              updatedAt: now
            }))
          )
          yield* db.insert(runnerTeamGrants).values(
            [
              [selected, one],
              [selected, two],
              [other, three]
            ].map(([runnerId = '', teamId = '']) => ({
              id: `${runnerId}-${teamId}`,
              runnerId,
              workspaceId: workspace,
              teamId,
              createdAt: now,
              updatedAt: now
            }))
          )

          return yield* (yield* RunnerService).list(
            { actorType: 'human', actorId: 'user-1', userId: 'user-1' },
            workspace
          )
        })
      )

      expect(Object.fromEntries(listed.items.map(runner => [runner.id, runner.teamGrantIds.toSorted()]))).toEqual({
        [selected]: [one, two],
        [other]: [three],
        [open]: []
      })
    })
  )

  it.live('lets a personal Runner’s owner choose its default Harness, used while the Runner offers it', () =>
    Effect.gen(function* () {
      const workspace = `${id}-harness`
      const runner = `${workspace}-runner`
      const owner = { actorType: 'human' as const, actorId: `${workspace}-owner`, userId: `${workspace}-owner` }
      const other = { actorType: 'human' as const, actorId: `${workspace}-other`, userId: `${workspace}-other` }
      const now = toDate(wallClockMillis())

      const offer = (harnesses: readonly string[]) =>
        inRuntime(
          Effect.flatMap(Db, db =>
            db
              .update(runners)
              .set({ capabilitiesJson: { ...capabilities, harnesses } })
              .where(eq(runners.id, runner))
          )
        )

      const listed = inRuntime(
        Effect.flatMap(RunnerService, service => service.list(owner, workspace)).pipe(
          Effect.map(list => list.items.find(item => item.id === runner))
        )
      )

      const chosen = (actor: typeof owner, harness: 'pi' | 'claude' | 'codex' | null) =>
        Effect.flatMap(RunnerService, service =>
          service.setDefaultHarness === undefined
            ? Effect.die('setDefaultHarness is unavailable')
            : service.setDefaultHarness(actor, runner, { harness })
        )

      const choose = (actor: typeof owner, harness: 'pi' | 'claude' | 'codex' | null) =>
        inRuntime(chosen(actor, harness))

      yield* inRuntime(
        Effect.gen(function* () {
          const db = yield* Db

          yield* db.insert(organizations).values({ id: workspace, name: workspace, slug: workspace, createdAt: now })
          yield* db.insert(users).values(
            [owner, other].map(user => ({
              id: user.userId,
              name: user.userId,
              email: `${user.userId}@example.com`,
              emailVerified: true,
              createdAt: now,
              updatedAt: now
            }))
          )
          yield* db.insert(members).values({
            id: `${workspace}-member`,
            organizationId: workspace,
            userId: owner.userId,
            role: 'member',
            createdAt: now
          })
          yield* db.insert(agentHosts).values({ id: `${workspace}-host`, createdAt: now, updatedAt: now })
          yield* db.insert(agents).values({
            id: `${runner}-agent`,
            name: 'runner',
            hostId: `${workspace}-host`,
            mode: 'autonomous',
            publicKey: '{}',
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(runners).values({
            id: runner,
            workspaceId: workspace,
            agentIdentityId: `${runner}-agent`,
            scopeKind: 'personal',
            ownerUserId: owner.userId,
            teamAccessMode: 'all',
            name: runner,
            status: 'active',
            capabilitiesJson: { ...capabilities, harnesses: ['claude', 'pi', 'codex'] },
            credentialProvisionedAt: now,
            createdAt: now,
            updatedAt: now
          })
        })
      )

      expect((yield* listed)?.capabilities.defaultHarness).toBe('pi')

      expect(yield* choose(owner, 'codex')).toMatchObject({
        preferredHarness: 'codex',
        capabilities: { defaultHarness: 'codex' }
      })
      expect((yield* listed)?.capabilities.defaultHarness).toBe('codex')

      yield* offer(['claude'])
      expect(yield* listed).toMatchObject({ preferredHarness: 'codex', capabilities: { defaultHarness: 'claude' } })

      yield* offer([])
      expect((yield* listed)?.capabilities.defaultHarness).toBeUndefined()

      expect(yield* inRuntime(Effect.flip(chosen(other, 'pi')))).toMatchObject({ status: 403 })
      expect((yield* choose(owner, null)).preferredHarness).toBeUndefined()
    })
  )

  it.effect("reads the flight deck of the Workspace's active Runs, and refuses a named Run it cannot find", () =>
    Effect.gen(function* () {
      const admin = { actorType: 'human' as const, actorId: 'user-1', userId: 'user-1' }

      const [deck, missing] = yield* inRuntime(
        Effect.gen(function* () {
          const { getFlightDeck } = yield* RunnerService

          if (getFlightDeck === undefined) return yield* new TestFailure({ message: 'expected a flight deck' })

          return [
            yield* getFlightDeck(admin, workspaceId),
            yield* Effect.flip(getFlightDeck(admin, workspaceId, { runIds: [`${id}-missing-run`] }))
          ] as const
        })
      )

      expect(deck.runners.map(runner => runner.runnerId)).toContain(runnerId)
      expect(missing).toMatchObject({ message: 'Run not found' })
    })
  )

  it.effect('lists the named Runs’ Step Attempts in the Runs’ order, newest Step first in each', () =>
    Effect.gen(function* () {
      const admin = { actorType: 'human' as const, actorId: 'user-1', userId: 'user-1' }
      const [first, second] = [`${id}-deck-first`, `${id}-deck-second`]

      const deck = yield* inRuntime(
        Effect.gen(function* () {
          const db = yield* Db

          for (const runId of [first, second]) {
            yield* db.execute(sql`INSERT INTO runs (id, workspace_id, team_id, loop_id, status, trigger_json, state_json, resource_version, claimable)
              VALUES (${runId}, ${workspaceId}, ${teamId}, 'build', 'running', '{}', '{}', 1, false)`)

            for (const sequence of [1, 2])
              yield* db.execute(sql`INSERT INTO step_attempts
                  (id, workspace_id, team_id, run_id, step_key, sequence, attempt, required, input_manifest_json, execution_json)
                VALUES (${`${runId}-${sequence}`}, ${workspaceId}, ${teamId}, ${runId}, ${`step-${sequence}`}, ${sequence}, 1, true, '{}', '{}')`)
          }

          const { getFlightDeck } = yield* RunnerService

          if (getFlightDeck === undefined) return yield* new TestFailure({ message: 'expected a flight deck' })

          return yield* getFlightDeck(admin, workspaceId, { runIds: [second, first] })
        })
      )

      expect(deck.workUnits.map(unit => unit.workUnitId)).toEqual([
        `${second}-2`,
        `${second}-1`,
        `${first}-2`,
        `${first}-1`
      ])
    })
  )

  it.effect('records since when a replica has been live: across its heartbeats, once stale, and when it stops', () =>
    Effect.gen(function* () {
      const runner = {
        actorType: 'agent' as const,
        actorId: agentId,
        agentId,
        runnerId,
        workspaceId,
        activeWorkspaceId: workspaceId
      }

      const id = createId()
      const start = Date.parse('2030-01-02T00:00:00.000Z')
      const second = (seconds: number) => toDate(start + seconds * 1_000)

      const recorded = yield* inRuntime(
        Effect.gen(function* () {
          const service = yield* RunnerService
          const db = yield* Db
          yield* db.insert(runnerReplicas).values({ id, workspaceId, runnerId, name: id })

          const live = db
            .select({ since: runnerReplicas.liveSince, endedAt: runnerReplicas.liveEndedAt })
            .from(runnerReplicas)
            .where(eq(runnerReplicas.id, id))
            .pipe(Effect.map(([replica]) => replica))

          const beatAt = (seconds: number) =>
            Effect.gen(function* () {
              yield* TestClock.setTime(start + seconds * 1_000)
              yield* service.heartbeatReplica(runner, runnerId, id, { healthStatus: 'healthy' })

              return yield* live
            })

          const beats = [yield* beatAt(0), yield* beatAt(60), yield* beatAt(300)]
          yield* TestClock.setTime(start + 330_000)
          yield* service.stopReplica?.(runner, runnerId, id) ?? Effect.die('no stopReplica')

          return [...beats, yield* live]
        }).pipe(Effect.provide(TestClock.layer()))
      )

      expect(recorded).toEqual([
        { since: second(0), endedAt: null },
        { since: second(0), endedAt: null },
        { since: second(300), endedAt: null },
        { since: second(300), endedAt: second(330) }
      ])
    })
  )

  it.effect(
    'appends a heartbeat live event only when it changes what readers show, the last-seen minute included',
    () =>
      Effect.gen(function* () {
        const runner = {
          actorType: 'agent' as const,
          actorId: agentId,
          agentId,
          runnerId,
          workspaceId,
          activeWorkspaceId: workspaceId
        }

        const types = [LiveEventTypes.RunnerHeartbeatRecorded, LiveEventTypes.RunnerReplicaHeartbeatRecorded]
        const start = Date.parse('2030-01-01T00:00:10.000Z')

        const appended = yield* inRuntime(
          Effect.gen(function* () {
            const service = yield* RunnerService
            const db = yield* Db

            const count = db
              .select({ id: liveEventRows.id })
              .from(liveEventRows)
              .where(and(eq(liveEventRows.workspaceId, workspaceId), inArray(liveEventRows.type, types)))
              .pipe(Effect.map(rows => rows.length))

            const beat = (drainState: 'accepting' | 'draining') =>
              Effect.andThen(
                service.heartbeat(runner, runnerId, {}),
                service.heartbeatReplica(runner, runnerId, replicaId, { healthStatus: 'healthy', drainState })
              )

            const counts: number[] = []
            yield* TestClock.setTime(start)
            counts.push(yield* count)
            yield* beat('accepting')
            counts.push(yield* count)
            yield* TestClock.setTime(start + 20_000)
            yield* beat('accepting')
            counts.push(yield* count)
            yield* beat('draining')
            counts.push(yield* count)
            yield* TestClock.setTime(start + 60_000)
            yield* beat('draining')
            counts.push(yield* count)

            return counts.map(total => total - (counts[0] ?? 0))
          }).pipe(Effect.provide(TestClock.layer()))
        )

        // A new minute: both; the same minute, nothing new: none; a drain: the replica's; the next minute: both.
        expect(appended).toEqual([0, 2, 2, 3, 5])
      })
  )

  it.live('takes the sizes a Runner reports, each once, whatever lease they came from', () =>
    Effect.gen(function* () {
      const repoBindingId = `${id}-sized`

      yield* inRuntime(
        Effect.flatMap(Db, db =>
          db.insert(repoBindings).values({
            id: repoBindingId,
            workspaceId,
            provider: 'github',
            host: 'github.com',
            owner: 'acme',
            name: repoBindingId,
            defaultTargetBranch: 'main',
            createdAt: toDate(wallClockMillis()),
            updatedAt: toDate(wallClockMillis())
          })
        )
      )

      const rpc = yield* rpcClient

      const size = (sizeId: string, environment: string): ReportedSize => ({
        id: `${id}-${sizeId}`,
        environment,
        repoBindingId,
        workUnitId: 'unit-1',
        work: { kind: 'agent' },
        peakMemoryMib: 900,
        cpuMillis: 1000,
        durationMillis: 2000,
        partial: false,
        endedAt: toDate(wallClockMillis()).toISOString()
      })

      const report = (sizes: readonly ReportedSize[]) => RpcClient.withHeaders(rpc.ReportSizes({ sizes }), headers)

      yield* report([size('one', 'lost')])
      yield* report([size('one', 'lost'), size('two', 'fresh')])

      const stored = yield* inRuntime(Effect.flatMap(Db, db => sizesOf(db, { runnerId, workspaceIds: [workspaceId] })))

      expect(stored.items).toMatchObject([{ repository: { repoBindingId }, work: { kind: 'agent' }, sizes: 2 }])
    }).pipe(Effect.scoped)
  )

  it.live('takes each state of an Environment made without a claim once', () =>
    Effect.gen(function* () {
      const repoBindingId = `${id}-unclaimed`
      const now = toDate(wallClockMillis())

      yield* inRuntime(
        Effect.flatMap(Db, db =>
          db.insert(repoBindings).values({
            id: repoBindingId,
            workspaceId,
            provider: 'github',
            host: 'github.com',
            owner: 'acme',
            name: repoBindingId,
            defaultTargetBranch: 'main',
            createdAt: now,
            updatedAt: now
          })
        )
      )

      const rpc = yield* rpcClient
      const made = { id: `${id}-made`, kind: 'preparation', repoBindingId } as const
      const [first, second] = [toDate(now.getTime() - 2000).toISOString(), toDate(now.getTime() - 1000).toISOString()]

      const report = (reported: ReportedUnclaimedEnvironment) =>
        RpcClient.withHeaders(rpc.ReportUnclaimedEnvironment(reported), headers)

      const listed = inRuntime(
        Effect.flatMap(Db, db => unclaimedEnvironmentsOf(db, { runnerId, workspaceIds: [workspaceId] }))
      )

      yield* report({ ...made, state: 'wanted', at: first })
      yield* report({ ...made, state: 'wanted', at: second })
      expect((yield* listed).items).toMatchObject([{ state: 'wanted', since: first }])

      yield* report({ ...made, state: 'started', environment: 'vm-1', at: second })
      expect((yield* listed).items).toMatchObject([{ state: 'running', since: second }])

      yield* report({ ...made, state: 'ended', at: second })
      expect(yield* listed).toEqual({ items: [], hidden: 0 })
    }).pipe(Effect.scoped)
  )

  it.live('takes how the Environments of a Runner ended', () =>
    Effect.gen(function* () {
      const workUnitId = `${id}-environments`

      yield* inRuntime(
        Effect.gen(function* () {
          const db = yield* Db

          const run = yield* (yield* ProgramRunStore).admit({
            workspaceId,
            teamId,
            loop: 'rpc-contract',
            input: {},
            actor: { actorType: 'human', actorId: 'user-1' },
            requestedByUserId: 'user-1'
          })

          yield* db.insert(workUnits).values({
            id: workUnitId,
            workspaceId,
            teamId,
            runId: run.id,
            kind: 'verification'
          })
        })
      )

      const rpc = yield* rpcClient
      const end = { workUnitId, backend: 'vm' as const }

      yield* RpcClient.withHeaders(
        rpc.ReportEnvironments({
          ends: [
            { ...end, environment: 'one', end: 'ended' },
            { ...end, environment: 'two', end: 'lost', loss: 'machine_restarted' }
          ]
        }),
        headers
      )

      expect(yield* inRuntime(Effect.flatMap(Db, db => environmentsOf(db, { runnerId })))).toMatchObject({
        runs: 1,
        environments: 2,
        lost: 1,
        losses: { machine_restarted: 1, unknown: 0 }
      })
    }).pipe(Effect.scoped)
  )

  it.live(
    'answers an entry Postgres refuses with a stable code, logs why without its content, and stores what follows',
    () => {
      const logged: unknown[] = []
      const capture = Logger.make<unknown, void>(({ message }) => void logged.push(message))

      return Effect.gen(function* () {
        const attemptId = `${id}-refused-entry`

        yield* inRuntime(
          Effect.gen(function* () {
            const db = yield* Db
            const now = toDate(wallClockMillis())

            const run = yield* (yield* ProgramRunStore).admit({
              workspaceId,
              teamId,
              loop: 'rpc-contract',
              input: {},
              actor: { actorType: 'human', actorId: 'user-1' },
              requestedByUserId: 'user-1'
            })

            yield* db.insert(stepAttempts).values({
              id: attemptId,
              workspaceId,
              teamId,
              runId: run.id,
              stepKey: 'read',
              sequence: 1,
              required: true,
              attempt: 1,
              // SAFETY: a program Step's attempt; nothing here reads its manifest.
              inputManifestJson: {} as never,
              // SAFETY: nor its execution.
              executionJson: {} as never,
              status: 'running',
              deferredName: 'step/read',
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(workUnits).values({
              id: attemptId,
              workspaceId,
              teamId,
              runId: run.id,
              kind: 'agent_step',
              leaseOwnerId: runnerId,
              leaseRunnerReplicaId: replicaId
            })
          })
        )

        const rpc = yield* rpcClient

        const append = (sequence: number, output: string) =>
          RpcClient.withHeaders(
            rpc.AppendTranscript({
              workUnitId: attemptId,
              entries: [{ sequence, event: { kind: 'tool_result', callId: 'call-1', output } }]
            }),
            headers
          )

        const refused = yield* Effect.flip(append(143, 'tool output the agent read\u0000'))

        expect(refused).toMatchObject({
          code: 'runner_entry_refused',
          message: 'Kitman cannot store this entry',
          status: 422
        })

        const log = logged.flat().map(String).join('\n')

        expect(log).toContain('runner_rpc_failed')
        expect(log).toContain('insert into "transcript_entries"')
        expect(log).toContain('Postgres 22P05: unsupported Unicode escape sequence')
        expect(log).not.toContain('tool output the agent read')

        yield* append(144, 'what came next')

        const stored = yield* inRuntime(
          Effect.flatMap(Db, db =>
            db
              .select({ sequence: transcriptEntries.sequence })
              .from(transcriptEntries)
              .where(eq(transcriptEntries.stepAttemptId, attemptId))
          )
        )

        expect(stored).toEqual([{ sequence: 144 }])
      }).pipe(Effect.provide(Logger.layer([capture])), Effect.scoped)
    }
  )

  it.live(
    "holds an agent's read of its open Question until the Question closes, and no longer",
    () =>
      Effect.gen(function* () {
        const attemptId = `${id}-asking`
        const questionId = `${id}-question`
        const lease = { leaseId: `${id}-asking-lease`, fencingToken: '1' }

        const credential = yield* inRuntime(
          Effect.gen(function* () {
            const db = yield* Db
            const store = yield* ProgramRunStore
            const now = toDate(wallClockMillis())

            const run = yield* store.admit({
              workspaceId,
              teamId,
              loop: 'rpc-contract',
              input: {},
              actor: { actorType: 'human', actorId: 'user-1' },
              requestedByUserId: 'user-1'
            })

            yield* db.insert(stepAttempts).values({
              id: attemptId,
              workspaceId,
              teamId,
              runId: run.id,
              stepKey: 'grill',
              sequence: 1,
              required: true,
              attempt: 1,
              // SAFETY: a program Step's attempt; nothing here reads its manifest.
              inputManifestJson: {} as never,
              // SAFETY: nor its execution.
              executionJson: {} as never,
              status: 'waiting',
              deferredName: 'step/grill',
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(workUnits).values({
              id: attemptId,
              workspaceId,
              teamId,
              runId: run.id,
              kind: 'agent_step',
              leaseOwnerId: runnerId,
              leaseRunnerReplicaId: replicaId,
              leaseExpiresAt: toDate(wallClockMillis() + 60_000),
              ...lease
            })
            yield* db.insert(questions).values({
              id: questionId,
              workspaceId,
              teamId,
              runId: run.id,
              stepKey: 'grill',
              waitId: `${id}-wait`,
              prompt: 'Which identity provider?',
              // SAFETY: the agent's read returns the Question; nothing here routes it to a responder.
              responderPolicyJson: {} as never,
              status: 'open',
              stepAttemptId: attemptId,
              createdAt: now,
              updatedAt: now
            })

            return mintStepCredential(yield* stepCredentialSecret, { stepAttemptId: attemptId, ...lease })
          })
        )

        const read = (wait: Duration.Duration) =>
          inRuntime(
            Effect.gen(function* () {
              const { stepQuestion } = yield* RunnerService

              if (stepQuestion === undefined) return yield* new TestFailure({ message: 'no stepQuestion' })

              return yield* stepQuestion(attemptId, credential, questionId, wait)
            })
          ).pipe(Effect.timed)

        // Unanswered, the read waits out its second.
        const [unanswered, open] = yield* read(Duration.seconds(1))

        expect(open.status).toBe('open')
        expect(Duration.toMillis(unanswered)).toBeGreaterThanOrEqual(1_000)

        const waiting = yield* Effect.forkChild(read(Duration.seconds(8)))
        yield* Effect.sleep('300 millis')
        yield* inRuntime(
          Effect.gen(function* () {
            yield* (yield* Db)
              .update(questions)
              .set({
                status: 'answered',
                answerJson: {
                  value: 'Okta',
                  answeredByUserId: 'user-1',
                  answeredAt: toIso(wallClockMillis()),
                  idempotencyKey: `${id}-answer`
                },
                updatedAt: toDate(wallClockMillis())
              })
              .where(eq(questions.id, questionId))
          })
        )

        const [answeredAfter, answered] = yield* Fiber.join(waiting)

        expect(answered).toMatchObject({ status: 'answered', answer: { value: 'Okta' } })
        expect(Duration.toMillis(answeredAfter)).toBeLessThan(4_000)
      }),
    20_000
  )

  it.live("refuses an agent's Question without a recommendation, and takes the recommendation as its default", () =>
    Effect.gen(function* () {
      const attemptId = `${id}-recommending`
      const lease = { leaseId: `${id}-recommending-lease`, fencingToken: '1' }

      const credential = yield* inRuntime(
        Effect.gen(function* () {
          const db = yield* Db
          const store = yield* ProgramRunStore
          const now = toDate(wallClockMillis())

          const run = yield* store.admit({
            workspaceId,
            teamId,
            loop: 'rpc-contract',
            input: {},
            actor: { actorType: 'human', actorId: 'user-1' },
            requestedByUserId: 'user-1'
          })

          yield* db.insert(stepAttempts).values({
            id: attemptId,
            workspaceId,
            teamId,
            runId: run.id,
            stepKey: 'grill',
            sequence: 1,
            required: true,
            attempt: 1,
            // SAFETY: a program Step's attempt; nothing here reads its manifest.
            inputManifestJson: {} as never,
            // SAFETY: nor its execution.
            executionJson: {} as never,
            status: 'waiting',
            deferredName: 'step/grill',
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(workUnits).values({
            id: attemptId,
            workspaceId,
            teamId,
            runId: run.id,
            kind: 'agent_step',
            leaseOwnerId: runnerId,
            leaseRunnerReplicaId: replicaId,
            leaseExpiresAt: toDate(wallClockMillis() + 60_000),
            ...lease
          })

          return mintStepCredential(yield* stepCredentialSecret, { stepAttemptId: attemptId, ...lease })
        })
      )

      const ask = (question: StepQuestion) =>
        Effect.gen(function* () {
          const { askFromStep } = yield* RunnerService

          if (askFromStep === undefined) return yield* new TestFailure({ message: 'no askFromStep' })

          return yield* askFromStep(attemptId, credential, question)
        })

      const refused = yield* inRuntime(
        Effect.flip(ask({ prompt: 'Which identity provider?', options: ['Okta', 'Entra'] }))
      )

      expect(refused).toMatchObject({ code: 'question_needs_recommendation' })
      expect(refused.message).toContain('Add `recommended`')

      const asked = yield* inRuntime(
        ask({
          prompt: 'Which identity provider?',
          options: [{ value: 'Okta', description: 'What the team signs in with today.' }, 'Entra'],
          recommended: 'Okta',
          recommendationReason: 'The team already uses it.'
        })
      )

      expect(asked).toMatchObject({
        status: 'open',
        options: ['Okta', 'Entra'],
        optionDescriptions: { Okta: 'What the team signs in with today.' },
        recommended: 'Okta',
        recommendationReason: 'The team already uses it.',
        default: 'Okta'
      })
      expect(asked.defaultAt).toBeUndefined()

      yield* inRuntime(
        Effect.gen(function* () {
          const db = yield* Db

          yield* db
            .update(runs)
            .set({
              triggerJson: {
                event: 'schedule.fired',
                eventId: `${id}-recommending-schedule`,
                occurredAt: toIso(wallClockMillis()),
                metadata: { requestedByUserId: 'user-1' }
              }
            })
            .where(eq(runs.id, asked.runId))
        })
      )

      const unattended = yield* inRuntime(
        ask({
          prompt: 'Which identity provider?',
          options: ['Okta', 'Entra'],
          recommended: 'Okta',
          recommendationReason: 'The team already uses it.'
        })
      )

      expect(unattended).toMatchObject({ status: 'answered', answer: { value: 'Okta', byDefault: true } })
    })
  )

  it.live("never leaves an unattended agent's Question waiting on a person when the Team delivers in full auto", () =>
    Effect.gen(function* () {
      /** An agent Step of a Run a person started, or of one a Schedule started when `attended` is false. */
      const agentStep = (name: string, attended: boolean) =>
        inRuntime(
          Effect.gen(function* () {
            const db = yield* Db
            const store = yield* ProgramRunStore
            const now = toDate(wallClockMillis())
            const attemptId = `${id}-${name}`
            const lease = { leaseId: `${attemptId}-lease`, fencingToken: '1' }

            const run = yield* store.admit({
              workspaceId,
              teamId,
              loop: 'rpc-contract',
              input: {},
              actor: { actorType: 'human', actorId: 'user-1' },
              requestedByUserId: 'user-1'
            })

            if (!attended)
              yield* db
                .update(runs)
                .set({
                  triggerJson: {
                    event: 'schedule.fired',
                    eventId: `${attemptId}-schedule`,
                    occurredAt: toIso(wallClockMillis()),
                    metadata: {}
                  }
                })
                .where(eq(runs.id, run.id))

            yield* db.insert(stepAttempts).values({
              id: attemptId,
              workspaceId,
              teamId,
              runId: run.id,
              stepKey: 'ci-fix:1',
              sequence: 1,
              required: true,
              attempt: 1,
              // SAFETY: a program Step's attempt; nothing here reads its manifest.
              inputManifestJson: {} as never,
              // SAFETY: nor its execution.
              executionJson: {} as never,
              status: 'waiting',
              deferredName: 'step/ci-fix:1',
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(workUnits).values({
              id: attemptId,
              workspaceId,
              teamId,
              runId: run.id,
              kind: 'agent_step',
              leaseOwnerId: runnerId,
              leaseRunnerReplicaId: replicaId,
              leaseExpiresAt: toDate(wallClockMillis() + 60_000),
              ...lease
            })

            const credential = mintStepCredential(yield* stepCredentialSecret, { stepAttemptId: attemptId, ...lease })

            return {
              attemptId,
              ask: (question: StepQuestion) =>
                inRuntime(
                  Effect.gen(function* () {
                    const { askFromStep } = yield* RunnerService

                    if (askFromStep === undefined) return yield* new TestFailure({ message: 'no askFromStep' })

                    return yield* askFromStep(attemptId, credential, question)
                  })
                )
            }
          })
        )

      const delivery = (value: 'gated' | 'auto') =>
        inRuntime(
          Effect.flatMap(Db, db =>
            db
              .insert(teamDeliverySettings)
              .values({ teamId, workspaceId, delivery: value })
              .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { delivery: value } })
          )
        )

      const merging = 'The branch is 100 commits behind with 10 conflicting files. Merge and resolve here?'

      yield* Effect.gen(function* () {
        const gated = yield* agentStep('gated-question', true)

        yield* delivery('gated')

        // A gated Team keeps an attended Run's Question for a person.
        expect(
          yield* gated.ask({
            prompt: merging,
            options: ['Merge and resolve here', 'Leave it for a base sync'],
            recommended: 'Leave it for a base sync',
            recommendationReason: 'A base sync settles the conflicts with the whole target in view.'
          })
        ).toMatchObject({ status: 'open', default: 'Leave it for a base sync' })

        yield* delivery('auto')

        const attendedStep = yield* agentStep('attended-full-auto-question', true)

        // A full-auto Team still leaves the Questions of a Run a person started to that person.
        const kept = yield* attendedStep.ask({
          prompt: merging,
          options: ['Merge and resolve here', 'Leave it for a base sync'],
          recommended: 'Leave it for a base sync',
          recommendationReason: 'A base sync settles the conflicts with the whole target in view.'
        })

        expect(kept).toMatchObject({ status: 'open', default: 'Leave it for a base sync' })
        expect(kept.defaultAt).toBeUndefined()
        expect(
          yield* attendedStep.ask({
            prompt: 'What is the name of the deploy token Secret?',
            informationOnly: true,
            recommendationReason: 'Only a person knows what the Secret is called.'
          })
        ).toMatchObject({ status: 'open' })

        const step = yield* agentStep('full-auto-question', false)

        // A Question with a default, its recommended option, takes it at once.
        expect(
          yield* step.ask({
            prompt: merging,
            options: ['Merge and resolve here', 'Leave it for a base sync'],
            recommended: 'Leave it for a base sync',
            recommendationReason: 'A base sync settles the conflicts with the whole target in view.'
          })
        ).toMatchObject({ status: 'answered', answer: { value: 'Leave it for a base sync', byDefault: true } })

        // A free-text Question takes the answer it recommends.
        expect(
          yield* step.ask({
            prompt: 'Which branch should the fix target?',
            recommended: 'main',
            recommendationReason: 'The ChangeRequest targets main.'
          })
        ).toMatchObject({ status: 'answered', answer: { value: 'main', byDefault: true } })

        const stuck = yield* agentStep('unanswerable-question', false)

        // One with nothing to take ends the Step, with its text in the reason the Loop reads.
        const asked = yield* stuck.ask({
          prompt: 'What is the name of the deploy token Secret?',
          informationOnly: true,
          recommendationReason: 'Only a person knows what the Secret is called.'
        })

        expect(asked).toMatchObject({
          status: 'no_longer_needed',
          closedBecause: 'withdrawn',
          prompt: 'What is the name of the deploy token Secret?'
        })

        const [ended] = yield* inRuntime(
          Effect.flatMap(Db, db =>
            db
              .select({ status: stepAttempts.status, failureSummary: stepAttempts.failureSummary })
              .from(stepAttempts)
              .where(eq(stepAttempts.id, stuck.attemptId))
          )
        )

        expect(ended?.status).toBe('failed')
        expect(isUnansweredQuestion(ended?.failureSummary ?? '')).toBe(true)
        expect(ended?.failureSummary).toContain('What is the name of the deploy token Secret?')
      }).pipe(
        Effect.ensuring(
          Effect.orDie(
            inRuntime(
              Effect.flatMap(Db, db => db.delete(teamDeliverySettings).where(eq(teamDeliverySettings.teamId, teamId)))
            )
          )
        )
      )
    })
  )
  it.live(
    'parks a Step whose Output is refused after its repair on a Question, and lets it submit again once answered',
    () =>
      Effect.gen(function* () {
        /** An agent Step with a brief, of a Run a person started, or of one a Schedule started when `attended` is false. */
        const agentStep = (name: string, attended: boolean) =>
          inRuntime(
            Effect.gen(function* () {
              const db = yield* Db
              const store = yield* ProgramRunStore
              const now = toDate(wallClockMillis())
              const attemptId = `${id}-${name}`
              const lease = { leaseId: `${attemptId}-lease`, fencingToken: '1' }

              const run = yield* store.admit({
                workspaceId,
                teamId,
                loop: 'rpc-contract',
                input: {},
                actor: { actorType: 'human', actorId: 'user-1' },
                requestedByUserId: 'user-1'
              })

              if (!attended)
                yield* db
                  .update(runs)
                  .set({
                    triggerJson: {
                      event: 'schedule.fired',
                      eventId: `${attemptId}-schedule`,
                      occurredAt: toIso(wallClockMillis()),
                      metadata: {}
                    }
                  })
                  .where(eq(runs.id, run.id))

              yield* db.insert(stepAttempts).values({
                id: attemptId,
                workspaceId,
                teamId,
                runId: run.id,
                stepKey: 'implement',
                sequence: 1,
                required: true,
                attempt: 1,
                // SAFETY: a program Step's attempt; nothing here reads its manifest.
                inputManifestJson: {} as never,
                // SAFETY: nor its execution.
                executionJson: {} as never,
                // SAFETY: submitting an Output reads only the brief's Output schema.
                briefJson: {
                  stepAttemptId: attemptId,
                  harness: 'codex',
                  prompt: 'Implement it.',
                  outputSchema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] }
                } as never,
                status: 'waiting',
                deferredName: 'step/implement',
                createdAt: now,
                updatedAt: now
              })
              yield* db.insert(workUnits).values({
                id: attemptId,
                workspaceId,
                teamId,
                runId: run.id,
                kind: 'agent_step',
                leaseOwnerId: runnerId,
                leaseRunnerReplicaId: replicaId,
                leaseExpiresAt: toDate(wallClockMillis() + 60_000),
                ...lease
              })

              const credential = mintStepCredential(yield* stepCredentialSecret, { stepAttemptId: attemptId, ...lease })

              return {
                attemptId,
                submit: (output: { readonly summary?: string }) =>
                  inRuntime(
                    Effect.gen(function* () {
                      const { submitStepOutput } = yield* RunnerService

                      if (submitStepOutput === undefined)
                        return yield* new TestFailure({ message: 'no submitStepOutput' })

                      return yield* submitStepOutput(attemptId, credential, output)
                    })
                  ),
                status: inRuntime(
                  Effect.flatMap(Db, db =>
                    db
                      .select({ status: stepAttempts.status, failureSummary: stepAttempts.failureSummary })
                      .from(stepAttempts)
                      .where(eq(stepAttempts.id, attemptId))
                  )
                ).pipe(Effect.map(([row]) => row))
              }
            })
          )

        const refused = { summary: 'The harness logs in with password: hunter22 on the host.' }

        const step = yield* agentStep('refused-output', true)

        expect(yield* step.submit(refused)).toMatchObject({ status: 'rejected', submissionsLeft: 1 })

        const parked = yield* step.submit(refused)

        expect(parked).toMatchObject({
          status: 'parked',
          message: expect.stringContaining('credential-assignment'),
          question: { status: 'open', freeText: true, stepKey: 'implement' }
        })
        const prompt = parked.status === 'parked' ? parked.question.prompt : ''

        expect(prompt).toContain('output.summary looks like a credential')
        expect(prompt).not.toContain('hunter22')
        expect(yield* step.status).toMatchObject({ status: 'waiting' })

        const questionId = parked.status === 'parked' ? parked.question.id : ''

        yield* inRuntime(
          Effect.flatMap(Db, db =>
            db
              .update(questions)
              .set({
                status: 'answered',
                answerJson: {
                  value: 'Write <password> instead.',
                  answeredByUserId: 'user-1',
                  answeredAt: toIso(wallClockMillis()),
                  idempotencyKey: `${questionId}-answer`
                },
                updatedAt: toDate(wallClockMillis())
              })
              .where(eq(questions.id, questionId))
          )
        )

        // Once answered, the agent has a submission and its repair again; a Step parks on a refusal only once.
        expect(yield* step.submit(refused)).toMatchObject({ status: 'rejected', submissionsLeft: 1 })
        expect(yield* step.submit(refused)).toMatchObject({ status: 'failed' })
        expect(yield* step.status).toMatchObject({
          status: 'failed',
          failureSummary: expect.stringContaining('Invalid Output after one repair')
        })

        const corrected = yield* agentStep('corrected-output', true)

        expect(yield* corrected.submit(refused)).toMatchObject({ status: 'rejected' })
        expect(yield* corrected.submit(refused)).toMatchObject({ status: 'parked' })
        expect(
          yield* corrected.submit({ summary: 'The harness logs in with password: <password> on the host.' })
        ).toEqual({
          status: 'accepted'
        })

        // An unattended Run's refusal takes no default either: it waits on a person, so the Step is needs-you.
        const unattended = yield* agentStep('unattended-refused-output', false)

        expect(yield* unattended.submit(refused)).toMatchObject({ status: 'rejected' })
        const unattendedParked = yield* unattended.submit(refused)

        expect(unattendedParked).toMatchObject({
          status: 'parked',
          question: { status: 'open', responderPolicy: { eligibleMemberIds: [], allowWorkspaceAdmins: true } }
        })
        // Nobody requested it, so its admins answer; `/output` still returns the Question rather than refusing it.
        expect(standardResponse(StepOutputSubmissionResult)['~standard'].validate(unattendedParked)).not.toHaveProperty(
          'issues'
        )
        expect(yield* unattended.status).toMatchObject({ status: 'waiting' })

        // Nor does full auto end it: Kitman's refusal is no agent Question a full-auto Run skips.
        yield* inRuntime(
          Effect.flatMap(Db, db =>
            db
              .insert(teamDeliverySettings)
              .values({ teamId, workspaceId, delivery: 'auto' })
              .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { delivery: 'auto' } })
          )
        )
        const fullAutoStep = yield* agentStep('full-auto-refused-output', false)

        expect(yield* fullAutoStep.submit(refused)).toMatchObject({ status: 'rejected' })
        expect(yield* fullAutoStep.submit(refused)).toMatchObject({ status: 'parked', question: { status: 'open' } })
        expect(yield* fullAutoStep.status).toMatchObject({ status: 'waiting' })

        const parkedDefaults = yield* inRuntime(
          Effect.flatMap(Db, db =>
            db
              .select({ defaultValue: questions.defaultValue, defaultAt: questions.defaultAt })
              .from(questions)
              .where(inArray(questions.stepAttemptId, [unattended.attemptId, fullAutoStep.attemptId]))
          )
        )

        expect(parkedDefaults).toEqual([
          { defaultValue: null, defaultAt: null },
          { defaultValue: null, defaultAt: null }
        ])
        yield* inRuntime(
          Effect.flatMap(Db, db =>
            db.update(teamDeliverySettings).set({ delivery: 'gated' }).where(eq(teamDeliverySettings.teamId, teamId))
          )
        )
      })
  )

  const connected = (name: string, scope: 'workspace' | 'personal') =>
    Effect.gen(function* () {
      const runner = yield* inRuntime(ownRunner(name, scope))
      const rpc = yield* rpcClient

      const as = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        RpcClient.withHeaders(effect, {
          authorization: `Bearer agent:${runner.agentId}`,
          'x-kitman-runner-id': runner.runnerId,
          ...protocol
        })

      const claim = (key: string) =>
        as(
          rpc.Claim({
            runnerReplicaId: runner.replicaId,
            capacitySlot: 'slot-1',
            pool: 'io',
            idempotencyKey: `${runner.runnerId}-${key}`
          })
        )

      const heartbeat = as(
        rpc.Heartbeat({
          workUnitId: `${runner.runnerId}-unit`,
          lease: {
            leaseOwnerId: runner.runnerId,
            runnerReplicaId: runner.replicaId,
            leaseId: 'lease',
            attempt: 1,
            fencingToken: '1',
            capacitySlot: 'slot-1'
          }
        })
      )

      /** The signals delivered after the initial WorkAvailable and one wake sent once `change` is made. */
      const signalsAcross = <E>(change: Effect.Effect<unknown, E, Db>) =>
        Effect.gen(function* () {
          const stream = yield* as(
            Stream.runCollect(Stream.take(rpc.Signals({ runnerReplicaId: runner.replicaId }), 2))
          ).pipe(Effect.timeout('10 seconds'), Effect.forkChild)

          yield* Effect.sleep('300 millis')
          yield* inRuntime(Effect.andThen(change, wake(runner.workspaceId)))

          return yield* Fiber.await(stream)
        })

      return { runner, claim, heartbeat, signalsAcross }
    })

  const updateTriggers = [
    {
      trigger: '"Update now"',
      // A person asked for it, so the Runner drains at once whatever automatic-updates setting it last heard.
      signal: UpdateAvailable.make({ version: '1.1.0', requested: true }),
      request: (
        service: RunnerService['Service'],
        owner: ActorContext,
        runnerId: string
      ): Effect.Effect<unknown, Error> =>
        service.requestUpdate === undefined
          ? Effect.die('requestUpdate is missing')
          : service.requestUpdate(owner, runnerId)
    },
    {
      trigger: 'turning automatic updates back on',
      signal: UpdateAvailable.make({ version: '1.1.0' }),
      request: (
        service: RunnerService['Service'],
        owner: ActorContext,
        runnerId: string
      ): Effect.Effect<unknown, Error> =>
        service.update === undefined
          ? Effect.die('update is missing')
          : service.update(owner, runnerId, { automaticUpdates: true })
    },
    {
      trigger: "changing its Workspace's release channel",
      signal: UpdateAvailable.make({ version: '1.1.0' }),
      request: (
        service: RunnerService['Service'],
        owner: ActorContext,
        runnerId: string
      ): Effect.Effect<unknown, Error, Db> =>
        Effect.gen(function* () {
          const db = yield* Db

          const [row] = yield* db
            .update(runners)
            .set({ automaticUpdates: true })
            .where(eq(runners.id, runnerId))
            .returning()

          if (row === undefined || service.offerChannelUpdates === undefined)
            return yield* Effect.die('the Runner or offerChannelUpdates is missing')

          yield* db
            .update(organizations)
            .set({ metadata: encodeJsonStringSync({ releaseChannel: 'next' }) })
            .where(eq(organizations.id, row.workspaceId))
          yield* service.offerChannelUpdates(row.workspaceId)

          if (service.get === undefined) return yield* Effect.die('get is missing')
          expect((yield* service.get(owner, runnerId)).releaseChannel).toBe('next')
          yield* db.update(organizations).set({ metadata: null }).where(eq(organizations.id, row.workspaceId))
        })
    }
  ]

  for (const { trigger, signal, request } of updateTriggers)
    it.live(
      `${trigger} for a connected, outdated Runner sends UpdateAvailable to its replica once`,
      () =>
        Effect.gen(function* () {
          const { runner } = yield* connected(`update-${trigger.length}`, 'workspace')
          const rpc = yield* rpcClient

          yield* inRuntime(
            Effect.gen(function* () {
              const service = yield* RunnerService
              yield* service.heartbeat(
                {
                  actorType: 'agent',
                  actorId: runner.agentId,
                  agentId: runner.agentId,
                  runnerId: runner.runnerId,
                  workspaceId: runner.workspaceId,
                  activeWorkspaceId: runner.workspaceId
                },
                runner.runnerId,
                { version: '1.0.0', container: false }
              )

              if (service.update === undefined) return yield* Effect.die('update is missing')
              yield* service.update(
                { actorType: 'human', actorId: runner.ownerId, userId: runner.ownerId },
                runner.runnerId,
                { automaticUpdates: false }
              )
            })
          )

          const signals = yield* RpcClient.withHeaders(
            Stream.runCollect(Stream.take(rpc.Signals({ runnerReplicaId: runner.replicaId }), 3)),
            { authorization: `Bearer agent:${runner.agentId}`, 'x-kitman-runner-id': runner.runnerId, ...protocol }
          ).pipe(Effect.timeout('10 seconds'), Effect.forkChild)

          yield* Effect.sleep('300 millis')
          yield* inRuntime(
            Effect.flatMap(RunnerService, service =>
              request(service, { actorType: 'human', actorId: runner.ownerId, userId: runner.ownerId }, runner.runnerId)
            )
          )
          yield* Effect.sleep('300 millis')
          yield* inRuntime(wake(runner.workspaceId))

          expect(yield* Fiber.join(signals)).toEqual([WorkAvailable.make({}), signal, WorkAvailable.make({})])
        }),
      20_000
    )

  it.live(
    '"Switch now" for a Runner with automatic updates, waiting to update, tells its replica to switch now',
    () =>
      Effect.gen(function* () {
        const { runner } = yield* connected('update-waiting', 'workspace')
        const rpc = yield* rpcClient
        const owner = { actorType: 'human', actorId: runner.ownerId, userId: runner.ownerId } as const

        yield* inRuntime(
          Effect.flatMap(RunnerService, service =>
            service.heartbeat(
              {
                actorType: 'agent',
                actorId: runner.agentId,
                agentId: runner.agentId,
                runnerId: runner.runnerId,
                workspaceId: runner.workspaceId,
                activeWorkspaceId: runner.workspaceId
              },
              runner.runnerId,
              { version: '1.0.0', container: false }
            )
          )
        )

        const signals = yield* RpcClient.withHeaders(
          Stream.runCollect(Stream.take(rpc.Signals({ runnerReplicaId: runner.replicaId }), 3)),
          { authorization: `Bearer agent:${runner.agentId}`, 'x-kitman-runner-id': runner.runnerId, ...protocol }
        ).pipe(Effect.timeout('10 seconds'), Effect.forkChild)

        yield* Effect.sleep('300 millis')

        const requested = yield* inRuntime(
          Effect.flatMap(RunnerService, service =>
            service.requestUpdate === undefined
              ? Effect.die('requestUpdate is missing')
              : service.requestUpdate(owner, runner.runnerId)
          )
        )

        expect(requested).toEqual({ version: '1.1.0', switchingNow: true })
        expect(yield* Fiber.join(signals)).toEqual([
          WorkAvailable.make({}),
          UpdateAvailable.make({ version: '1.1.0' }),
          UpdateAvailable.make({ version: '1.1.0', now: true })
        ])
      }),
    20_000
  )

  it.live(
    '"Update now" for a Runner draining for the update shows the drain on it and tells its replica to switch now',
    () =>
      Effect.gen(function* () {
        const { runner } = yield* connected('update-draining', 'workspace')
        const rpc = yield* rpcClient
        const owner = { actorType: 'human', actorId: runner.ownerId, userId: runner.ownerId } as const
        const updateDrain = { version: '1.1.0', since: '2026-11-28T15:13:00.000Z', until: '2026-11-28T15:43:00.000Z' }

        const drained = yield* inRuntime(
          Effect.flatMap(RunnerService, service =>
            service.heartbeat(
              {
                actorType: 'agent',
                actorId: runner.agentId,
                agentId: runner.agentId,
                runnerId: runner.runnerId,
                workspaceId: runner.workspaceId,
                activeWorkspaceId: runner.workspaceId
              },
              runner.runnerId,
              { version: '1.0.0', container: false, updateDrain }
            )
          )
        )

        expect(drained.updateDrain).toEqual({ ...updateDrain, waitingFor: [] })

        const signals = yield* RpcClient.withHeaders(
          Stream.runCollect(Stream.take(rpc.Signals({ runnerReplicaId: runner.replicaId }), 3)),
          { authorization: `Bearer agent:${runner.agentId}`, 'x-kitman-runner-id': runner.runnerId, ...protocol }
        ).pipe(Effect.timeout('10 seconds'), Effect.forkChild)

        yield* Effect.sleep('300 millis')

        const requested = yield* inRuntime(
          Effect.flatMap(RunnerService, service =>
            service.requestUpdate === undefined
              ? Effect.die('requestUpdate is missing')
              : service.requestUpdate(owner, runner.runnerId)
          )
        )

        expect(requested).toEqual({ version: '1.1.0', switchingNow: true })
        expect(yield* Fiber.join(signals)).toEqual([
          WorkAvailable.make({}),
          UpdateAvailable.make({ version: '1.1.0' }),
          UpdateAvailable.make({ version: '1.1.0', now: true })
        ])

        yield* inRuntime(
          Effect.flatMap(RunnerService, service =>
            service.heartbeat(
              {
                actorType: 'agent',
                actorId: runner.agentId,
                agentId: runner.agentId,
                runnerId: runner.runnerId,
                workspaceId: runner.workspaceId,
                activeWorkspaceId: runner.workspaceId
              },
              runner.runnerId,
              { version: '1.0.0', container: false, updateDrain: { ...updateDrain, version: '1.2.0' } }
            )
          )
        )

        expect(
          yield* inRuntime(
            Effect.flatMap(RunnerService, service =>
              service.requestUpdate === undefined
                ? Effect.die('requestUpdate is missing')
                : service.requestUpdate(owner, runner.runnerId)
            )
          )
        ).toEqual({ version: '1.2.0', switchingNow: true })
      }),
    20_000
  )

  it.live(
    'drain tells a connected container Runner to drain with requested: true, works on the same version, is idempotent, and clears when its last replica stops',
    () =>
      Effect.gen(function* () {
        const { runner } = yield* connected('container-drain', 'workspace')
        const rpc = yield* rpcClient
        const owner = { actorType: 'human', actorId: runner.ownerId, userId: runner.ownerId } as const

        const agentActor = {
          actorType: 'agent',
          actorId: runner.agentId,
          agentId: runner.agentId,
          runnerId: runner.runnerId,
          workspaceId: runner.workspaceId,
          activeWorkspaceId: runner.workspaceId
        } as const

        // Non-container Runner is refused by drain.
        const refused = yield* inRuntime(
          Effect.flip(
            Effect.flatMap(RunnerService, service =>
              service.drain === undefined ? Effect.die('drain is missing') : service.drain(owner, runner.runnerId)
            )
          )
        )

        expect(refused.message).toContain('does not run in a container')

        // Heartbeat as a container Runner on the same version the control plane serves.
        yield* inRuntime(
          Effect.flatMap(RunnerService, service =>
            service.heartbeat(agentActor, runner.runnerId, { version: '1.1.0', container: true })
          )
        )

        const signals = yield* RpcClient.withHeaders(
          Stream.runCollect(Stream.take(rpc.Signals({ runnerReplicaId: runner.replicaId }), 2)),
          { authorization: `Bearer agent:${runner.agentId}`, 'x-kitman-runner-id': runner.runnerId, ...protocol }
        ).pipe(Effect.timeout('10 seconds'), Effect.forkChild)

        yield* Effect.sleep('300 millis')

        const first = yield* inRuntime(
          Effect.flatMap(RunnerService, service =>
            service.drain === undefined ? Effect.die('drain is missing') : service.drain(owner, runner.runnerId)
          )
        )

        expect(first).toEqual({ version: '1.1.0' })
        expect(yield* Fiber.join(signals)).toEqual([
          WorkAvailable.make({}),
          UpdateAvailable.make({ version: '1.1.0', requested: true })
        ])

        const updateDrain = { version: '1.1.0', since: '2026-11-28T15:13:00.000Z', until: '2026-11-28T15:43:00.000Z' }

        const draining = yield* inRuntime(
          Effect.flatMap(RunnerService, service =>
            service.heartbeat(agentActor, runner.runnerId, { version: '1.1.0', container: true, updateDrain })
          )
        )

        expect(draining.updateDrain).toEqual({ ...updateDrain, waitingFor: [] })

        // Calling drain again while already draining is idempotent.
        expect(
          yield* inRuntime(
            Effect.flatMap(RunnerService, service =>
              service.drain === undefined ? Effect.die('drain is missing') : service.drain(owner, runner.runnerId)
            )
          )
        ).toEqual({ version: '1.1.0' })

        // Stopping its last replica clears updateDrain.
        yield* inRuntime(
          Effect.flatMap(RunnerService, service =>
            service.stopReplica === undefined
              ? Effect.die('stopReplica is missing')
              : service.stopReplica(agentActor, runner.runnerId, runner.replicaId)
          )
        )

        const stopped = yield* inRuntime(
          Effect.flatMap(RunnerService, service =>
            service.get === undefined ? Effect.die('get is missing') : service.get(owner, runner.runnerId)
          )
        )

        expect(stopped.updateDrain).toBeUndefined()
      }),
    20_000
  )

  it.live(
    'shows the Runs whose Environments an update of the Engine waits for, until a heartbeat leaves the update out',
    () =>
      Effect.gen(function* () {
        const { runner, runId } = yield* verifying('services-update')

        const servicesUpdate = {
          engine: '1.46.0',
          since: '2026-11-28T15:13:00.000Z',
          claimsUntil: '2026-11-29T15:13:00.000Z'
        }

        const heartbeat = (input: RunnerHeartbeatInput) =>
          inRuntime(
            Effect.flatMap(RunnerService, service =>
              service.heartbeat(
                {
                  actorType: 'agent',
                  actorId: runner.agentId,
                  agentId: runner.agentId,
                  runnerId: runner.runnerId,
                  workspaceId: runner.workspaceId,
                  activeWorkspaceId: runner.workspaceId
                },
                runner.runnerId,
                input
              )
            )
          )

        const waiting = yield* heartbeat({ servicesUpdate: { ...servicesUpdate, runIds: [runId, createId()] } })

        expect(waiting.servicesUpdate).toEqual({
          ...servicesUpdate,
          waitingFor: [expect.objectContaining({ runId })]
        })
        expect((yield* heartbeat({})).servicesUpdate).toBeUndefined()
      }),
    20_000
  )

  const revocations = [
    {
      name: 'revoking its agent',
      scope: 'workspace' as const,
      revoke: (runner: { readonly agentId: string }) =>
        Effect.flatMap(Db, db => db.update(agents).set({ status: 'revoked' }).where(eq(agents.id, runner.agentId)))
    },
    {
      name: 'revoking its host',
      scope: 'workspace' as const,
      revoke: (runner: { readonly hostId: string }) =>
        Effect.flatMap(Db, db =>
          db.update(agentHosts).set({ status: 'revoked' }).where(eq(agentHosts.id, runner.hostId))
        )
    },
    {
      name: "removing a personal Runner's owner from the Workspace",
      scope: 'personal' as const,
      revoke: (runner: { readonly ownerId: string }) =>
        Effect.flatMap(Db, db => db.delete(members).where(eq(members.userId, runner.ownerId)))
    }
  ]

  for (const [index, revocation] of revocations.entries())
    it.live(
      `${revocation.name} refuses the next claim and heartbeat, and ends the open signal stream`,
      () =>
        Effect.gen(function* () {
          const { runner, claim, heartbeat, signalsAcross } = yield* connected(`revoked-${index}`, revocation.scope)

          expect((yield* claim('before')).workUnit).toBeUndefined()

          const ended = yield* signalsAcross(revocation.revoke(runner))

          if (!Exit.isFailure(ended)) return yield* new TestFailure({ message: 'the signal stream kept delivering' })

          expect(Cause.squash(ended.cause)).toMatchObject({ code: 'runner_identity_revoked', status: 401 })

          for (const refused of [yield* Effect.flip(claim('after')), yield* Effect.flip(heartbeat)])
            expect(refused).toMatchObject({ code: 'runner_identity_revoked', status: 401 })
        }).pipe(Effect.provideService(RunnerStillHeldCacheTtlMs, 0), Effect.scoped),
      30_000
    )

  /** A Runner of its own Workspace with two replicas, and a suspended Run whose verify Step waits to be claimed. */
  const verifying = (name: string, resourceClass: ResourceClass = 'compute') =>
    Effect.gen(function* () {
      const runner = yield* inRuntime(ownRunner(name, 'workspace'))
      const team = `${runner.runnerId}-team`
      const repo = `${runner.runnerId}-repo`
      const loop = `${runner.runnerId}-verify`
      const second = `${runner.replicaId}-2`

      const { runId, verificationId } = yield* inRuntime(
        Effect.gen(function* () {
          const db = yield* Db
          const store = yield* ProgramRunStore
          const now = toDate(wallClockMillis())

          yield* db.insert(teams).values({
            id: team,
            organizationId: runner.workspaceId,
            name: team,
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(runnerReplicas).values({
            id: second,
            workspaceId: runner.workspaceId,
            runnerId: runner.runnerId,
            name: 'replica-2',
            status: 'active',
            healthStatus: 'healthy',
            drainState: 'accepting',
            capacityJson: { ioConcurrency: 2, computeConcurrency: 2 },
            lastHeartbeatAt: now,
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(repoBindings).values({
            id: repo,
            workspaceId: runner.workspaceId,
            teamId: team,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: runner.workspaceId,
            name: 'platform',
            defaultTargetBranch: 'main',
            createdAt: now,
            updatedAt: now
          })
          yield* Effect.provide(
            deployedLoop({
              workspaceId: runner.workspaceId,
              digest: digestSha256(loop, 'hex'),
              loopSlug: loop,
              manifest: { id: loop, capabilities: ['verify'], checkout: 'write' },
              bundle: 'fixture'
            }),
            kitmanDb
          )

          const run = yield* store.admit({
            workspaceId: runner.workspaceId,
            teamId: team,
            loop,
            input: {},
            actor: { actorType: 'human', actorId: 'user-1' },
            requestedByUserId: 'user-1'
          })

          const orchestration = yield* store.claimOrchestration({
            workspaceId: runner.workspaceId,
            teamIds: [team],
            runnerId: runner.runnerId,
            runnerReplicaId: runner.replicaId,
            capacitySlot: 'program',
            idempotencyKey: createId()
          })

          if (orchestration === undefined) return yield* new TestFailure({ message: 'no orchestration' })

          const lease = {
            workUnitId: orchestration.id,
            leaseOwnerId: orchestration.lease.leaseOwnerId,
            runnerReplicaId: orchestration.lease.runnerReplicaId,
            leaseId: orchestration.lease.leaseId,
            attempt: orchestration.lease.attempt,
            fencingToken: orchestration.lease.fencingToken,
            capacitySlot: orchestration.lease.capacitySlot
          }

          const { verificationId } = yield* store.startVerification(lease, {
            step: 'verify',
            deferredName: 'verify/verify',
            revision: 'head',
            checks: ['test'],
            resourceClass
          })

          yield* store.suspend(lease)

          return { runId: run.id, verificationId }
        })
      )

      const replica = (replicaId: string) =>
        Effect.gen(function* () {
          const rpc = yield* rpcClient

          const as = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            RpcClient.withHeaders(effect, {
              authorization: `Bearer agent:${runner.agentId}`,
              'x-kitman-runner-id': runner.runnerId,
              ...protocol
            })

          const answer = (leaseDurationSeconds: number, capacitySlot = 'slot-1') =>
            as(
              rpc.Claim({
                runnerReplicaId: replicaId,
                capacitySlot,
                pool: resourcePool(resourceClass),
                idempotencyKey: createId(),
                leaseDurationSeconds
              })
            )

          const claim = (leaseDurationSeconds: number, capacitySlot?: string) =>
            Effect.map(answer(leaseDurationSeconds, capacitySlot), claimed => claimed.workUnit?.id)

          /** The signals up to the first `tag` for a Work Unit, collected while `change` is made. */
          const signalsUntil = <E>(tag: 'LeaseRevoked' | 'Settled', change: Effect.Effect<unknown, E>) =>
            Effect.gen(function* () {
              const stream = yield* as(
                Stream.runCollect(
                  Stream.takeUntil(rpc.Signals({ runnerReplicaId: replicaId }), Predicate.isTagged(tag))
                )
              ).pipe(Effect.timeout('10 seconds'), Effect.forkChild)

              yield* Effect.sleep('300 millis')
              yield* change

              return yield* Fiber.join(stream)
            })

          return { answer, claim, signalsUntil }
        })

      const admitNewer = inRuntime(
        Effect.flatMap(ProgramRunStore, store =>
          store.admit({
            workspaceId: runner.workspaceId,
            teamId: team,
            loop,
            input: {},
            actor: { actorType: 'human', actorId: 'user-1' },
            requestedByUserId: 'user-1'
          })
        )
      )

      return {
        runner,
        runId,
        verificationId,
        admitNewer,
        replicaId: runner.replicaId,
        holder: yield* replica(runner.replicaId),
        taker: yield* replica(second)
      }
    })

  it.live(
    "gives a slot to the older Run's verification before a newer Run's orchestration",
    () =>
      Effect.gen(function* () {
        const { verificationId, admitNewer, holder } = yield* verifying('oldest-run-first', 'io')
        const newer = yield* admitNewer

        expect(yield* holder.claim(60)).toBe(verificationId)

        const orchestration = yield* inRuntime(
          Effect.flatMap(Db, db => db.select({ id: workUnits.id }).from(workUnits).where(eq(workUnits.runId, newer.id)))
        )

        expect(yield* holder.claim(60)).toBe(orchestration[0]?.id)
      }).pipe(Effect.scoped),
    30_000
  )

  it.live(
    'counts the leases a replica holds, not what it last reported, and answers a full replica with no work',
    () =>
      Effect.gen(function* () {
        const { verificationId, admitNewer, holder, replicaId } = yield* verifying('replica-capacity', 'io')
        yield* admitNewer

        yield* inRuntime(
          Effect.flatMap(Db, db =>
            db
              .update(runnerReplicas)
              .set({ capacityJson: { ioConcurrency: 1, computeConcurrency: 1 }, telemetryJson: { activeWorkUnits: 1 } })
              .where(eq(runnerReplicas.id, replicaId))
          )
        )

        expect(yield* holder.claim(60)).toBe(verificationId)
        // Work waits, so the answer says the replica is full rather than that none waits.
        expect(yield* holder.answer(60, 'slot-2')).toEqual({ replicaFull: true })
      }).pipe(Effect.scoped),
    30_000
  )

  it.live(
    "issues a git credential for a repository of the Runner's Workspace, never for another Workspace's",
    () =>
      Effect.gen(function* () {
        const runner = yield* inRuntime(ownRunner('git-credential', 'workspace'))
        const stranger = yield* inRuntime(ownRunner('git-credential-stranger', 'workspace'))

        yield* inRuntime(
          Effect.gen(function* () {
            const db = yield* Db
            const now = toDate(wallClockMillis())

            for (const workspace of [runner.workspaceId, stranger.workspaceId]) {
              yield* db.insert(repoBindings).values({
                id: `${workspace}-repo`,
                workspaceId: workspace,
                provider: 'gitlab',
                host: olderGitlab,
                owner: workspace,
                name: 'platform',
                defaultTargetBranch: 'main',
                createdAt: now,
                updatedAt: now
              })
              yield* db.insert(integrations).values({
                id: `${workspace}-gitlab`,
                workspaceId: workspace,
                provider: 'gitlab',
                status: 'connected',
                settingsJson: { host: 'GitLab.older.test', authKind: 'gitlab_oauth' },
                runnerTokenGraceEndsAt: inThirtyDays(),
                createdAt: now,
                updatedAt: now
              })
            }
          })
        )

        const rpc = yield* rpcClient

        const as = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          RpcClient.withHeaders(effect, {
            authorization: `Bearer agent:${runner.agentId}`,
            'x-kitman-runner-id': runner.runnerId,
            ...protocol
          })

        expect(yield* as(rpc.GitCredential({ repoBindingId: `${runner.workspaceId}-repo` }))).toEqual({
          username: 'oauth2',
          password: 'issued-token'
        })

        const refused = yield* Effect.exit(as(rpc.GitCredential({ repoBindingId: `${stranger.workspaceId}-repo` })))

        expect(Exit.isFailure(refused)).toBe(true)
      }).pipe(Effect.scoped),
    30_000
  )

  it.live(
    "pushes LeaseRevoked to a verification's replica once another replica takes over its expired lease",
    () =>
      Effect.gen(function* () {
        const { verificationId, holder, taker } = yield* verifying('verification-revoked')

        const { workUnit: lost } = yield* holder.answer(1)
        expect(lost?.id).toBe(verificationId)

        const received = yield* holder.signalsUntil(
          'LeaseRevoked',
          Effect.andThen(
            Effect.sleep('1500 millis'),
            // Another suite's lease sweep may hold the expired row for a moment, and a claim skips a locked row.
            Effect.tap(
              taker.claim(60).pipe(
                Effect.repeat({
                  until: taken => taken !== undefined,
                  schedule: Schedule.spaced('50 millis'),
                  times: 40
                })
              ),
              taken => Effect.sync(() => expect(taken).toBe(verificationId))
            )
          )
        )

        expect(received.at(-1)).toEqual(
          LeaseRevoked.make({ workUnitId: verificationId, leaseId: lost?.lease.leaseId ?? '' })
        )
      }).pipe(Effect.scoped),
    30_000
  )

  it.live(
    "pushes Settled to a verification's replica when its Run is stopped",
    () =>
      Effect.gen(function* () {
        const { runId, verificationId, holder } = yield* verifying('verification-settled')

        const { workUnit: held } = yield* holder.answer(60)
        expect(held?.id).toBe(verificationId)

        const received = yield* holder.signalsUntil(
          'Settled',
          inRuntime(Effect.flatMap(ProgramRunStore, store => store.stop(runId)))
        )

        expect(received.at(-1)).toEqual(
          Settled.make({ workUnitId: verificationId, leaseId: held?.lease.leaseId ?? '' })
        )
      }).pipe(Effect.scoped),
    30_000
  )

  it.live(
    'a lapsed sliding session keeps claiming and receiving signals',
    () =>
      Effect.gen(function* () {
        const { runner, claim, signalsAcross } = yield* connected('lapsed', 'workspace')

        yield* claim('before')

        const delivered = yield* signalsAcross(
          Effect.flatMap(Db, db =>
            db
              .update(agents)
              .set({ status: 'expired', expiresAt: toDate(wallClockMillis() - 60_000) })
              .where(eq(agents.id, runner.agentId))
          )
        )

        expect(Exit.isSuccess(delivered)).toBe(true)
        expect((yield* claim('after')).workUnit).toBeUndefined()
      }).pipe(Effect.scoped),
    30_000
  )

  const refusalOf = <A, E, R>(call: Effect.Effect<A, E, R>) =>
    Effect.filterOrFail(
      Effect.flip(call),
      isRunnerRpcError,
      () => new TestFailure({ message: 'expected a RunnerRpcError' })
    )

  /**
   * A Workspace of its own whose Runner has claimed the one Run admitted there; a `verifying` Run's Loop may verify,
   * and its Team has a repository with one check.
   */
  const claimedRun = (name: string, verifying = false, host = 'gitlab.com') =>
    Effect.gen(function* () {
      const runner = yield* inRuntime(ownRunner(name, 'workspace'))
      const team = `${runner.workspaceId}-team`

      const run = yield* inRuntime(
        Effect.gen(function* () {
          const now = toDate(wallClockMillis())

          yield* (yield* Db).insert(teams).values({
            id: team,
            organizationId: runner.workspaceId,
            name: team,
            createdAt: now,
            updatedAt: now
          })

          if (verifying) {
            yield* (yield* Db).insert(repoBindings).values({
              id: `${team}-repo`,
              workspaceId: runner.workspaceId,
              teamId: team,
              provider: 'gitlab',
              host,
              owner: team,
              name: 'platform',
              defaultTargetBranch: 'main',
              createdAt: now,
              updatedAt: now
            })
          }

          yield* Effect.provide(
            deployedLoop({
              workspaceId: runner.workspaceId,
              digest: digestSha256(`${runner.workspaceId}:loop`, 'hex'),
              loopSlug: 'files',
              manifest: verifying
                ? { id: 'files', capabilities: ['verify', 'agent_work', 'read_change_request'], checkout: 'write' }
                : { id: 'files', capabilities: ['agent_work', 'surfaces'], checkout: 'none' },
              bundle: 'fixture'
            }),
            kitmanDb
          )

          return yield* (yield* ProgramRunStore).admit({
            workspaceId: runner.workspaceId,
            teamId: team,
            loop: 'files',
            input: {},
            actor: { actorType: 'human', actorId: 'user-1' },
            requestedByUserId: 'user-1'
          })
        })
      )

      const rpc = yield* rpcClient

      const as = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        RpcClient.withHeaders(effect, {
          authorization: `Bearer agent:${runner.agentId}`,
          'x-kitman-runner-id': runner.runnerId,
          ...protocol
        })

      const { workUnit: work } = yield* as(
        rpc.Claim({
          runnerReplicaId: runner.replicaId,
          capacitySlot: 'slot-1',
          pool: 'io',
          idempotencyKey: `${name}-claim`
        })
      )

      if (work?.kind !== 'orchestration' || work.runId !== run.id)
        return yield* new TestFailure({ message: `expected ${name}'s orchestration Work Unit` })

      const lease = {
        workUnitId: work.id,
        leaseOwnerId: work.lease.leaseOwnerId,
        runnerReplicaId: work.lease.runnerReplicaId,
        leaseId: work.lease.leaseId,
        attempt: work.lease.attempt,
        fencingToken: work.lease.fencingToken,
        capacitySlot: work.lease.capacitySlot
      }

      return { runner, run, work, lease, rpc, as }
    })

  type StepForge = {
    readonly provider: 'github' | 'gitlab'
    readonly host: string
    readonly authKind: string
    readonly runnerTokenGraceEndsAt?: Date
  }

  const githubApp: StepForge = { provider: 'github', host: 'github.com', authKind: 'github_app' }

  /** An agent Step a Runner holds, in a repository of `forge` its Workspace reaches when `connected`. */
  const heldStep = (
    name: string,
    checkout: 'none' | 'read' | 'write',
    connected = true,
    { provider, host, authKind, ...policy }: StepForge = githubApp
  ) =>
    Effect.gen(function* () {
      const mine = yield* claimedRun(`${id}-${name}`)
      const { workspaceId, runnerId, replicaId } = mine.runner
      const repo = `${workspaceId}-repo`

      yield* inRuntime(
        Effect.gen(function* () {
          const db = yield* Db
          const store = yield* ProgramRunStore
          const now = toDate(wallClockMillis())

          yield* db.insert(repoBindings).values({
            id: repo,
            workspaceId,
            teamId: `${workspaceId}-team`,
            provider,
            host,
            owner: 'acme',
            name: 'platform',
            defaultTargetBranch: 'main',
            createdAt: now,
            updatedAt: now
          })

          if (connected)
            yield* db.insert(integrations).values({
              id: `${workspaceId}-${provider}`,
              workspaceId,
              provider,
              status: 'connected',
              settingsJson: { host, authKind },
              ...policy,
              createdAt: now,
              updatedAt: now
            })
          yield* db
            .update(runners)
            .set({ capabilitiesJson: { ...capabilities, harnesses: ['pi'], defaultHarness: 'pi' } })
            .where(eq(runners.id, runnerId))
          yield* db.update(runs).set({ repoBindingId: repo }).where(eq(runs.id, mine.run.id))

          const { stepAttemptId } = yield* store.startAgentStep(mine.lease, {
            step: 'build',
            deferredName: 'agent_work/build',
            role: 'implementer',
            agentId: 'agent-implementer',
            prompt: 'Build it',
            outputSchema: { type: 'object' }
          })

          yield* db.update(stepAttempts).set({ checkout }).where(eq(stepAttempts.id, stepAttemptId))
        })
      )

      const lease = yield* claimedLease(mine, 'agent_step')

      return { ...mine, lease, program: mine.lease, replicaId }
    })

  /** The lease of the next Work Unit the Runner claims, of `kind`. */
  const claimedLease = (
    { runner, rpc, as }: Pick<Effect.Success<ReturnType<typeof claimedRun>>, 'runner' | 'rpc' | 'as'>,
    kind: 'agent_step' | 'verification'
  ) =>
    Effect.gen(function* () {
      const { workUnit } = yield* as(
        rpc.Claim({
          runnerReplicaId: runner.replicaId,
          capacitySlot: 'slot-2',
          pool: kind === 'agent_step' ? 'io' : 'compute',
          idempotencyKey: `${runner.runnerId}-${kind}`,
          leaseDurationSeconds: 600
        })
      )

      if (workUnit?.kind !== kind) return yield* new TestFailure({ message: `expected a claimed ${kind}` })
      const { leaseExpiresAt: _expires, lastHeartbeatAt: _heartbeat, ...lease } = workUnit.lease

      return { ...lease, workUnitId: workUnit.id }
    })

  describe('forge access by Work Unit and purpose', () => {
    const auditedRefusals = (runnerId: string) =>
      inRuntime(
        Effect.flatMap(Db, db =>
          db
            .select({
              workspaceId: auditEvents.workspaceId,
              actorId: auditEvents.actorId,
              metadata: auditEvents.metadataJson
            })
            .from(auditEvents)
            .where(and(eq(auditEvents.entityId, runnerId), eq(auditEvents.action, 'forge_access_refused')))
            .orderBy(auditEvents.createdAt)
        )
      )

    it.live(
      "issues a write Step a token for its repository alone, with the purpose's access",
      () =>
        Effect.gen(function* () {
          const mine = yield* heldStep('forge-write', 'write')
          const before = tokensAsked.length

          for (const purpose of ['fetch', 'push'] as const)
            expect(yield* mine.as(mine.rpc.ForgeAccess({ lease: mine.lease, purpose }))).toEqual({
              username: 'x-access-token',
              password: 'issued-token'
            })

          expect(tokensAsked.slice(before)).toEqual([
            { owner: 'acme', name: 'platform', contents: 'read' },
            { owner: 'acme', name: 'platform', contents: 'write' }
          ])
          expect(yield* auditedRefusals(mine.runner.runnerId)).toEqual([])
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'issues an agent Step a token that reads its repository and comments there, and no other work one',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldStep('forge-agent', 'read')

          const askAs = (lease: typeof mine.lease, repository?: string) =>
            mine.as(
              mine.rpc.ForgeAccess({
                lease,
                purpose: 'agent',
                ...(repository === undefined ? undefined : { repository })
              })
            )

          const before = tokensAsked.length

          expect(yield* askAs(mine.lease)).toEqual({ username: 'x-access-token', password: 'issued-token' })
          expect(tokensAsked.slice(before)).toEqual([
            {
              owner: 'acme',
              name: 'platform',
              contents: 'read',
              also: { issues: 'write', pull_requests: 'read', checks: 'read', actions: 'read' }
            }
          ])

          yield* refusalOf(askAs(mine.lease, 'acme/other'))

          const bare = yield* heldStep('forge-agent-bare', 'none')

          yield* refusalOf(bare.as(bare.rpc.ForgeAccess({ lease: bare.lease, purpose: 'agent' })))
          expect(tokensAsked).toHaveLength(before + 1)
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'issues an agent no token of a GitHub connection whose own token reaches more than its repository',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldStep('forge-agent-wide', 'write', true, { ...githubApp, authKind: 'access_token' })
          const before = tokensAsked.length

          expect(
            yield* refusalOf(mine.as(mine.rpc.ForgeAccess({ lease: mine.lease, purpose: 'agent' })))
          ).toMatchObject({ code: 'forge_token_missing' })
          expect(tokensAsked).toHaveLength(before)
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'has GitLab make an agent Step a token with only what an agent may do',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldStep('forge-agent-gitlab', 'write', true, {
            provider: 'gitlab',
            host: 'gitlab.com',
            authKind: 'gitlab_oauth'
          })

          const given = yield* mine.as(mine.rpc.ForgeAccess({ lease: mine.lease, purpose: 'agent' }))
          const made = gitlab.tokens.filter(token => token.name.endsWith(`runner-${mine.runner.runnerId}`))

          expect(made).toMatchObject([
            {
              permissions: ['read_project', 'download_code', 'read_merge_request', 'create_work_item'],
              projects: [1001]
            }
          ])
          expect(given).toEqual({ username: 'oauth2', password: made[0]?.token })
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      "issues an agent nothing at a GitLab older than 19.2, not even while the connection's own token serves Runners",
      () =>
        Effect.gen(function* () {
          const mine = yield* heldStep('forge-agent-older', 'write', true, {
            provider: 'gitlab',
            host: olderGitlab,
            authKind: 'gitlab_oauth',
            runnerTokenGraceEndsAt: inThirtyDays()
          })

          const ask = (purpose: 'fetch' | 'agent') => mine.as(mine.rpc.ForgeAccess({ lease: mine.lease, purpose }))

          const refused = yield* refusalOf(ask('agent'))

          expect(refused).toMatchObject({ code: 'forge_token_missing', status: 400 })
          expect(refused.message).toContain('older than 19.2')
          expect(yield* ask('fetch')).toEqual({ username: 'oauth2', password: 'issued-token' })
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'offers a Step again as the same attempt, and records the loss, once its Runner says its Environment was lost',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldStep('environment-lost', 'write')
          const { workUnitId, ...lease } = mine.lease

          yield* mine.as(
            mine.rpc.Release({
              workUnitId,
              lease,
              crashed: { reason: 'its VM ended: killed', environmentLost: true }
            })
          )

          const found = yield* inRuntime(
            Effect.flatMap(Db, db =>
              db
                .select({ id: stepAttempts.id, status: stepAttempts.status, lostOn: runnerLosses.runnerId })
                .from(stepAttempts)
                .leftJoin(runnerLosses, eq(runnerLosses.workUnitId, stepAttempts.id))
                .where(eq(stepAttempts.runId, mine.run.id))
            )
          )

          expect(found).toEqual([{ id: workUnitId, status: 'waiting', lostOn: mine.runner.runnerId }])
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'asks a person about a push refused for a workflow file, and asks for that permission once they grant it',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldStep('forge-workflows', 'write')

          const workflowsAsked = Effect.gen(function* () {
            const before = tokensAsked.length

            for (const purpose of ['fetch', 'push'] as const)
              yield* mine.as(mine.rpc.ForgeAccess({ lease: mine.lease, purpose }))

            return tokensAsked.slice(before).map(asked => asked?.workflows)
          })

          yield* inRuntime(
            Effect.flatMap(Db, db =>
              db
                .update(stepAttempts)
                .set({ branch: 'feature/images' })
                .where(eq(stepAttempts.id, mine.lease.workUnitId))
            )
          )
          yield* mine.as(
            mine.rpc.AskAboutRefusedPush({
              lease: mine.lease,
              file: '.github/workflows/images.yml',
              missing: 'workflows permission'
            })
          )

          const [question] = yield* inRuntime(
            Effect.flatMap(Db, db => db.select().from(questions).where(eq(questions.runId, mine.run.id)))
          )

          expect(question?.prompt).toContain('.github/workflows/images.yml')
          expect(yield* workflowsAsked).toEqual([undefined, undefined])

          yield* inRuntime(
            Effect.flatMap(ProgramRunStore, store =>
              store.answerQuestion({
                questionId: question?.id ?? '',
                value: 'Permission granted',
                answeredByUserId: 'user-1',
                idempotencyKey: createId()
              })
            )
          )

          expect(yield* workflowsAsked).toEqual([undefined, true])
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'holds the finished command a push was refused of, and hands it out once answered, without its Secrets',
      () =>
        Effect.gen(function* () {
          const mine = yield* claimedRun(`${id}-forge-held`, true)
          const { workspaceId, runnerId, replicaId } = mine.runner

          yield* inRuntime(
            Effect.gen(function* () {
              const db = yield* Db
              const store = yield* ProgramRunStore

              yield* db
                .update(runners)
                .set({ capabilitiesJson: { ...capabilities, command: true, finishedWork: true } })
                .where(eq(runners.id, runnerId))
              yield* store.startVerification(mine.lease, {
                step: 'regenerate',
                deferredName: 'command/regenerate',
                revision: 'head-1'
              })
              yield* db
                .update(runVerifications)
                .set({ commandJson: { run: 'regenerate', branch: 'kitman/run-1', secrets: ['CHECK_TOKEN'] } })
                .where(eq(runVerifications.runId, mine.run.id))
              yield* store.suspend(mine.lease)
            })
          )

          const claimed = (key: string) =>
            Effect.map(
              mine.as(
                mine.rpc.Claim({
                  runnerReplicaId: replicaId,
                  capacitySlot: 'slot-2',
                  pool: 'compute',
                  idempotencyKey: `${workspaceId}-${key}`
                })
              ),
              ({ workUnit }) => workUnit
            )

          const running = yield* claimed('first')

          if (running?.kind !== 'verification') return yield* new TestFailure({ message: 'expected a verification' })
          expect(running.command?.secretValues).toEqual({ CHECK_TOKEN: 'check-token-value' })
          expect(running.heldWork).toBeUndefined()

          const heldWork = {
            ref: `refs/kitman/checkpoints/${mine.run.id}/${running.id}`,
            revision: 'e'.repeat(40),
            evidence: {
              head: { revision: 'c'.repeat(40), tree: 'f'.repeat(40), checks: [] },
              commanded: {
                status: 'exited' as const,
                exitCode: 0,
                lastLine: 'regenerated',
                outputTail: 'regenerated',
                durationMs: 40
              }
            }
          }

          const { leaseExpiresAt: _expires, lastHeartbeatAt: _heartbeat, ...lease } = running.lease

          yield* mine.as(
            mine.rpc.HoldRefusedPush({
              lease: { ...lease, workUnitId: running.id },
              file: '.github/workflows/images.yml',
              missing: 'workflows permission',
              commit: 'd'.repeat(40),
              ...heldWork
            })
          )
          yield* mine.as(mine.rpc.Release({ workUnitId: running.id, lease: running.lease }))
          expect(yield* claimed('waiting')).toBeUndefined()

          const [question] = yield* inRuntime(
            Effect.flatMap(Db, db => db.select().from(questions).where(eq(questions.runId, mine.run.id)))
          )

          yield* inRuntime(
            Effect.flatMap(ProgramRunStore, store =>
              store.answerQuestion({
                questionId: question?.id ?? '',
                value: 'Commit pushed',
                answeredByUserId: 'user-1',
                idempotencyKey: createId()
              })
            )
          )

          const pushing = yield* claimed('answered')

          expect(pushing).toMatchObject({ id: running.id, heldWork })
          expect(pushing).not.toHaveProperty('command.secretValues')
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'refuses `push` for a Work Unit with a read checkout, and audits it',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldStep('forge-read', 'read')

          expect(yield* mine.as(mine.rpc.ForgeAccess({ lease: mine.lease, purpose: 'fetch' }))).toBeDefined()
          const before = tokensAsked.length
          const refused = yield* refusalOf(mine.as(mine.rpc.ForgeAccess({ lease: mine.lease, purpose: 'push' })))

          expect(refused).toMatchObject({ code: 'capability_denied', status: 403 })
          expect(tokensAsked).toHaveLength(before)
          expect(yield* auditedRefusals(mine.runner.runnerId)).toEqual([
            {
              workspaceId: mine.runner.workspaceId,
              actorId: mine.runner.agentId,
              metadata: {
                runnerId: mine.runner.runnerId,
                workUnitId: mine.lease.workUnitId,
                purpose: 'push',
                reason: 'capability_denied'
              }
            }
          ])
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'refuses a Runner that names a Work Unit it does not hold, and audits it in its own Workspace',
      () =>
        Effect.gen(function* () {
          const theirs = yield* heldStep('forge-theirs', 'write')
          const mine = yield* claimedRun(`${id}-forge-stranger`)
          const before = tokensAsked.length

          const asTheirReplica = yield* refusalOf(
            mine.as(mine.rpc.ForgeAccess({ lease: theirs.lease, purpose: 'fetch' }))
          )

          const asMyReplica = yield* refusalOf(
            mine.as(
              mine.rpc.ForgeAccess({
                lease: { ...theirs.lease, runnerReplicaId: mine.runner.replicaId, leaseOwnerId: mine.runner.runnerId },
                purpose: 'push'
              })
            )
          )

          expect([asTheirReplica.status, asMyReplica.code]).toEqual([404, 'stale_lease'])
          expect(tokensAsked).toHaveLength(before)

          for (const refusal of [asTheirReplica, asMyReplica])
            for (const theirId of [theirs.runner.workspaceId, theirs.run.id, 'acme'])
              expect(refusal.message).not.toContain(theirId)

          expect(yield* auditedRefusals(mine.runner.runnerId)).toMatchObject([
            {
              workspaceId: mine.runner.workspaceId,
              metadata: { workUnitId: theirs.lease.workUnitId, purpose: 'fetch' }
            },
            {
              workspaceId: mine.runner.workspaceId,
              metadata: { workUnitId: theirs.lease.workUnitId, purpose: 'push', reason: 'stale_lease' }
            }
          ])
          expect(yield* auditedRefusals(theirs.runner.runnerId)).toEqual([])
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'audits a refusal whose Work Unit id is text the audit log does not take',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldStep('forge-crafted', 'write')

          const audited = [
            ['https://example.com/a?signature=b', '[REDACTED:url]'],
            ['https://someone:else@example.com/a', '[REDACTED:url]'],
            [`Bearer ${'a1'.repeat(20)}`, '[REDACTED:credential]'],
            ['someone@example.com', 'someone@example.com'],
            ['x'.repeat(5_000), 'x'.repeat(240)]
          ] as const

          for (const [workUnitId] of audited)
            expect(
              yield* refusalOf(
                mine.as(mine.rpc.ForgeAccess({ lease: { ...mine.lease, workUnitId }, purpose: 'fetch' }))
              )
            ).toMatchObject({ code: 'stale_lease', status: 409 })

          expect((yield* auditedRefusals(mine.runner.runnerId)).map(({ metadata }) => metadata)).toEqual(
            audited.map(([, workUnitId]) => ({
              runnerId: mine.runner.runnerId,
              workUnitId,
              purpose: 'fetch',
              reason: 'stale_lease'
            }))
          )
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'refuses and audits a lease with text PostgreSQL does not take',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldStep('forge-nul', 'write')
          const { workUnitId } = mine.lease
          const cutSurrogate = `${'x'.repeat(239)}😀`

          const crafted = [
            { workUnitId: `${workUnitId}\u0000` },
            { runnerReplicaId: `${mine.lease.runnerReplicaId}\u0000` },
            { leaseId: `${mine.lease.leaseId}\u0000` },
            { fencingToken: `${mine.lease.fencingToken}\u0000` },
            { capacitySlot: `${mine.lease.capacitySlot}\u0000` },
            { workUnitId: `${workUnitId}\u0000`, runnerReplicaId: 'another-replica' },
            { workUnitId: cutSurrogate }
          ]

          for (const fields of crafted)
            expect(
              yield* refusalOf(mine.as(mine.rpc.ForgeAccess({ lease: { ...mine.lease, ...fields }, purpose: 'push' })))
            ).toMatchObject({ code: 'stale_lease', status: 409 })

          expect((yield* auditedRefusals(mine.runner.runnerId)).map(({ metadata }) => metadata)).toEqual(
            crafted.map(fields => ({
              runnerId: mine.runner.runnerId,
              workUnitId: fields.workUnitId === cutSurrogate ? 'x'.repeat(239) : workUnitId,
              purpose: 'push',
              reason: 'stale_lease'
            }))
          )
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'keeps a refusal a refusal when its audit cannot be written',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldStep('forge-unaudited', 'read')
          const refuse = `refuse_audit_${createId().replaceAll('-', '_')}`

          yield* Effect.acquireRelease(
            inRuntime(
              Effect.flatMap(Db, db =>
                Effect.andThen(
                  db.execute(
                    sql.raw(
                      `create function ${refuse}() returns trigger language plpgsql as $$ begin raise exception 'refused'; end $$`
                    )
                  ),
                  db.execute(
                    sql.raw(
                      `create trigger ${refuse} before insert on audit_events for each row when (new.entity_id = '${mine.runner.runnerId}') execute function ${refuse}()`
                    )
                  )
                )
              )
            ),
            () =>
              inRuntime(
                Effect.flatMap(Db, db => db.execute(sql.raw(`drop function if exists ${refuse}() cascade`)))
              ).pipe(Effect.orDie)
          )

          expect(yield* refusalOf(mine.as(mine.rpc.ForgeAccess({ lease: mine.lease, purpose: 'push' })))).toMatchObject(
            { code: 'capability_denied', status: 403 }
          )
          expect(yield* auditedRefusals(mine.runner.runnerId)).toEqual([])
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'audits a token the forge refuses, but not one it cannot give now',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldStep('forge-token', 'write')
          const ask = refusalOf(mine.as(mine.rpc.ForgeAccess({ lease: mine.lease, purpose: 'push' })))
          const connectionId = `${mine.runner.workspaceId}-github`

          tokenFailures.set(connectionId, new HttpError(503, 'forge_unavailable', 'GitHub is down'))
          expect((yield* ask).status).toBe(503)
          expect(yield* auditedRefusals(mine.runner.runnerId)).toEqual([])

          tokenFailures.set(connectionId, new BadRequestError('The GitHub connection does not reach acme/platform'))
          const refused = yield* ask

          expect(refused.status).toBe(400)
          expect(yield* auditedRefusals(mine.runner.runnerId)).toMatchObject([
            {
              workspaceId: mine.runner.workspaceId,
              metadata: { workUnitId: mine.lease.workUnitId, purpose: 'push', reason: refused.code }
            }
          ])
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'lets a Step without a checkout fetch the repository of the Surface it captures or was given, and never push',
      () =>
        Effect.gen(function* () {
          const surfaceOf = (workspaceId: string) => ({
            repoBindingId: `${workspaceId}-repo`,
            commit: 'a'.repeat(40),
            baseCommit: 'b'.repeat(40),
            name: 'web',
            definitionDigest: 'c'.repeat(64)
          })

          const captures = yield* heldStep('forge-capture', 'none')
          const given = yield* heldStep('forge-given-surface', 'none')

          yield* inRuntime(
            Effect.gen(function* () {
              const db = yield* Db

              yield* db
                .update(stepAttempts)
                .set({ captureJson: { surface: surfaceOf(captures.runner.workspaceId), targets: [] } })
                .where(eq(stepAttempts.id, captures.lease.workUnitId))
              yield* db
                .update(stepAttempts)
                .set({
                  launchJson: sql`${stepAttempts.launchJson} || jsonb_build_object('surfaces', jsonb_build_array(jsonb_build_object('name', 'web')))`
                })
                .where(eq(stepAttempts.id, given.lease.workUnitId))
            })
          )

          for (const mine of [captures, given]) {
            const before = tokensAsked.length

            expect(yield* mine.as(mine.rpc.ForgeAccess({ lease: mine.lease, purpose: 'fetch' }))).toBeDefined()
            expect(
              yield* refusalOf(mine.as(mine.rpc.ForgeAccess({ lease: mine.lease, purpose: 'push' })))
            ).toMatchObject({ code: 'capability_denied' })
            expect(tokensAsked.slice(before)).toEqual([{ owner: 'acme', name: 'platform', contents: 'read' }])
          }
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'refuses a lapsed lease, and a Work Unit that has no checkout',
      () =>
        Effect.gen(function* () {
          const lapsed = yield* heldStep('forge-lapsed', 'write')
          const bare = yield* heldStep('forge-bare', 'none')
          const before = tokensAsked.length

          yield* inRuntime(
            Effect.flatMap(Db, db =>
              db
                .update(workUnits)
                .set({ leaseExpiresAt: toDate(wallClockMillis() - 1_000) })
                .where(eq(workUnits.id, lapsed.lease.workUnitId))
            )
          )

          const refusals = [
            yield* refusalOf(lapsed.as(lapsed.rpc.ForgeAccess({ lease: lapsed.lease, purpose: 'push' }))),
            yield* refusalOf(bare.as(bare.rpc.ForgeAccess({ lease: bare.lease, purpose: 'fetch' }))),
            // A program holds its lease, but no repository of its own.
            yield* refusalOf(bare.as(bare.rpc.ForgeAccess({ lease: bare.program, purpose: 'fetch' })))
          ]

          expect(refusals.map(refusal => refusal.code)).toEqual([
            'stale_lease',
            'capability_denied',
            'capability_denied'
          ])
          expect(tokensAsked).toHaveLength(before)
          expect(yield* auditedRefusals(bare.runner.runnerId)).toHaveLength(2)
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      "answers none for a repository no connection reaches, so the Runner's own git auth is used",
      () =>
        Effect.gen(function* () {
          const mine = yield* heldStep('forge-unconnected', 'write', false)

          expect(yield* mine.as(mine.rpc.ForgeAccess({ lease: mine.lease, purpose: 'push' }))).toBeUndefined()
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      "gives an approved deploy to a target that names Runners its released tags and its target's Secrets, on a Runner that deploys from them",
      () =>
        Effect.gen(function* () {
          const mine = yield* claimedRun(`${id}-released-deploy`, true)
          const { workspaceId, runnerId, replicaId } = mine.runner
          const released = { tag: 'v1.0.0', revision: 'c'.repeat(40) }

          const change = <E>(write: (db: Db['Service']) => Effect.Effect<unknown, E>) =>
            inRuntime(Effect.flatMap(Db, write))

          const reporting = (reported: { readonly deployFromRelease: boolean; readonly deploySecrets: boolean }) =>
            change(db =>
              db
                .update(runners)
                .set({
                  capabilitiesJson: { ...capabilities, deploy: true, deployBesideSlots: true, ...reported }
                })
                .where(eq(runners.id, runnerId))
            )

          const claim = (idempotencyKey: string) =>
            mine.as(
              mine.rpc.Claim({
                runnerReplicaId: replicaId,
                capacitySlot: 'deploy-1',
                pool: 'io',
                deployOnly: true,
                idempotencyKey: `${runnerId}-${idempotencyKey}`,
                leaseDurationSeconds: 600
              })
            )

          yield* inRuntime(
            Effect.flatMap(ProgramRunStore, store =>
              store.startVerification(mine.lease, {
                step: 'deploy',
                deferredName: 'deploy/deploy',
                revision: 'head-1',
                checks: ['e2e']
              })
            )
          )
          yield* change(db =>
            Effect.gen(function* () {
              const now = toDate(wallClockMillis())

              const [binding] = yield* db
                .update(repoBindings)
                .set({ deployTargetRunnersJson: { production: [runnerId] } })
                .where(eq(repoBindings.workspaceId, workspaceId))
                .returning()

              yield* db.insert(releases).values({
                id: `${workspaceId}-release`,
                workspaceId,
                repoBindingId: binding?.id ?? '',
                ...released,
                version: '1.0.0',
                prerelease: false,
                source: 'forge',
                publishedAt: now,
                createdAt: now,
                updatedAt: now
              })
              yield* db
                .update(runVerifications)
                .set({ deployJson: { tag: released.tag } })
                .where(eq(runVerifications.runId, mine.run.id))
            })
          )

          const current = { deployFromRelease: true, deploySecrets: true }

          yield* reporting(current)
          expect((yield* claim('unapproved')).workUnit).toBeUndefined()

          const [binding] = yield* inRuntime(
            Db.use(db => db.select().from(repoBindings).where(eq(repoBindings.workspaceId, workspaceId)))
          )

          yield* change(db =>
            db.insert(deployApprovals).values({
              workspaceId,
              repoBindingId: binding?.id ?? '',
              target: 'production',
              ...released,
              filesJson: deployFiles,
              verificationId: 'an-earlier-deploy',
              questionId: 'an-earlier-question',
              approvedByUserId: 'user-1',
              approvedAt: toDate(wallClockMillis())
            })
          )

          for (const lacked of ['deployFromRelease', 'deploySecrets'] as const) {
            yield* reporting({ ...current, [lacked]: false })
            expect((yield* claim(`without-${lacked}`)).workUnit).toBeUndefined()
          }

          yield* reporting(current)

          // Its replica drains under memory pressure, which holds every claim but this one.
          const problem = { message: 'x', fix: 'x', startedAt: '2026-12-26T22:40:00.000Z' }
          const memory = { ...problem, code: 'memory_pressure' } as const

          const draining = (problemsJson: (typeof runners.$inferInsert)['problemsJson']) =>
            change(db =>
              Effect.andThen(
                db.update(runners).set({ problemsJson }).where(eq(runners.id, runnerId)),
                db
                  .update(runnerReplicas)
                  .set({ healthStatus: 'degraded', drainState: 'draining' })
                  .where(eq(runnerReplicas.id, replicaId))
              )
            )

          yield* draining([memory, { ...problem, code: 'disk_low' }])
          expect((yield* refusalOf(claim('disk-low'))).message).toContain('replica_not_accepting')

          yield* draining([memory])

          for (const pool of ['io', 'compute'] as const) {
            const inSlot = mine.rpc.Claim({
              runnerReplicaId: replicaId,
              capacitySlot: `${pool}-1`,
              pool,
              idempotencyKey: `${runnerId}-${pool}`
            })

            expect((yield* refusalOf(mine.as(inSlot))).message).toContain('replica_not_accepting')
          }

          expect((yield* claim('newer')).workUnit).toMatchObject({
            deploy: {
              tag: released.tag,
              released: { deployed: released, script: released },
              deploySecrets: { NPM_TOKEN: 'the-target-value' }
            }
          })
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      "lets a verification fetch, and push only as a command that changes the Run's branch or as a train",
      () =>
        Effect.gen(function* () {
          const mine = yield* claimedRun(`${id}-forge-verify`, true, olderGitlab)
          const { workspaceId } = mine.runner

          yield* inRuntime(
            Effect.gen(function* () {
              const now = toDate(wallClockMillis())

              yield* (yield* Db).insert(integrations).values({
                id: `${workspaceId}-gitlab`,
                workspaceId,
                provider: 'gitlab',
                status: 'connected',
                settingsJson: { host: olderGitlab, authKind: 'gitlab_oauth' },
                runnerTokenGraceEndsAt: inThirtyDays(),
                createdAt: now,
                updatedAt: now
              })
              yield* (yield* ProgramRunStore).startVerification(mine.lease, {
                step: 'verify',
                deferredName: 'verify/verify',
                revision: 'head-1',
                checks: ['e2e']
              })
            })
          )

          const lease = yield* claimedLease(mine, 'verification')
          const ask = (purpose: 'fetch' | 'push') => mine.as(mine.rpc.ForgeAccess({ lease, purpose }))
          const issued = { username: 'oauth2', password: 'issued-token' }

          expect(yield* ask('fetch')).toEqual(issued)
          expect(yield* refusalOf(ask('push'))).toMatchObject({ code: 'capability_denied' })

          yield* inRuntime(
            Effect.flatMap(Db, db =>
              db
                .update(runVerifications)
                .set({ commandJson: { run: 'format', branch: 'kitman/run-1' } })
                .where(eq(runVerifications.id, lease.workUnitId))
            )
          )

          expect(yield* ask('push')).toEqual(issued)

          yield* inRuntime(
            Effect.flatMap(Db, db =>
              db
                .update(runVerifications)
                .set({
                  commandJson: null,
                  trainJson: { branch: 'kitman/train/main', target: 'main', heads: ['a'.repeat(40)] }
                })
                .where(eq(runVerifications.id, lease.workUnitId))
            )
          )

          expect(yield* ask('push')).toEqual(issued)
        }).pipe(Effect.scoped),
      30_000
    )

    /** Settles the held Step and its Run, and records the checkpoint it left, on `ref` when it pushed one. */
    const settledCheckpoint = (
      { run, runner, lease }: Pick<Effect.Success<ReturnType<typeof heldStep>>, 'run' | 'runner' | 'lease'>,
      ref: string | null
    ) =>
      inRuntime(
        Effect.gen(function* () {
          const db = yield* Db

          yield* db.insert(stepAttemptCheckpoints).values({
            stepAttemptId: lease.workUnitId,
            workspaceId: runner.workspaceId,
            runId: run.id,
            stepKey: 'build',
            attempt: 1,
            repoBindingId: `${runner.workspaceId}-repo`,
            ref
          })
          yield* db.update(stepAttempts).set({ status: 'completed' }).where(eq(stepAttempts.id, lease.workUnitId))
          yield* db.update(runs).set({ status: 'completed' }).where(eq(runs.id, run.id))
        })
      )

    /** Copies the held Step's settled checkpoint `count` times, in no repository. */
    const otherSettledCheckpoints = (
      { lease }: Pick<Effect.Success<ReturnType<typeof heldStep>>, 'lease'>,
      count: number
    ) =>
      inRuntime(
        Effect.gen(function* () {
          const db = yield* Db
          const copied = sql`generate_series(1, ${sql.raw(String(count))}) as n`

          const from = (table: 'work_units' | 'step_attempts' | 'step_attempt_checkpoints', id: string, set: string) =>
            db.execute(
              sql`insert into ${sql.raw(table)} select copy.* from ${sql.raw(table)} as original, ${copied}, jsonb_populate_record(original, ${sql.raw(set)}) as copy where original.${sql.raw(id)} = ${lease.workUnitId}`
            )

          yield* from('work_units', 'id', "jsonb_build_object('id', original.id || '-' || n, 'status', 'completed')")
          yield* from('step_attempts', 'id', "jsonb_build_object('id', original.id || '-' || n, 'attempt', 1 + n)")
          yield* from(
            'step_attempt_checkpoints',
            'step_attempt_id',
            "jsonb_build_object('step_attempt_id', original.step_attempt_id || '-' || n, 'repo_binding_id', null)"
          )
        })
      )

    /** Has the Runner serve only the Teams granted to it, and grants it none. */
    const withoutTeams = (runnerId: string) =>
      inRuntime(
        Effect.flatMap(Db, db => db.update(runners).set({ teamAccessMode: 'selected' }).where(eq(runners.id, runnerId)))
      )

    it.live(
      'issues a reach probe a token that only reads the one repository it names',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldStep('fetch-served', 'none')
          const repoBindingId = `${mine.runner.workspaceId}-repo`
          const before = tokensAsked.length

          expect(yield* mine.as(mine.rpc.RepositoryFetchAccess({ repoBindingId }))).toEqual({
            username: 'x-access-token',
            password: 'issued-token'
          })
          expect(tokensAsked.slice(before)).toEqual([{ owner: 'acme', name: 'platform', contents: 'read' }])
          expect(yield* auditedRefusals(mine.runner.runnerId)).toEqual([])
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'refuses the reach probe of a repository the Runner may not serve, and audits it',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldStep('fetch-refused', 'none')
          const theirs = yield* heldStep('fetch-theirs', 'none')
          const { runnerId, workspaceId } = mine.runner
          const teamRepo = `${workspaceId}-repo`
          const theirRepo = `${theirs.runner.workspaceId}-repo`
          const before = tokensAsked.length
          yield* withoutTeams(runnerId)

          for (const repoBindingId of [teamRepo, theirRepo, 'no-such-repo', `${teamRepo}\u0000`])
            expect(yield* refusalOf(mine.as(mine.rpc.RepositoryFetchAccess({ repoBindingId })))).toMatchObject({
              code: 'not_found',
              status: 404,
              message: 'RepoBinding not found'
            })

          expect(tokensAsked).toHaveLength(before)
          expect(yield* auditedRefusals(runnerId)).toEqual(
            [teamRepo, theirRepo, 'no-such-repo', teamRepo].map(repoBindingId => ({
              workspaceId,
              actorId: mine.runner.agentId,
              metadata: { runnerId, repoBindingId, purpose: 'fetch', reason: 'not_found' }
            }))
          )
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'refuses the checkpoint cleanup of a repository with no settled checkpoint for the Runner, and audits it',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldStep('cleanup-none', 'write')
          const refless = yield* heldStep('cleanup-refless', 'write')
          const teamless = yield* heldStep('cleanup-teamless', 'write')
          const theirs = yield* heldStep('cleanup-theirs', 'write')
          const before = tokensAsked.length

          yield* settledCheckpoint(refless, null)
          yield* settledCheckpoint(teamless, 'refs/kitman/checkpoints/run-1/attempt-1')
          yield* settledCheckpoint(theirs, 'refs/kitman/checkpoints/run-1/attempt-1')
          yield* withoutTeams(teamless.runner.runnerId)

          for (const [asking, repository, code] of [
            [mine, mine, 'capability_denied'],
            [refless, refless, 'capability_denied'],
            [teamless, teamless, 'not_found'],
            [mine, theirs, 'not_found']
          ] as const) {
            const repoBindingId = `${repository.runner.workspaceId}-repo`

            expect(yield* refusalOf(asking.as(asking.rpc.CheckpointCleanupAccess({ repoBindingId })))).toMatchObject({
              code
            })
            expect((yield* auditedRefusals(asking.runner.runnerId)).at(-1)).toEqual({
              workspaceId: asking.runner.workspaceId,
              actorId: asking.runner.agentId,
              metadata: { runnerId: asking.runner.runnerId, repoBindingId, purpose: 'push', reason: code }
            })
          }

          expect(tokensAsked).toHaveLength(before)
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'issues the checkpoint cleanup a token for its one repository until Kitman forgets the last checkpoint there',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldStep('cleanup-settled', 'write')
          const ask = mine.as(mine.rpc.CheckpointCleanupAccess({ repoBindingId: `${mine.runner.workspaceId}-repo` }))
          const before = tokensAsked.length

          yield* settledCheckpoint(mine, 'refs/kitman/checkpoints/run-1/attempt-1')

          expect(yield* mine.as(mine.rpc.SettledCheckpoints())).toHaveLength(1)
          expect(yield* ask).toEqual({ username: 'x-access-token', password: 'issued-token' })
          expect(tokensAsked.slice(before)).toEqual([{ owner: 'acme', name: 'platform', contents: 'write' }])
          expect(yield* auditedRefusals(mine.runner.runnerId)).toEqual([])

          // More than one `SettledCheckpoints` answer holds.
          yield* otherSettledCheckpoints(mine, 150)
          expect(yield* mine.as(mine.rpc.SettledCheckpoints())).toHaveLength(100)
          expect(yield* ask).toBeDefined()

          yield* mine.as(mine.rpc.ForgetCheckpoints({ stepAttemptIds: [mine.lease.workUnitId] }))
          expect(yield* refusalOf(ask)).toMatchObject({ code: 'capability_denied' })
        }).pipe(Effect.scoped),
      30_000
    )

    const changeRepository = (repoBindingId: string, change: Partial<typeof repoBindings.$inferInsert>) =>
      inRuntime(Effect.flatMap(Db, db => db.update(repoBindings).set(change).where(eq(repoBindings.id, repoBindingId))))

    it.live(
      "refuses a Workspace's own repository to a shared Runner of selected Teams until it is granted one",
      () =>
        Effect.gen(function* () {
          const mine = yield* heldStep('fetch-ungranted', 'write')
          const { runnerId, workspaceId } = mine.runner
          const repoBindingId = `${workspaceId}-repo`
          const probe = mine.as(mine.rpc.RepositoryFetchAccess({ repoBindingId }))

          yield* changeRepository(repoBindingId, { teamId: null })
          expect(yield* probe).toBeDefined()

          yield* settledCheckpoint(mine, 'refs/kitman/checkpoints/run-1/attempt-1')
          yield* withoutTeams(runnerId)
          const before = tokensAsked.length

          expect(yield* refusalOf(probe)).toMatchObject({ code: 'not_found' })
          expect(yield* refusalOf(mine.as(mine.rpc.CheckpointCleanupAccess({ repoBindingId })))).toMatchObject({
            code: 'not_found'
          })
          expect(yield* mine.as(mine.rpc.SettledCheckpoints())).toEqual([])
          expect(tokensAsked).toHaveLength(before)

          yield* inRuntime(
            Effect.flatMap(Db, db =>
              db
                .insert(runnerTeamGrants)
                .values({ id: createId(), runnerId, workspaceId, teamId: `${workspaceId}-team` })
            )
          )

          expect(yield* probe).toBeDefined()
          expect(yield* mine.as(mine.rpc.SettledCheckpoints())).toHaveLength(1)
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'refuses a removed repository, except to delete the checkpoints settled Runs left there',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldStep('fetch-removed', 'write')
          const { runnerId, workspaceId } = mine.runner
          const repoBindingId = `${workspaceId}-repo`
          const fetch = mine.as(mine.rpc.RepositoryFetchAccess({ repoBindingId }))
          const cleanup = mine.as(mine.rpc.CheckpointCleanupAccess({ repoBindingId }))

          yield* changeRepository(repoBindingId, { status: 'disabled' })
          const before = tokensAsked.length

          expect(yield* refusalOf(fetch)).toMatchObject({ code: 'not_found', message: 'RepoBinding not found' })
          expect(tokensAsked).toHaveLength(before)
          expect(yield* auditedRefusals(runnerId)).toEqual([
            {
              workspaceId,
              actorId: mine.runner.agentId,
              metadata: { runnerId, repoBindingId, purpose: 'fetch', reason: 'not_found' }
            }
          ])

          yield* settledCheckpoint(mine, 'refs/kitman/checkpoints/run-1/attempt-1')
          expect(yield* fetch).toBeDefined()
          expect(yield* cleanup).toBeDefined()

          yield* mine.as(mine.rpc.ForgetCheckpoints({ stepAttemptIds: [mine.lease.workUnitId] }))
          expect(yield* refusalOf(fetch)).toMatchObject({ code: 'not_found' })
          expect(yield* refusalOf(cleanup)).toMatchObject({ code: 'capability_denied' })
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      "gives an attached personal Runner only its owner's settled checkpoints, while the owner can read the Team there",
      () =>
        Effect.gen(function* () {
          const mine = yield* heldStep('cleanup-attached', 'write')
          const host = yield* heldStep('cleanup-host', 'write')
          const { runnerId } = mine.runner
          const { workspaceId } = host.runner
          const repoBindingId = `${workspaceId}-repo`
          const owner = `${runnerId}-owner`
          const fetch = mine.as(mine.rpc.RepositoryFetchAccess({ repoBindingId }))
          const cleanup = mine.as(mine.rpc.CheckpointCleanupAccess({ repoBindingId }))
          const listed = mine.as(mine.rpc.SettledCheckpoints())

          const change = <A, E>(write: (db: Db['Service']) => Effect.Effect<A, E>) =>
            inRuntime(Effect.flatMap(Db, write))

          const inHost = and(eq(members.organizationId, workspaceId), eq(members.userId, owner))

          yield* settledCheckpoint(host, 'refs/kitman/checkpoints/run-1/attempt-1')
          yield* change(db =>
            Effect.gen(function* () {
              yield* db.insert(users).values({ id: owner, name: 'Owner', email: `${owner}@example.com` })
              yield* db.insert(members).values(
                [mine.runner.workspaceId, workspaceId].map(organizationId => ({
                  id: `${owner}-${organizationId}`,
                  organizationId,
                  userId: owner,
                  createdAt: toDate(wallClockMillis())
                }))
              )
              yield* db
                .update(runners)
                .set({ scopeKind: 'personal', ownerUserId: owner, teamAccessMode: 'all' })
                .where(eq(runners.id, runnerId))
            })
          )

          expect(yield* refusalOf(fetch)).toMatchObject({ code: 'not_found' })
          yield* change(db => db.insert(runnerWorkspaceAttachments).values({ runnerId, workspaceId }))

          // Another member requested the Run.
          expect(yield* fetch).toBeDefined()
          expect(yield* refusalOf(cleanup)).toMatchObject({ code: 'capability_denied' })
          expect(yield* listed).toEqual([])
          yield* mine.as(mine.rpc.ForgetCheckpoints({ stepAttemptIds: [host.lease.workUnitId] }))
          expect(yield* host.as(host.rpc.SettledCheckpoints())).toHaveLength(1)

          yield* change(db =>
            db
              .update(runs)
              .set({
                triggerJson: sql`jsonb_set(${runs.triggerJson}, '{metadata,requestedByUserId}', to_jsonb(${owner}::text))`
              })
              .where(eq(runs.id, host.run.id))
          )
          expect(yield* cleanup).toBeDefined()
          expect(yield* listed).toHaveLength(1)

          const team = eq(teams.id, `${workspaceId}-team`)

          yield* change(db => db.update(teams).set({ visibility: 'private' }).where(team))
          expect(yield* refusalOf(fetch)).toMatchObject({ code: 'not_found' })
          expect(yield* refusalOf(cleanup)).toMatchObject({ code: 'not_found' })
          expect(yield* listed).toEqual([])

          yield* change(db => db.update(teams).set({ visibility: 'workspace' }).where(team))
          expect(yield* cleanup).toBeDefined()

          yield* change(db => db.delete(members).where(inHost))
          expect(yield* refusalOf(fetch)).toMatchObject({ code: 'not_found' })
          expect(yield* refusalOf(cleanup)).toMatchObject({ code: 'not_found' })
          expect(yield* listed).toEqual([])
        }).pipe(Effect.scoped),
      30_000
    )
  })

  describe('a GitLab token for one project', () => {
    /** A verification a Runner holds in a repository of `host`, which its Workspace is connected to by OAuth. */
    const heldVerification = (
      name: string,
      host = 'gitlab.com',
      policy: Partial<Pick<typeof integrations.$inferInsert, 'runnerTokenNoticeDue' | 'runnerTokenGraceEndsAt'>> = {}
    ) =>
      Effect.gen(function* () {
        const mine = yield* claimedRun(`${id}-${name}`, true, host)
        const { workspaceId, runnerId, replicaId } = mine.runner

        yield* inRuntime(
          Effect.gen(function* () {
            const now = toDate(wallClockMillis())

            yield* (yield* Db).insert(integrations).values({
              id: `${workspaceId}-gitlab`,
              workspaceId,
              provider: 'gitlab',
              status: 'connected',
              settingsJson: { host, authKind: 'gitlab_oauth' },
              ...policy,
              createdAt: now,
              updatedAt: now
            })
            yield* (yield* ProgramRunStore).startVerification(mine.lease, {
              step: 'verify',
              deferredName: 'verify/verify',
              revision: 'head-1',
              checks: ['e2e']
            })
          })
        )

        const claimed = (key: string) =>
          Effect.gen(function* () {
            const { workUnit } = yield* mine.as(
              mine.rpc.Claim({
                runnerReplicaId: replicaId,
                capacitySlot: 'slot-2',
                pool: 'compute',
                idempotencyKey: `${runnerId}-${key}`,
                leaseDurationSeconds: 600
              })
            )

            if (workUnit?.kind !== 'verification') return yield* new TestFailure({ message: 'expected a verification' })

            // Such a command's change goes to the Run's branch, so the verification may push.
            yield* inRuntime(
              Effect.flatMap(Db, db =>
                db
                  .update(runVerifications)
                  .set({ commandJson: { run: 'format', branch: 'kitman/run-1' } })
                  .where(eq(runVerifications.id, workUnit.id))
              )
            )
            const { leaseExpiresAt: _expires, lastHeartbeatAt: _heartbeat, ...lease } = workUnit.lease

            return { ...lease, workUnitId: workUnit.id }
          })

        type Lease = Effect.Success<ReturnType<typeof claimed>>

        return {
          ...mine,
          claimed,
          repoBindingId: `${workspaceId}-team-repo`,
          connectionId: `${workspaceId}-gitlab`,
          ask: (lease: Lease, purpose: 'fetch' | 'push') => mine.as(mine.rpc.ForgeAccess({ lease, purpose })),
          settle: ({ workUnitId, ...lease }: Lease) =>
            mine.as(
              mine.rpc.Complete({
                workUnitId,
                lease,
                idempotencyKey: `${workUnitId}-complete`,
                outcome: { status: 'failed', failureSummary: 'It broke' }
              })
            )
        }
      })

    const madeFor = (runnerId: string) => gitlab.tokens.filter(token => token.name.endsWith(`runner-${runnerId}`))

    const sweep = inRuntime(Effect.flatMap(ForgeTokens, tokens => tokens.revokeEnded))

    const storedFor = (runnerId: string) =>
      inRuntime(Effect.flatMap(Db, db => db.select().from(forgeTokenRows).where(eq(forgeTokenRows.runnerId, runnerId))))

    /** Sets back what a revocation's next try waits for. */
    const retryDue = (runnerId: string) =>
      inRuntime(
        Effect.flatMap(Db, db =>
          db
            .update(forgeTokenRows)
            .set({ revokeTriedAt: toDate(wallClockMillis() - 3_600_000) })
            .where(eq(forgeTokenRows.runnerId, runnerId))
        )
      )

    /** Ends the Runner's tokens `minutes` from now. */
    const expiring = (runnerId: string, minutes: number) =>
      inRuntime(
        Effect.flatMap(Db, db =>
          db
            .update(forgeTokenRows)
            .set({ expiresAt: toDate(wallClockMillis() + minutes * 60_000) })
            .where(eq(forgeTokenRows.runnerId, runnerId))
        )
      )

    const removed = (runnerId: string) =>
      inRuntime(
        Effect.flatMap(Db, db => db.update(runners).set({ status: 'disabled' }).where(eq(runners.id, runnerId)))
      )

    const refusing = (refusal: 'make' | 'check' | 'revoke', status: number) =>
      Effect.acquireRelease(
        Effect.sync(() => void (gitlab.refuses[refusal] = status)),
        () => Effect.sync(() => void (gitlab.refuses[refusal] = undefined))
      )

    it.live(
      "is made on first need with only the purpose's permission, and shared by the Runner's transfers",
      () =>
        Effect.gen(function* () {
          const mine = yield* heldVerification('token-made')
          const lease = yield* mine.claimed('first')

          expect(madeFor(mine.runner.runnerId)).toEqual([])

          const fetches = yield* Effect.all([mine.ask(lease, 'fetch'), mine.ask(lease, 'fetch')], {
            concurrency: 'unbounded'
          })

          const push = yield* mine.ask(lease, 'push')
          const [fetchToken, pushToken, ...others] = madeFor(mine.runner.runnerId)

          expect(others).toEqual([])
          expect([fetchToken, pushToken]).toMatchObject([
            { permissions: ['download_code'], projects: [1001] },
            { permissions: ['push_code'], projects: [1001] }
          ])
          expect(fetches).toEqual([
            { username: 'oauth2', password: fetchToken?.token },
            { username: 'oauth2', password: fetchToken?.token }
          ])
          expect(push).toEqual({ username: 'oauth2', password: pushToken?.token })
          expect(yield* mine.ask(lease, 'push')).toEqual(push)

          const stored = yield* storedFor(mine.runner.runnerId)

          expect(stored.map(row => row.externalId).sort()).toEqual([fetchToken?.id, pushToken?.id])
          expect(encodeJsonStringSync(stored.map(row => ({ ...row.encryptedTokenJson })))).not.toContain('made-')

          yield* refusalOf(mine.as(mine.rpc.ForgeAccess({ lease, purpose: 'agent' })))
          expect(madeFor(mine.runner.runnerId)).toHaveLength(2)
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'is one for all the work of a Runner in a repository, and outlives each Work Unit, as GitLab emails about each',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldVerification('token-shared')
          const lease = yield* mine.claimed('first')
          const given = yield* mine.ask(lease, 'fetch')

          yield* mine.settle(lease)
          yield* sweep

          const own = yield* mine.as(mine.rpc.RepositoryFetchAccess({ repoBindingId: mine.repoBindingId }))

          expect(own).toEqual(given)
          expect(madeFor(mine.runner.runnerId).map(token => token.revoked)).toEqual([false])
          expect(isRunnerRpcError(yield* Effect.flip(mine.ask(lease, 'fetch')))).toBe(true)
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'is made anew once someone revoked it at GitLab, and close to its end',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldVerification('token-replaced')
          const { runnerId } = mine.runner
          const ask = mine.as(mine.rpc.RepositoryFetchAccess({ repoBindingId: mine.repoBindingId }))
          const first = yield* ask
          const [made] = madeFor(runnerId)

          if (made === undefined) return yield* new TestFailure({ message: 'expected a token' })
          made.revoked = true

          const second = yield* ask
          expect(second).not.toEqual(first)
          expect(yield* storedFor(runnerId)).toHaveLength(1)

          yield* expiring(runnerId, 6)
          expect(yield* ask).toEqual(second)
          yield* expiring(runnerId, 4)
          expect(yield* ask).not.toEqual(second)
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'is made anew when GitLab refuses to check it, but still revoked with its Runner, and given out while GitLab is down',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldVerification('token-check-refused')
          const { runnerId } = mine.runner
          const ask = mine.as(mine.rpc.RepositoryFetchAccess({ repoBindingId: mine.repoBindingId }))
          const first = yield* ask

          yield* Effect.scoped(
            Effect.andThen(
              refusing('check', 500),
              Effect.map(ask, given => expect(given).toEqual(first))
            )
          )

          const second = yield* Effect.scoped(Effect.andThen(refusing('check', 401), ask))

          expect(second).not.toEqual(first)
          expect(yield* ask).toEqual(second)
          expect(yield* storedFor(runnerId)).toHaveLength(2)

          yield* removed(runnerId)
          yield* retryDue(runnerId)
          yield* sweep
          expect(madeFor(runnerId).map(token => token.revoked)).toEqual([true, true])
          expect(yield* storedFor(runnerId)).toEqual([])
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'is still revoked with its Runner until a day past its expiry, as a GitLab west of UTC ends it later',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldVerification('token-midnight')
          const { runnerId } = mine.runner
          yield* mine.as(mine.rpc.RepositoryFetchAccess({ repoBindingId: mine.repoBindingId }))

          yield* expiring(runnerId, -23 * 60)
          yield* removed(runnerId)
          yield* sweep
          expect(madeFor(runnerId).map(token => token.revoked)).toEqual([true])
          expect(yield* storedFor(runnerId)).toEqual([])
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'is left to expire and then forgotten, never revoked for its age',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldVerification('token-expired')
          const { runnerId } = mine.runner
          yield* mine.as(mine.rpc.RepositoryFetchAccess({ repoBindingId: mine.repoBindingId }))

          yield* expiring(runnerId, -60)
          yield* sweep
          expect(yield* storedFor(runnerId)).toHaveLength(1)

          yield* expiring(runnerId, -25 * 60)
          yield* sweep
          expect(yield* storedFor(runnerId)).toEqual([])
          expect(madeFor(runnerId).map(token => token.revoked)).toEqual([false])
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'is revoked by the sweep once its Runner is removed, tried again until GitLab agrees',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldVerification('token-runner-removed')
          const { runnerId } = mine.runner
          yield* mine.as(mine.rpc.RepositoryFetchAccess({ repoBindingId: mine.repoBindingId }))
          yield* removed(runnerId)

          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* refusing('revoke', 500)
              yield* sweep
              expect(yield* storedFor(runnerId)).toMatchObject([{ revokeTriedAt: expect.any(Date) }])
            })
          )

          yield* sweep
          expect(madeFor(runnerId).map(token => token.revoked)).toEqual([false])
          yield* retryDue(runnerId)
          yield* sweep
          expect(madeFor(runnerId).map(token => token.revoked)).toEqual([true])
          expect(yield* storedFor(runnerId)).toEqual([])
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      "never gives a Runner the connection's token for a GitLab of 19.2 or newer, also when GitLab makes none",
      () =>
        Effect.gen(function* () {
          const mine = yield* heldVerification('token-refused')
          const lease = yield* mine.claimed('first')
          const { runnerId } = mine.runner

          const calls = [
            mine.ask(lease, 'fetch'),
            mine.ask(lease, 'push'),
            mine.as(mine.rpc.GitCredential({ repoBindingId: mine.repoBindingId })),
            mine.as(mine.rpc.RepositoryFetchAccess({ repoBindingId: mine.repoBindingId }))
          ]

          for (const [status, answered] of [
            [422, 400],
            [403, 400],
            [503, 503]
          ] as const)
            yield* Effect.scoped(
              Effect.gen(function* () {
                yield* refusing('make', status)

                for (const call of calls) {
                  const refused = yield* Effect.flip(call)

                  expect(refused).toMatchObject({ status: answered })
                  expect(refused.message).toContain(String(status))
                }
              })
            )

          const given = yield* Effect.forEach(calls, call => Effect.map(call, credential => credential?.password))
          expect(given).toEqual(given.map(() => expect.stringMatching(/^made-/)))
          expect(given[3]).toBe(given[0])
          expect(madeFor(runnerId).map(token => token.permissions)).toEqual([
            ['download_code'],
            ['push_code'],
            ['download_code', 'push_code']
          ])
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'lets the checkpoint cleanup push and no more, also when GitLab makes no token',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldVerification('token-cleanup')
          const { runnerId, workspaceId } = mine.runner
          const ask = mine.as(mine.rpc.CheckpointCleanupAccess({ repoBindingId: mine.repoBindingId }))

          yield* inRuntime(
            Effect.gen(function* () {
              const db = yield* Db

              const { stepAttemptId } = yield* (yield* ProgramRunStore).startAgentStep(mine.lease, {
                step: 'build',
                deferredName: 'agent_work/build',
                role: 'implementer',
                agentId: 'agent-implementer',
                prompt: 'Build it',
                outputSchema: { type: 'object' }
              })

              yield* db.insert(stepAttemptCheckpoints).values({
                stepAttemptId,
                workspaceId,
                runId: mine.run.id,
                stepKey: 'build',
                attempt: 1,
                repoBindingId: mine.repoBindingId,
                ref: 'refs/kitman/checkpoints/run-1/attempt-1'
              })
              yield* db.update(stepAttempts).set({ status: 'completed' }).where(eq(stepAttempts.id, stepAttemptId))
              yield* db.update(runs).set({ status: 'completed' }).where(eq(runs.id, mine.run.id))
            })
          )

          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* refusing('make', 422)
              expect(yield* Effect.flip(ask)).toMatchObject({ status: 400 })
            })
          )

          expect(yield* ask).toEqual({ username: 'oauth2', password: expect.stringMatching(/^made-/) })
          expect(madeFor(runnerId).map(token => token.permissions)).toEqual([['push_code']])
        }).pipe(Effect.scoped),
      30_000
    )

    type Held = Effect.Success<ReturnType<typeof heldVerification>>

    /** Every call that gives a Runner a credential for the repository. */
    const everyCall = (mine: Held, lease: Effect.Success<ReturnType<Held['claimed']>>) =>
      [
        ['fetch', mine.ask(lease, 'fetch')],
        ['push', mine.ask(lease, 'push')],
        ['fetch', mine.as(mine.rpc.RepositoryFetchAccess({ repoBindingId: mine.repoBindingId }))],
        ['fetch', mine.as(mine.rpc.GitCredential({ repoBindingId: mine.repoBindingId }))]
      ] as const

    const enterCommand = (mine: Held, purpose: 'fetch' | 'push') =>
      `<command> | kitman repo token set ${mine.runner.workspaceId}-team/platform --purpose ${purpose}`

    const personOf = (mine: Pick<Held, 'runner'>) =>
      ({ actorType: 'human', actorId: mine.runner.ownerId, userId: mine.runner.ownerId }) satisfies ActorContext

    /** Enters `token` as a person who made it at GitLab. */
    const enter = (
      mine: Pick<Held, 'runner' | 'repoBindingId'>,
      purpose: 'fetch' | 'push' | 'agent',
      token: string,
      persons: PersonsToken
    ) => {
      gitlab.personsTokens.set(token, persons)

      return inRuntime(
        Effect.flatMap(RepoTokens, tokens =>
          tokens.set({
            actor: personOf(mine),
            workspaceId: mine.runner.workspaceId,
            repoBindingId: mine.repoBindingId,
            purpose,
            token: Redacted.make(token)
          })
        )
      )
    }

    it.live(
      "is not made at an older GitLab, whose connection's own token serves Runners for 30 days once its people were told",
      () =>
        Effect.gen(function* () {
          const mine = yield* heldVerification('token-older', olderGitlab, { runnerTokenNoticeDue: true })
          const lease = yield* mine.claimed('first')
          const issued = { username: 'oauth2', password: 'issued-token' }

          for (const [, call] of everyCall(mine, lease)) expect(yield* call).toEqual(issued)

          expect(madeFor(mine.runner.runnerId)).toEqual([])
          expect(yield* storedFor(mine.runner.runnerId)).toEqual([])

          const [connection] = yield* inRuntime(
            Effect.flatMap(Db, db => db.select().from(integrations).where(eq(integrations.id, mine.connectionId)))
          )

          expect(connection?.runnerTokenNoticeDue).toBe(false)

          const left = (connection?.runnerTokenGraceEndsAt?.getTime() ?? 0) - wallClockMillis()

          expect(left).toBeGreaterThan(30 * dayMs - 60_000)
          expect(left).toBeLessThanOrEqual(30 * dayMs)
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'fails a transfer that has none once the 30 days are over, naming the command that enters one',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldVerification('token-missing', olderGitlab, {
            runnerTokenGraceEndsAt: toDate(wallClockMillis() - 1_000)
          })

          const lease = yield* mine.claimed('first')

          for (const [purpose, call] of everyCall(mine, lease)) {
            const refused = yield* refusalOf(call)

            expect(refused).toMatchObject({ code: 'forge_token_missing', status: 400 })
            expect(refused.message).toContain(enterCommand(mine, purpose))
          }
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      "never lets a Runner have the connection's own token after the 30 days, on any GitLab version",
      () =>
        Effect.gen(function* () {
          for (const [name, host] of [
            ['older', olderGitlab],
            ['newer', 'gitlab.com']
          ] as const) {
            const mine = yield* heldVerification(`token-over-${name}`, host, {
              runnerTokenGraceEndsAt: toDate(wallClockMillis() - 1_000)
            })

            const lease = yield* mine.claimed('first')
            const calls = everyCall(mine, lease).map(([, call]) => call)
            const given: (string | undefined)[] = []

            const collect = Effect.forEach(calls, call =>
              Effect.match(call, {
                onFailure: () => undefined,
                onSuccess: credential => void given.push(credential?.password)
              })
            )

            yield* Effect.scoped(Effect.andThen(refusing('make', 403), collect))
            yield* collect
            yield* enter(mine, 'fetch', `entered-over-${name}`, { scope: 'read_repository' }).pipe(Effect.exit)
            yield* collect

            expect(given.length).toBeGreaterThan(0)
            expect(given).not.toContain('issued-token')
          }
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'is the one a person entered, for its repository and purpose only, and no answer to a person holds it',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldVerification('token-entered', olderGitlab)
          const other = yield* heldVerification('token-entered-other', olderGitlab)
          const lease = yield* mine.claimed('first')
          const otherLease = yield* other.claimed('first')

          const entered = yield* enter(mine, 'fetch', 'entered-to-fetch', { scope: 'read_repository' })

          expect(yield* mine.ask(lease, 'fetch')).toEqual({ username: 'oauth2', password: 'entered-to-fetch' })
          expect(yield* refusalOf(mine.ask(lease, 'push'))).toMatchObject({ code: 'forge_token_missing' })
          expect(yield* refusalOf(other.ask(otherLease, 'fetch'))).toMatchObject({ code: 'forge_token_missing' })
          expect(
            yield* refusalOf(mine.as(mine.rpc.GitCredential({ repoBindingId: mine.repoBindingId })))
          ).toMatchObject({ code: 'forge_token_missing' })

          yield* enter(mine, 'push', 'entered-to-push', { scope: 'write_repository' })
          expect(yield* mine.ask(lease, 'push')).toEqual({ username: 'oauth2', password: 'entered-to-push' })
          expect(yield* mine.ask(lease, 'fetch')).toEqual({ username: 'oauth2', password: 'entered-to-fetch' })

          const scope = {
            actor: personOf(mine),
            workspaceId: mine.runner.workspaceId,
            repoBindingId: mine.repoBindingId
          }

          const listed = yield* inRuntime(Effect.flatMap(RepoTokens, tokens => tokens.list(scope)))

          expect(listed.items).toEqual([
            { purpose: 'fetch', enteredByUserId: mine.runner.ownerId, enteredAt: expect.any(String) },
            { purpose: 'push', enteredByUserId: mine.runner.ownerId, enteredAt: expect.any(String) }
          ])

          const stored = yield* inRuntime(
            Effect.flatMap(Db, db =>
              db.select().from(repoTokenRows).where(eq(repoTokenRows.repoBindingId, mine.repoBindingId))
            )
          )

          const audited = yield* inRuntime(
            Effect.flatMap(Db, db =>
              db
                .select({
                  action: auditEvents.action,
                  actorId: auditEvents.actorId,
                  metadata: auditEvents.metadataJson
                })
                .from(auditEvents)
                .where(eq(auditEvents.entityId, mine.repoBindingId))
                .orderBy(auditEvents.createdAt)
            )
          )

          expect(audited).toEqual(
            ['fetch', 'push'].map(purpose => ({
              action: 'repo_token_set',
              actorId: mine.runner.ownerId,
              metadata: expect.objectContaining({ purpose })
            }))
          )
          expect(encodeUnknownJsonStringSync([entered, listed, stored, audited])).not.toContain('entered-to-')

          yield* inRuntime(Effect.flatMap(RepoTokens, tokens => tokens.remove({ ...scope, purpose: 'fetch' })))
          expect(yield* refusalOf(mine.ask(lease, 'fetch'))).toMatchObject({ code: 'forge_token_missing' })
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'is not used once the one a person entered has ended, and the refusal says so',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldVerification('token-ended', olderGitlab)
          const lease = yield* mine.claimed('first')

          const tomorrow = toDate(wallClockMillis() + dayMs)
            .toISOString()
            .slice(0, 10)

          yield* enter(mine, 'fetch', 'entered-to-end', { scope: 'read_repository', expiresOn: tomorrow })
          expect((yield* mine.ask(lease, 'fetch'))?.password).toBe('entered-to-end')

          const endedAt = toDate(wallClockMillis() - 1_000)

          yield* inRuntime(
            Effect.flatMap(Db, db =>
              db
                .update(repoTokenRows)
                .set({ endsAt: endedAt })
                .where(eq(repoTokenRows.repoBindingId, mine.repoBindingId))
            )
          )

          const refused = yield* refusalOf(mine.ask(lease, 'fetch'))

          expect(refused.message).toContain(`ended at ${endedAt.toISOString()}`)
          expect(refused.message).toContain(enterCommand(mine, 'fetch'))
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'names the command that enters one when a newer GitLab refuses to make it',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldVerification('token-refused-command')
          const lease = yield* mine.claimed('first')

          const refusedAt = inRuntime(
            Effect.flatMap(Db, db =>
              db
                .select({ fetch: repoBindings.runnerFetchTokenRefusedAt, push: repoBindings.runnerPushTokenRefusedAt })
                .from(repoBindings)
                .where(eq(repoBindings.id, mine.repoBindingId))
            )
          )

          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* refusing('make', 403)
              expect((yield* refusalOf(mine.ask(lease, 'push'))).message).toContain(enterCommand(mine, 'push'))
            })
          )
          expect(yield* refusedAt).toEqual([{ fetch: null, push: expect.any(Date) }])

          yield* mine.ask(lease, 'fetch')
          expect(yield* refusedAt).toEqual([{ fetch: null, push: expect.any(Date) }])

          yield* mine.ask(lease, 'push')
          expect(yield* refusedAt).toEqual([{ fetch: null, push: null }])
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'is the one a person entered for an agent, where a newer GitLab refuses to make it',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldStep('token-agent-entered', 'read', true, {
            provider: 'gitlab',
            host: 'gitlab.com',
            authKind: 'gitlab_oauth'
          })

          const repoBindingId = `${mine.runner.workspaceId}-repo`
          const ask = mine.as(mine.rpc.ForgeAccess({ lease: mine.lease, purpose: 'agent' }))
          yield* refusing('make', 403)

          expect(yield* refusalOf(ask)).toMatchObject({
            message: expect.stringContaining('kitman repo token set acme/platform --purpose agent')
          })

          const refusedAt = yield* inRuntime(
            Effect.flatMap(Db, db =>
              db
                .select({ fetch: repoBindings.runnerFetchTokenRefusedAt, push: repoBindings.runnerPushTokenRefusedAt })
                .from(repoBindings)
                .where(eq(repoBindings.id, repoBindingId))
            )
          )

          expect(refusedAt).toEqual([{ fetch: null, push: null }])

          yield* enter({ runner: mine.runner, repoBindingId }, 'agent', 'entered-for-agent', {
            scope: 'granular',
            permissions: ['read_project', 'download_code', 'read_merge_request', 'create_work_item']
          })
          expect(yield* ask).toEqual({ username: 'oauth2', password: 'entered-for-agent' })

          // As one entered before Kitman refused those that may do more.
          gitlab.personsTokens.set('entered-for-agent', {
            scope: 'granular',
            permissions: ['read_project', 'download_code', 'read_merge_request', 'create_work_item', 'push_code']
          })

          const refused = yield* refusalOf(ask)
          expect(refused).toMatchObject({ code: 'forge_token_missing', status: 400 })
          expect(refused.message).toContain('may do more than an agent may (push_code)')
          expect(refused.message).toContain('kitman repo token set acme/platform --purpose agent')
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'may be entered for a removed repository until the last checkpoint ref there is deleted, and is then forgotten',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldVerification('token-removed', olderGitlab)
          const { repoBindingId } = mine
          const fetch = mine.as(mine.rpc.RepositoryFetchAccess({ repoBindingId }))
          const cleanup = mine.as(mine.rpc.CheckpointCleanupAccess({ repoBindingId }))

          const kept = Effect.map(
            inRuntime(
              Effect.flatMap(Db, db =>
                db
                  .select({ purpose: repoTokenRows.purpose })
                  .from(repoTokenRows)
                  .where(eq(repoTokenRows.repoBindingId, repoBindingId))
              )
            ),
            rows => rows.map(row => row.purpose).toSorted()
          )

          const forgetUnused = inRuntime(Effect.flatMap(RepoTokens, tokens => tokens.forgetUnused))

          yield* enter(mine, 'fetch', 'entered-before-removal', { scope: 'read_repository' })

          const attemptId = yield* inRuntime(
            Effect.gen(function* () {
              const { stepAttemptId } = yield* (yield* ProgramRunStore).startAgentStep(mine.lease, {
                step: 'build',
                deferredName: 'agent_work/build',
                role: 'implementer',
                agentId: 'agent-implementer',
                prompt: 'Build it',
                outputSchema: { type: 'object' }
              })

              const db = yield* Db

              yield* db.insert(stepAttemptCheckpoints).values({
                stepAttemptId,
                workspaceId: mine.runner.workspaceId,
                runId: mine.run.id,
                stepKey: 'build',
                attempt: 1,
                repoBindingId,
                ref: 'refs/kitman/checkpoints/run-1/attempt-1'
              })
              yield* db.update(stepAttempts).set({ status: 'completed' }).where(eq(stepAttempts.id, stepAttemptId))
              yield* db.update(runs).set({ status: 'completed' }).where(eq(runs.id, mine.run.id))
              yield* (yield* RepoBindingService).remove(mine.runner.workspaceId, repoBindingId)

              return stepAttemptId
            })
          )

          yield* forgetUnused
          expect(yield* kept).toEqual(['fetch'])

          expect((yield* fetch)?.password).toBe('entered-before-removal')
          expect((yield* refusalOf(cleanup)).message).toContain(enterCommand(mine, 'push'))

          yield* enter(mine, 'push', 'entered-after-removal', { scope: 'write_repository' })
          expect((yield* cleanup)?.password).toBe('entered-after-removal')

          yield* mine.as(mine.rpc.ForgetCheckpoints({ stepAttemptIds: [attemptId] }))
          yield* forgetUnused
          expect(yield* kept).toEqual([])
          expect(yield* Effect.exit(enter(mine, 'push', 'entered-too-late', { scope: 'write_repository' }))).toEqual(
            Exit.die(expect.objectContaining({ message: 'Repository not found' }))
          )
        }).pipe(Effect.scoped),
      30_000
    )
  })

  describe('further repositories of a command', () => {
    type Entry = { readonly repository: string; readonly access: 'read' | 'push'; readonly command: string }

    /**
     * A Run whose Workspace has `bound` repositories at `host` beside the Run's own, and the lease of its command
     * `export`.
     */
    const heldCommand = (
      name: string,
      {
        provider = 'github',
        host = 'github.com',
        authKind = 'github_app',
        bound = ['acme/site', 'acme/docs'],
        graceEndsAt
      }: {
        readonly provider?: 'github' | 'gitlab'
        readonly host?: string
        readonly authKind?: string
        readonly bound?: readonly string[]
        readonly graceEndsAt?: Date
      } = {}
    ) =>
      Effect.gen(function* () {
        const mine = yield* claimedRun(`${id}-${name}`, true)
        const { workspaceId, runnerId, replicaId } = mine.runner

        const change = <A, E>(effect: (db: Effect.Success<typeof Db>) => Effect.Effect<A, E>) =>
          inRuntime(Effect.flatMap(Db, effect))

        const bind = (repository: string, at = { provider, host }) =>
          change(db => {
            const now = toDate(wallClockMillis())
            const [owner = '', repositoryName = ''] = repository.split('/')

            return db.insert(repoBindings).values({
              id: `${workspaceId}-${at.host}-${repository}`,
              workspaceId,
              teamId: `${workspaceId}-team`,
              ...at,
              owner,
              name: repositoryName,
              defaultTargetBranch: 'main',
              createdAt: now,
              updatedAt: now
            })
          })

        yield* Effect.forEach(bound, repository => bind(repository))
        yield* change(db => {
          const now = toDate(wallClockMillis())

          return db.insert(integrations).values({
            id: `${workspaceId}-forge`,
            workspaceId,
            provider,
            status: 'connected',
            settingsJson: { host, authKind },
            ...(graceEndsAt === undefined ? undefined : { runnerTokenGraceEndsAt: graceEndsAt }),
            createdAt: now,
            updatedAt: now
          })
        })
        yield* change(db =>
          db
            .update(runners)
            .set({
              capabilitiesJson: { ...capabilities, harnesses: ['pi'], defaultHarness: 'pi', command: true }
            })
            .where(eq(runners.id, runnerId))
        )

        const claim = (pool: 'io' | 'compute') =>
          Effect.gen(function* () {
            const { workUnit } = yield* mine.as(
              mine.rpc.Claim({
                runnerReplicaId: replicaId,
                capacitySlot: `slot-${pool}`,
                pool,
                idempotencyKey: `${runnerId}-${pool}`,
                leaseDurationSeconds: 600
              })
            )

            if (workUnit === undefined) return yield* new TestFailure({ message: `expected ${pool} work` })
            const { leaseExpiresAt: _expires, lastHeartbeatAt: _heartbeat, ...lease } = workUnit.lease

            return { ...lease, workUnitId: workUnit.id }
          })

        yield* inRuntime(
          Effect.flatMap(ProgramRunStore, store =>
            store.startVerification(mine.lease, {
              step: 'export',
              deferredName: 'command/export',
              revision: 'head-1',
              checks: ['e2e']
            })
          )
        )
        const lease = yield* claim('compute')

        yield* change(db =>
          db
            .update(runVerifications)
            .set({ commandJson: { run: 'export' } })
            .where(eq(runVerifications.id, lease.workUnitId))
        )

        type Lease = typeof lease

        const agentStep = Effect.gen(function* () {
          yield* inRuntime(
            Effect.flatMap(ProgramRunStore, store =>
              store.startAgentStep(mine.lease, {
                step: 'build',
                deferredName: 'agent_work/build',
                role: 'implementer',
                agentId: 'agent-implementer',
                prompt: 'Build it',
                outputSchema: { type: 'object' }
              })
            )
          )
          const step = yield* claim('io')

          yield* change(db =>
            db.update(stepAttempts).set({ checkout: 'write' }).where(eq(stepAttempts.id, step.workUnitId))
          )

          return step
        })

        return {
          ...mine,
          programLease: mine.lease,
          lease,
          change,
          bind,
          agentStep,
          list: (repositories: readonly Entry[], held: Lease = lease) =>
            mine.as(mine.rpc.CommandRepositories({ lease: held, repositories })),
          ask: (repository: string, purpose: 'fetch' | 'push', held: Lease = lease) =>
            mine.as(mine.rpc.ForgeAccess({ lease: held, purpose, repository }))
        }
      })

    const pushTo = (repository: string): Entry => ({ repository, access: 'push', command: 'export' })

    it.live(
      'gives a command push access to its named repository and refuses any other',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldCommand('further-push')

          expect(yield* refusalOf(mine.ask('acme/site', 'push'))).toMatchObject({ code: 'capability_denied' })

          expect(
            yield* mine.list([pushTo('acme/site'), { repository: 'acme/docs', access: 'push', command: 'publish' }])
          ).toEqual([
            {
              repository: 'acme/site',
              access: 'push',
              provider: 'github',
              host: 'github.com',
              owner: 'acme',
              name: 'site'
            }
          ])

          const before = tokensAsked.length

          for (const purpose of ['push', 'fetch'] as const)
            expect(yield* mine.ask('acme/site', purpose)).toEqual({
              username: 'x-access-token',
              password: 'issued-token'
            })
          expect(tokensAsked.slice(before)).toEqual([
            { owner: 'acme', name: 'site', contents: 'write' },
            { owner: 'acme', name: 'site', contents: 'read' }
          ])

          for (const other of ['acme/docs', 'acme/unknown', `${mine.runner.workspaceId}-team/platform`])
            for (const purpose of ['push', 'fetch'] as const)
              expect(yield* refusalOf(mine.ask(other, purpose))).toMatchObject({
                code: 'capability_denied',
                status: 403,
                message: expect.stringContaining(other)
              })
          expect(tokensAsked).toHaveLength(before + 2)

          const audited = yield* mine.change(db =>
            db
              .select({ metadata: auditEvents.metadataJson })
              .from(auditEvents)
              .where(
                and(eq(auditEvents.entityId, mine.runner.runnerId), eq(auditEvents.action, 'forge_access_refused'))
              )
          )

          expect(audited.map(event => event.metadata)).toContainEqual({
            runnerId: mine.runner.runnerId,
            workUnitId: mine.lease.workUnitId,
            purpose: 'push',
            repository: 'acme/docs',
            reason: 'capability_denied'
          })
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'lets a command only fetch what it may read',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldCommand('further-read')
          yield* mine.list([{ repository: 'github.com/Acme/Site', access: 'read', command: 'export' }])

          expect(yield* mine.ask('github.com/Acme/Site', 'fetch')).toBeDefined()
          expect(yield* refusalOf(mine.ask('github.com/Acme/Site', 'push'))).toMatchObject({
            code: 'capability_denied'
          })
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'refuses the same repository for an agent Step of the same Run, and for its Loop program',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldCommand('further-agent')
          yield* mine.list([pushTo('acme/site')])
          expect(yield* mine.ask('acme/site', 'push')).toBeDefined()

          const step = yield* mine.agentStep
          const before = tokensAsked.length

          for (const held of [step, mine.programLease]) {
            expect(yield* refusalOf(mine.list([pushTo('acme/site')], held))).toMatchObject({ code: 'not_found' })

            for (const purpose of ['fetch', 'push'] as const)
              expect(yield* refusalOf(mine.ask('acme/site', purpose, held))).toMatchObject({
                code: 'capability_denied',
                status: 403
              })
          }

          expect(tokensAsked).toHaveLength(before)
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'refuses them to a verification that runs checks',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldCommand('further-checks')

          yield* mine.change(db =>
            db.update(runVerifications).set({ commandJson: null }).where(eq(runVerifications.id, mine.lease.workUnitId))
          )
          expect(yield* refusalOf(mine.list([pushTo('acme/site')]))).toMatchObject({ code: 'capability_denied' })
          expect(yield* refusalOf(mine.ask('acme/site', 'fetch'))).toMatchObject({ code: 'capability_denied' })
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'gives a `deploy` Step those of the `deploy` command',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldCommand('further-deploy')

          yield* mine.change(db =>
            db
              .update(runVerifications)
              .set({ commandJson: null, deployJson: { tag: 'v1.0.0' } })
              .where(eq(runVerifications.id, mine.lease.workUnitId))
          )
          yield* mine.list([pushTo('acme/site'), { repository: 'acme/docs', access: 'read', command: 'deploy' }])

          expect(yield* mine.ask('acme/docs', 'fetch')).toBeDefined()
          expect(yield* refusalOf(mine.ask('acme/site', 'fetch'))).toMatchObject({ code: 'capability_denied' })
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'ends the access when the command ends',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldCommand('further-ended')
          yield* mine.list([pushTo('acme/site')])
          expect(yield* mine.ask('acme/site', 'push')).toBeDefined()

          const { workUnitId, ...lease } = mine.lease

          yield* mine.as(
            mine.rpc.Complete({
              workUnitId,
              lease,
              idempotencyKey: `${workUnitId}-complete`,
              outcome: { status: 'failed', failureSummary: 'It broke' }
            })
          )

          const before = tokensAsked.length

          for (const purpose of ['fetch', 'push'] as const)
            expect(yield* refusalOf(mine.ask('acme/site', purpose))).toMatchObject({ code: 'stale_lease', status: 409 })
          expect(yield* refusalOf(mine.list([pushTo('acme/site')]))).toMatchObject({ code: 'stale_lease' })
          expect(tokensAsked).toHaveLength(before)
        }).pipe(Effect.scoped),
      30_000
    )

    const asBuild = (mine: Effect.Success<ReturnType<typeof heldCommand>>, run = 'build') =>
      mine.change(db =>
        db.update(runVerifications).set({ commandJson: { run } }).where(eq(runVerifications.id, mine.lease.workUnitId))
      )

    it.live(
      "gives a `build` a token for its Registry Connection's repository, by the Run's own Workspace and Team",
      () =>
        Effect.gen(function* () {
          const mine = yield* heldCommand('images-build')
          yield* asBuild(mine)
          const before = pushTokensAsked.length

          expect(yield* mine.as(mine.rpc.RegistryPushAccess({ lease: mine.lease, connection: 'images' }))).toEqual({
            host: 'registry.example.com',
            repository: 'acme/app',
            token: 'short-lived-token',
            expiresAt: '2999-01-01T00:00:00.000Z'
          })
          expect(pushTokensAsked.slice(before)).toEqual([
            {
              workspaceId: mine.runner.workspaceId,
              teamId: `${mine.runner.workspaceId}-team`,
              name: 'images'
            }
          ])

          const audited = yield* mine.change(db =>
            db
              .select({ workspaceId: auditEvents.workspaceId, metadata: auditEvents.metadataJson })
              .from(auditEvents)
              .where(and(eq(auditEvents.entityType, 'run'), eq(auditEvents.action, 'registry_push_issued')))
          )

          expect(audited.filter(event => event.workspaceId === mine.runner.workspaceId)).toEqual([
            {
              workspaceId: mine.runner.workspaceId,
              metadata: {
                runnerId: mine.runner.runnerId,
                workUnitId: mine.lease.workUnitId,
                connection: 'images',
                host: 'registry.example.com',
                repository: 'acme/app'
              }
            }
          ])
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'gives no push token to an agent Step of the same Run, its Loop program, another command or checks',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldCommand('images-others')
          yield* asBuild(mine)
          const step = yield* mine.agentStep
          const before = pushTokensAsked.length

          const refusedFor = (lease: typeof mine.lease) =>
            refusalOf(mine.as(mine.rpc.RegistryPushAccess({ lease, connection: 'images' })))

          for (const held of [step, mine.programLease])
            expect(yield* refusedFor(held)).toMatchObject({ code: 'not_found' })

          yield* asBuild(mine, 'export')
          expect(yield* refusedFor(mine.lease)).toMatchObject({ code: 'capability_denied', status: 403 })

          yield* mine.change(db =>
            db.update(runVerifications).set({ commandJson: null }).where(eq(runVerifications.id, mine.lease.workUnitId))
          )
          expect(yield* refusedFor(mine.lease)).toMatchObject({ code: 'capability_denied', status: 403 })
          expect(pushTokensAsked).toHaveLength(before)

          const audited = yield* mine.change(db =>
            db
              .select({ metadata: auditEvents.metadataJson })
              .from(auditEvents)
              .where(
                and(eq(auditEvents.entityId, mine.runner.runnerId), eq(auditEvents.action, 'registry_push_refused'))
              )
          )

          expect(audited).toHaveLength(4)
          expect(audited.map(event => event.metadata)).toContainEqual({
            runnerId: mine.runner.runnerId,
            workUnitId: mine.lease.workUnitId,
            connection: 'images',
            reason: 'capability_denied'
          })
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'fails, naming the repository, when it is not bound here, is ambiguous or no connection reaches it',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldCommand('further-unbound')
          const elsewhere = yield* heldCommand('further-elsewhere', { bound: ['acme/theirs'] })
          yield* elsewhere.list([pushTo('acme/theirs')])

          const refusedFor = (repository: string) =>
            Effect.map(refusalOf(mine.list([pushTo(repository)])), refusal => {
              expect(refusal).toMatchObject({ code: 'capability_denied' })

              return refusal.message
            })

          expect(yield* refusedFor('acme/theirs')).toContain('acme/theirs')

          yield* mine.bind('acme/tools', { provider: 'gitlab', host: 'gitlab.com' })
          expect(yield* refusedFor('acme/tools')).toBe(
            'No connection of this Workspace reaches acme/tools at gitlab.com, which the command export uses'
          )

          yield* mine.bind('acme/site', { provider: 'gitlab', host: 'gitlab.com' })

          const ambiguous = yield* refusedFor('acme/site')

          expect(ambiguous).toContain('github.com/acme/site')
          expect(ambiguous).toContain('gitlab.com/acme/site')
          expect(yield* mine.list([pushTo('github.com/acme/site')])).toHaveLength(1)

          expect(
            (yield* refusalOf(mine.list([pushTo('acme/docs'), pushTo('github.com/acme/docs')]))).message
          ).toContain('acme/docs twice')
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'refuses one the Runner may not serve, and one unbound while the command runs',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldCommand('further-unserved')
          const { workspaceId } = mine.runner
          yield* mine.list([pushTo('acme/site'), pushTo('acme/docs')])

          yield* mine.change(db =>
            db
              .update(repoBindings)
              .set({ status: 'disabled' })
              .where(eq(repoBindings.id, `${workspaceId}-github.com-acme/site`))
          )
          expect(yield* refusalOf(mine.ask('acme/site', 'push'))).toMatchObject({ code: 'capability_denied' })
          expect(yield* mine.ask('acme/docs', 'push')).toBeDefined()

          yield* mine.change(db =>
            Effect.gen(function* () {
              const now = toDate(wallClockMillis())

              yield* db.insert(teams).values({
                id: `${workspaceId}-other`,
                organizationId: workspaceId,
                name: `${workspaceId}-other`,
                createdAt: now,
                updatedAt: now
              })
              yield* db
                .update(repoBindings)
                .set({ teamId: `${workspaceId}-other` })
                .where(eq(repoBindings.id, `${workspaceId}-github.com-acme/docs`))
              yield* db.update(runners).set({ teamAccessMode: 'selected' }).where(eq(runners.id, mine.runner.runnerId))
              yield* db.insert(runnerTeamGrants).values({
                id: createId(),
                runnerId: mine.runner.runnerId,
                teamId: `${workspaceId}-team`,
                workspaceId
              })
            })
          )
          expect(yield* refusalOf(mine.ask('acme/docs', 'push'))).toMatchObject({ code: 'capability_denied' })
          expect((yield* refusalOf(mine.list([pushTo('acme/docs')]))).message).toContain('acme/docs')
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      "refuses a private Team's repository to another Team's command, though its Runner serves both",
      () =>
        Effect.gen(function* () {
          const mine = yield* heldCommand('further-private')
          const { workspaceId } = mine.runner
          const now = toDate(wallClockMillis())

          const ofTeam = (id: string, visibility: 'private' | 'workspace', repository: string) =>
            mine.change(db =>
              Effect.gen(function* () {
                yield* db
                  .insert(teams)
                  .values({ id, organizationId: workspaceId, name: id, visibility, createdAt: now, updatedAt: now })
                yield* db
                  .update(repoBindings)
                  .set({ teamId: id })
                  .where(eq(repoBindings.id, `${workspaceId}-github.com-${repository}`))
              })
            )

          const show = (id: string, visibility: 'private' | 'workspace') =>
            mine.change(db => db.update(teams).set({ visibility }).where(eq(teams.id, id)))

          yield* ofTeam(`${workspaceId}-hidden`, 'private', 'acme/site')
          yield* ofTeam(`${workspaceId}-open`, 'workspace', 'acme/docs')

          expect(yield* refusalOf(mine.list([pushTo('acme/site')]))).toMatchObject({
            code: 'capability_denied',
            message: expect.stringContaining('acme/site')
          })
          yield* mine.list([pushTo('acme/docs')])
          expect(yield* mine.ask('acme/docs', 'push')).toBeDefined()

          // The Team can turn private while the command runs.
          yield* show(`${workspaceId}-open`, 'private')
          expect(yield* refusalOf(mine.ask('acme/docs', 'push'))).toMatchObject({ code: 'capability_denied' })

          // A private Team's own work still reaches its own repository.
          yield* show(`${workspaceId}-team`, 'private')
          yield* mine.bind('acme/own')
          yield* mine.list([pushTo('acme/own')])
          expect(yield* mine.ask('acme/own', 'push')).toBeDefined()
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      "fails a command before it starts for a GitLab repository without a token of its own, never giving it the connection's, not in the 30 days either",
      () =>
        Effect.gen(function* () {
          const mine = yield* heldCommand('further-gitlab-older', {
            provider: 'gitlab',
            host: olderGitlab,
            authKind: 'gitlab_oauth',
            graceEndsAt: inThirtyDays()
          })

          yield* mine.change(db =>
            db
              .update(repoBindings)
              .set({ host: olderGitlab })
              .where(eq(repoBindings.id, `${mine.runner.workspaceId}-team-repo`))
          )
          yield* mine.list([pushTo('acme/site')])

          // The Run's own repository still gets the connection's token in those days.
          expect(yield* mine.as(mine.rpc.ForgeAccess({ lease: mine.lease, purpose: 'fetch' }))).toEqual({
            username: 'oauth2',
            password: 'issued-token'
          })

          const fs = yield* FileSystem.FileSystem
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-further-gitlab-' })
          const git = (...args: string[]) => runCommand('git', ['-C', `${dir}/origin`, ...args])

          yield* fs.makeDirectory(`${dir}/origin`)
          yield* fs.writeFileString(
            `${dir}/origin/kitman.config.ts`,
            `import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository(${encodeUnknownJsonStringSync({ commands: { export: `touch ${dir}/ran` }, repositories: [pushTo('acme/site')] })})\n`
          )
          yield* git('init', '--quiet', '--initial-branch', 'main')
          yield* git('add', '--all')
          yield* git(
            '-c',
            'user.name=Kitman',
            '-c',
            'user.email=kitman@example.test',
            'commit',
            '--quiet',
            '-m',
            'main'
          )

          const given: (string | undefined)[] = []
          const { workUnitId, ...lease } = mine.lease

          const outcome = yield* verificationExecutor({
            rootDir: `${dir}/runner`,
            known: () => Effect.succeed([]),
            commandRepositories: rpcCommandRepositories({
              commandRepositories: input => mine.as(mine.rpc.CommandRepositories(input)),
              forgeAccess: input =>
                Effect.tap(mine.as(mine.rpc.ForgeAccess(input)), credential =>
                  Effect.sync(() => void given.push(credential?.password))
                )
            })
          })({
            kind: 'verification',
            resourceClass: 'compute',
            workspaceId: mine.runner.workspaceId,
            id: workUnitId,
            teamId: `${mine.runner.workspaceId}-team`,
            runId: mine.run.id,
            stepKey: 'export',
            lease: {
              ...lease,
              leaseExpiresAt: '2999-01-01T00:00:00.000Z',
              lastHeartbeatAt: '2999-01-01T00:00:00.000Z'
            },
            repoBinding: {
              id: `${mine.runner.workspaceId}-team-repo`,
              provider: 'gitlab',
              host: olderGitlab,
              owner: 'acme',
              name: 'platform',
              repositoryUrl: `${dir}/origin`,
              defaultTargetBranch: 'main'
            },
            revision: 'origin/main',
            checks: [],
            command: { run: 'export' }
          })

          expect(outcome.status).toBe('failed')
          expect(outcome.failureSummary).toContain('export could not be set up to run: acme/site has no token')
          expect(yield* fs.exists(`${dir}/ran`)).toBe(false)
          expect(given).toEqual([])

          for (const purpose of ['fetch', 'push'] as const) {
            const refusal = yield* refusalOf(mine.ask('acme/site', purpose))

            expect(refusal).toMatchObject({ code: 'forge_token_missing' })
            expect(refusal.message).toContain(`kitman repo token set acme/site --purpose ${purpose}`)
          }
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
      30_000
    )

    it.live(
      'gives a token made for the one GitLab project',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldCommand('further-gitlab', {
            provider: 'gitlab',
            host: 'gitlab.com',
            authKind: 'gitlab_oauth'
          })

          yield* mine.list([pushTo('acme/site')])

          expect(yield* mine.ask('acme/site', 'push')).toEqual({
            username: 'oauth2',
            password: expect.stringMatching(/^made-/)
          })
        }).pipe(Effect.scoped),
      30_000
    )

    it.live(
      'refuses a connection whose forge gives no token for one repository',
      () =>
        Effect.gen(function* () {
          const mine = yield* heldCommand('further-wide', { authKind: 'access_token' })
          yield* mine.list([pushTo('acme/site')])
          const before = tokensAsked.length
          const refusal = yield* refusalOf(mine.ask('acme/site', 'push'))

          expect(refusal).toMatchObject({ code: 'forge_token_missing' })
          expect(refusal.message).toContain('acme/site')
          expect(tokensAsked).toHaveLength(before)
        }).pipe(Effect.scoped),
      30_000
    )
  })

  it.live(
    "refuses a Run File call on another Run's lease or file, and the refusal names nothing of the other Workspace",
    () =>
      Effect.gen(function* () {
        const mine = yield* claimedRun(`${id}-files-mine`)
        const theirs = yield* claimedRun(`${id}-files-theirs`)

        expect(theirs.work.storageOrigin).toBe(storageOrigin)

        const bytes = new TextEncoder().encode('their build log')

        const { file } = yield* theirs.as(
          theirs.rpc.CreateRunFile({
            lease: theirs.lease,
            step: 'build',
            name: 'build.log',
            contentType: 'text/plain',
            byteSize: bytes.byteLength,
            sha256: digestSha256(bytes, 'hex')
          })
        )

        const refusals = [
          yield* Effect.flip(
            mine.as(
              mine.rpc.CreateRunFile({
                lease: theirs.lease,
                step: 'build',
                name: 'stolen.log',
                contentType: 'text/plain',
                byteSize: 1,
                sha256: digestSha256('x', 'hex')
              })
            )
          ),
          yield* Effect.flip(mine.as(mine.rpc.CompleteRunFile({ lease: theirs.lease, fileId: file.id }))),
          yield* Effect.flip(mine.as(mine.rpc.CompleteRunFile({ lease: mine.lease, fileId: file.id })))
        ]

        for (const refusal of refusals) {
          if (!isRunnerRpcError(refusal))
            return yield* new TestFailure({ message: `expected a RunnerRpcError, got ${refusal._tag}` })

          const said = `${refusal.code} ${refusal.message}`

          for (const theirId of [theirs.runner.workspaceId, theirs.runner.runnerId, theirs.run.id, 'workspaces/'])
            expect(said).not.toContain(theirId)
        }
      }).pipe(Effect.scoped),
    30_000
  )

  it.live(
    "selects a verification's checks from the Profile its Runner read, with the values of the Secrets they name and room for their logs",
    () =>
      Effect.gen(function* () {
        const mine = yield* claimedRun(`${id}-profile-checks`, true)

        yield* inRuntime(
          Effect.gen(function* () {
            const store = yield* ProgramRunStore

            yield* store.startVerification(mine.lease, {
              step: 'verify',
              deferredName: 'verify/verify',
              revision: 'head-1'
            })
            yield* store.suspend(mine.lease)
          })
        )

        const { workUnit } = yield* mine.as(
          mine.rpc.Claim({
            runnerReplicaId: mine.runner.replicaId,
            capacitySlot: 'slot-2',
            pool: 'compute',
            idempotencyKey: `${id}-profile-checks-verify`
          })
        )

        if (workUnit?.kind !== 'verification') return yield* Effect.die('the verification was not claimed')

        const lease = {
          workUnitId: workUnit.id,
          leaseOwnerId: workUnit.lease.leaseOwnerId,
          runnerReplicaId: workUnit.lease.runnerReplicaId,
          leaseId: workUnit.lease.leaseId,
          attempt: workUnit.lease.attempt,
          fencingToken: workUnit.lease.fencingToken,
          capacitySlot: workUnit.lease.capacitySlot
        }

        const checks = [
          { name: 'test', command: 'go test ./...', secrets: ['CHECK_TOKEN'] },
          { name: 'lint', command: 'golangci-lint run' }
        ]

        expect(
          yield* mine.as(mine.rpc.ResolveChecks({ lease, profile: { file: 'kitman.config.ts', checks } }))
        ).toEqual({
          checks,
          checkFiles: 200 - 3 * checks.length,
          secretValues: { CHECK_TOKEN: 'check-token-value' },
          secretDestinations: { CHECK_TOKEN: { scope: 'team', hosts: ['proxy.example.test'], version: 'v1' } }
        })
      })
  )

  const reviewBase = 'a'.repeat(40)

  /** A change-scoped verify of `mine`'s Run claimed by its Runner, and the lease it holds. */
  const claimedChangeVerification = (name: string) =>
    Effect.gen(function* () {
      const mine = yield* claimedRun(name, true)

      yield* inRuntime(
        Effect.gen(function* () {
          const store = yield* ProgramRunStore

          yield* store.startVerification(mine.lease, {
            step: 'verify',
            deferredName: 'verify/verify',
            revision: 'head-1',
            changedSince: reviewBase
          })
          yield* store.suspend(mine.lease)
        })
      )

      const { workUnit } = yield* mine.as(
        mine.rpc.Claim({
          runnerReplicaId: mine.runner.replicaId,
          pool: 'compute',
          capacitySlot: 'slot-2',
          idempotencyKey: `${name}-verify`
        })
      )

      if (workUnit?.kind !== 'verification') return yield* Effect.die('the verification was not claimed')

      const { leaseExpiresAt: _expires, lastHeartbeatAt: _heartbeat, ...held } = workUnit.lease

      return { mine, workUnit, lease: { ...held, workUnitId: workUnit.id } }
    })

  /** The web check names a Secret only it needs; the others run on every change. */
  const webProfile = (webSecret: string) => ({
    file: 'kitman.config.ts',
    checks: [
      { name: 'test', command: 'go test ./...', secrets: ['CHECK_TOKEN'] },
      { name: 'lint', command: 'golangci-lint run' },
      { name: 'web', command: 'bun run web:test', paths: ['apps/web/**'], secrets: [webSecret] }
    ]
  })

  it.live(
    "skips a backend-only change's web check and never reads its Secret, which the Workspace lacks, and the verify passes",
    () =>
      Effect.gen(function* () {
        const { mine, workUnit, lease } = yield* claimedChangeVerification(`${id}-backend-change`)
        const profile = webProfile('QA_PASSWORD')

        expect(workUnit.changedSince).toBe(reviewBase)

        deliveryAsked.length = 0

        const resolved = yield* mine.as(
          mine.rpc.ResolveChecks({ lease, profile, changedFiles: ['packages/db/src/schema.ts'] })
        )

        expect(resolved).toEqual({
          checks: profile.checks.slice(0, 2),
          checkFiles: 200 - 3 * 2,
          skipped: [{ name: 'web', reason: 'paths' }],
          secretValues: { CHECK_TOKEN: 'check-token-value' },
          secretDestinations: { CHECK_TOKEN: { scope: 'team', hosts: ['proxy.example.test'], version: 'v1' } }
        })
        expect(deliveryAsked).toEqual([['CHECK_TOKEN']])

        const ran = (check: { readonly name: string; readonly command: string }) => ({
          name: check.name,
          command: check.command,
          status: 'passed' as const,
          exitCode: 0,
          durationMs: 10,
          outputTail: 'ok'
        })

        const { leaseExpiresAt: _expires, lastHeartbeatAt: _heartbeat, ...held } = workUnit.lease

        yield* mine.as(
          mine.rpc.Complete({
            workUnitId: workUnit.id,
            lease: held,
            idempotencyKey: `${workUnit.id}:${held.fencingToken}`,
            outcome: {
              status: 'completed',
              evidence: {
                head: { revision: 'b'.repeat(40), tree: 'tree-head', checks: profile.checks.slice(0, 2).map(ran) },
                skipped: [{ name: 'other', reason: 'paths' }]
              }
            }
          })
        )

        const [verified] = yield* inRuntime(
          Effect.flatMap(Db, db =>
            db
              .select({ status: runVerifications.status, resultJson: runVerifications.resultJson })
              .from(runVerifications)
              .where(eq(runVerifications.id, workUnit.id))
          )
        )

        // The skipped checks are those Kitman selected, whatever the Runner reports.
        expect(verified).toMatchObject({
          status: 'completed',
          resultJson: {
            passed: true,
            checks: [
              { name: 'test', status: 'passed' },
              { name: 'lint', status: 'passed' }
            ],
            skipped: [{ name: 'web', reason: 'paths' }]
          }
        })
      })
  )

  it.live('selects the web check of a change that touches apps/web, with its Secret', () =>
    Effect.gen(function* () {
      const { mine, lease } = yield* claimedChangeVerification(`${id}-web-change`)
      const profile = webProfile('WEB_TOKEN')
      const destination = { scope: 'team', hosts: ['proxy.example.test'], version: 'v1' }

      expect(
        yield* mine.as(mine.rpc.ResolveChecks({ lease, profile, changedFiles: ['apps/web/app/pages/runners.vue'] }))
      ).toEqual({
        checks: profile.checks,
        checkFiles: 200 - 3 * 3,
        secretValues: { CHECK_TOKEN: 'check-token-value', WEB_TOKEN: 'web-token-value' },
        secretDestinations: { CHECK_TOKEN: destination, WEB_TOKEN: destination }
      })
    })
  )

  it.live(
    'runs the checks that finished once when the last of three stalls and its verification is tried again (KIT-1244)',
    () =>
      Effect.gen(function* () {
        const mine = yield* claimedRun(`${id}-stalled-check`, true)

        yield* inRuntime(
          Effect.gen(function* () {
            const store = yield* ProgramRunStore

            yield* store.startVerification(mine.lease, {
              step: 'verify',
              deferredName: 'verify/verify',
              revision: 'origin/main'
            })
            yield* store.suspend(mine.lease)
          })
        )

        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-stalled-check-' })
        const origin = `${dir}/origin`
        const git = (...args: string[]) => runCommand('git', ['-C', origin, ...args])
        const ran = (name: string) => `echo ${name} >> ${dir}/ran`

        const checks = {
          lint: ran('lint'),
          typecheck: ran('typecheck'),
          test: `${ran('test')}; [ -e ${dir}/stalled ] || { touch ${dir}/stalled; sleep 60; }`
        }

        yield* fs.makeDirectory(origin)
        yield* fs.writeFileString(
          `${origin}/kitman.config.ts`,
          `import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository(${encodeUnknownJsonStringSync({ checks })})\n`
        )
        yield* git('init', '--quiet', '--initial-branch', 'main')
        yield* git('add', '--all')
        yield* git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', 'commit', '--quiet', '-m', 'main')

        const verify = verificationExecutor({
          rootDir: `${dir}/runner`,
          known: ({ id: workUnitId, lease }, trees, at) =>
            mine.as(mine.rpc.KnownEvidence({ lease: { ...lease, workUnitId }, trees: [...trees], ...at })),
          resolveChecks: ({ id: workUnitId, lease }, profile) =>
            mine.as(
              mine.rpc.ResolveChecks({
                lease: { ...lease, workUnitId },
                ...(profile === undefined ? undefined : { profile })
              })
            ),
          checkHistory: makeCheckHistory({ floor: '5 seconds' })
        })

        // The path stays opaque: this package's typecheck cannot compile the CLI's JSX.
        const cliCommands = `${import.meta.dirname}/../../../cli/src/commands.ts`

        const {
          deferredStalledVerification
        }: {
          deferredStalledVerification: (stalled: CheckStalled) => { status: 'deferred'; crashed: ProgramCrash }
        } = yield* Effect.promise(() => import(cliCommands))

        /** Claims the verification and runs it as `kitman runner start` does, giving it back when a check stalls. */
        const attempt = Effect.gen(function* () {
          const { workUnit } = yield* mine.as(
            mine.rpc.Claim({
              runnerReplicaId: mine.runner.replicaId,
              capacitySlot: 'slot-2',
              pool: 'compute',
              idempotencyKey: createId()
            })
          )

          if (workUnit?.kind !== 'verification') return yield* Effect.die('the verification was not claimed')
          const { id: workUnitId, lease } = workUnit

          const outcome = yield* verify({
            ...workUnit,
            repoBinding: { ...workUnit.repoBinding, repositoryUrl: origin }
          }).pipe(Effect.catchTag('CheckStalled', stalled => Effect.succeed(deferredStalledVerification(stalled))))

          if (outcome.status === 'deferred') {
            const { status: _status, ...given } = outcome
            yield* mine.as(mine.rpc.Release({ workUnitId, lease, ...given }))
          } else
            yield* mine.as(
              mine.rpc.Complete({ workUnitId, lease, idempotencyKey: `${workUnitId}:${lease.fencingToken}`, outcome })
            )

          return outcome.status
        })

        expect(yield* attempt).toBe('deferred')
        expect(yield* attempt).toBe('completed')

        const runs = (yield* fs.readFileString(`${dir}/ran`)).trim().split('\n')

        expect(runs.toSorted()).toEqual(['lint', 'test', 'test', 'typecheck'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    180_000
  )

  it.live(
    "holds a verification's Run to the constraints of the Profile its Runner read, once, among its standing ones",
    () =>
      Effect.gen(function* () {
        const mine = yield* claimedRun(`${id}-profile-constraints`, true)

        yield* inRuntime(
          Effect.gen(function* () {
            const store = yield* ProgramRunStore

            yield* store.startVerification(mine.lease, {
              step: 'verify',
              deferredName: 'verify/verify',
              revision: 'head-1'
            })
            yield* store.suspend(mine.lease)
          })
        )

        const { workUnit } = yield* mine.as(
          mine.rpc.Claim({
            runnerReplicaId: mine.runner.replicaId,
            capacitySlot: 'slot-2',
            pool: 'compute',
            idempotencyKey: `${id}-profile-constraints-verify`
          })
        )

        if (workUnit?.kind !== 'verification') return yield* Effect.die('the verification was not claimed')

        const lease = {
          workUnitId: workUnit.id,
          leaseOwnerId: workUnit.lease.leaseOwnerId,
          runnerReplicaId: workUnit.lease.runnerReplicaId,
          leaseId: workUnit.lease.leaseId,
          attempt: workUnit.lease.attempt,
          fencingToken: workUnit.lease.fencingToken,
          capacitySlot: workUnit.lease.capacitySlot
        }

        const profile = { file: 'kitman.config.ts', constraints: ['No new dependencies'] }

        expect(yield* mine.as(mine.rpc.HoldConstraints({ lease, profile }))).toEqual({
          added: ['No new dependencies']
        })
        expect(yield* mine.as(mine.rpc.HoldConstraints({ lease, profile }))).toEqual({ added: [] })

        const [latest] = yield* inRuntime(
          Effect.flatMap(Db, db =>
            db
              .select()
              .from(runIntents)
              .where(eq(runIntents.runId, mine.run.id))
              .orderBy(sql`${runIntents.version} desc`)
              .limit(1)
          )
        )

        expect(latest).toMatchObject({
          change: 'Held to the standing constraints of kitman.config.ts',
          authorActorType: 'runner',
          intentJson: {
            constraints: expect.arrayContaining([
              expect.objectContaining({ text: 'No new dependencies', source: 'repository' })
            ])
          }
        })
        expect(
          yield* mine.as(mine.rpc.HoldConstraints({ lease: { ...lease, leaseId: 'another-lease' }, profile })).pipe(
            Effect.flip,
            Effect.map(error => error.code)
          )
        ).toBe('forbidden')
      })
  )

  for (const { branch, stored } of [
    { branch: 'release/next', stored: null },
    { branch: 'main', stored: 'macos' }
  ] as const)
    it.live(
      `holds a Run to nothing of the Profile of ${branch} that it only has read, and keeps ${stored ?? 'no platform'} for the repository`,
      () =>
        Effect.gen(function* () {
          const mine = yield* claimedRun(`${id}-profile-only-${stored ?? 'none'}`, true)

          yield* inRuntime(
            Effect.gen(function* () {
              const store = yield* ProgramRunStore

              yield* store.startVerification(mine.lease, {
                step: 'pipeline:profile',
                deferredName: 'profile/pipeline:profile',
                profile: { branch }
              })
              yield* store.suspend(mine.lease)
            })
          )

          const { workUnit } = yield* mine.as(
            mine.rpc.Claim({
              runnerReplicaId: mine.runner.replicaId,
              capacitySlot: 'slot-2',
              pool: 'io',
              idempotencyKey: `${id}-profile-only-${stored ?? 'none'}-read`
            })
          )

          if (workUnit?.kind !== 'verification') return yield* Effect.die('the profile read was not claimed')
          const { leaseExpiresAt: _expires, lastHeartbeatAt: _heartbeat, ...held } = workUnit.lease

          const profile = {
            file: 'kitman.config.ts',
            constraints: ['No new dependencies'],
            platform: 'macos' as const,
            branch
          }

          expect(workUnit.baseline).toBe(`origin/${branch}`)
          expect(
            yield* mine.as(mine.rpc.HoldConstraints({ lease: { ...held, workUnitId: workUnit.id }, profile }))
          ).toEqual({ added: [] })

          const [kept] = yield* inRuntime(
            Effect.flatMap(Db, db =>
              db
                .select({ run: runs.projectPlatform, repository: repoBindings.projectPlatform })
                .from(runs)
                .innerJoin(repoBindings, eq(repoBindings.id, runs.repoBindingId))
                .where(eq(runs.id, mine.run.id))
            )
          )

          expect(kept).toEqual({ run: null, repository: stored })
        })
    )

  it.live("names the Run's base branch as a verification's baseline, and none for the default branch", () =>
    Effect.gen(function* () {
      const claimVerificationOf = (name: string, baseBranch: string | null) =>
        Effect.gen(function* () {
          const mine = yield* claimedRun(name, true)

          yield* inRuntime(
            Effect.gen(function* () {
              const store = yield* ProgramRunStore

              yield* (yield* Db).update(runs).set({ baseBranch }).where(eq(runs.id, mine.run.id))
              yield* store.startVerification(mine.lease, {
                step: 'verify',
                deferredName: 'verify/verify',
                revision: 'head-1'
              })
              yield* store.suspend(mine.lease)
            })
          )

          const { workUnit } = yield* mine.as(
            mine.rpc.Claim({
              runnerReplicaId: mine.runner.replicaId,
              capacitySlot: 'slot-2',
              pool: 'compute',
              idempotencyKey: `${name}-verify`
            })
          )

          return workUnit
        })

      expect(yield* claimVerificationOf(`${id}-baseline-target`, 'release/1.x')).toMatchObject({
        kind: 'verification',
        baseline: 'origin/release/1.x'
      })
      expect(yield* claimVerificationOf(`${id}-baseline-default`, null)).not.toHaveProperty('baseline')
    })
  )

  it.live('hands a claim without checks no verify Step but one it carries on', () =>
    Effect.gen(function* () {
      const mine = yield* claimedRun(`${id}-without-checks`, true)

      yield* inRuntime(
        Effect.gen(function* () {
          const store = yield* ProgramRunStore
          yield* store.startVerification(mine.lease, {
            step: 'verify',
            deferredName: 'verify/verify',
            revision: 'head-1'
          })
          yield* store.suspend(mine.lease)
        })
      )

      const [verification] = yield* inRuntime(
        Effect.flatMap(Db, db =>
          db.select({ id: runVerifications.id }).from(runVerifications).where(eq(runVerifications.runId, mine.run.id))
        )
      )

      const claim = (options: { readonly withoutChecks?: true; readonly carriesOn?: readonly string[] }) =>
        Effect.map(
          mine.as(
            mine.rpc.Claim({
              runnerReplicaId: mine.runner.replicaId,
              capacitySlot: 'slot-2',
              pool: 'compute',
              idempotencyKey: createId(),
              ...options
            })
          ),
          ({ workUnit }) => workUnit?.kind
        )

      expect(yield* claim({ withoutChecks: true })).toBeUndefined()
      expect(yield* claim({ withoutChecks: true, carriesOn: [verification?.id ?? ''] })).toBe('verification')
    })
  )

  it.live('hands a claim without programs none, which the next claim takes', () =>
    Effect.gen(function* () {
      const mine = yield* claimedRun(`${id}-without-programs`)
      yield* mine.as(mine.rpc.Release({ workUnitId: mine.work.id, lease: mine.lease, unstarted: true }))

      const claim = (options: { readonly withoutPrograms?: true }) =>
        Effect.map(
          mine.as(
            mine.rpc.Claim({
              runnerReplicaId: mine.runner.replicaId,
              capacitySlot: 'slot-2',
              pool: 'io',
              idempotencyKey: createId(),
              ...options
            })
          ),
          ({ workUnit }) => workUnit?.kind
        )

      expect(yield* claim({ withoutPrograms: true })).toBeUndefined()
      expect(yield* claim({})).toBe('orchestration')
    })
  )

  it.live('hands a Runner the only Work Unit it could take soon after another transaction lets go of its row', () =>
    Effect.gen(function* () {
      const mine = yield* claimedRun(`${id}-row-held`)
      yield* mine.as(mine.rpc.Release({ workUnitId: mine.work.id, lease: mine.lease, unstarted: true }))
      // The release signals work too: that signal must not be what wakes the Runner below.
      yield* Effect.sleep('300 millis')

      const rowHeld = yield* Deferred.make<void>()
      const letGo = yield* Deferred.make<void>()
      const firstAnswer = yield* Deferred.make<void>()

      const otherTransaction = yield* inRuntime(
        Effect.flatMap(Db, db =>
          db.transaction(tx =>
            Effect.gen(function* () {
              yield* tx.select({ id: workUnits.id }).from(workUnits).where(eq(workUnits.id, mine.work.id)).for('update')
              yield* Deferred.succeed(rowHeld, undefined)
              yield* Deferred.await(letGo)
            })
          )
        )
      ).pipe(Effect.forkChild)

      yield* Deferred.await(rowHeld)

      const claim = Effect.suspend(() =>
        mine.as(
          mine.rpc.Claim({
            runnerReplicaId: mine.runner.replicaId,
            capacitySlot: 'slot-2',
            pool: 'io',
            idempotencyKey: createId()
          })
        )
      ).pipe(Effect.ensuring(Deferred.succeed(firstAnswer, undefined)))

      // As a Runner's idle slot does: it claims when it connects, and again only when it is told of work.
      const claimed = yield* mine
        .as(
          mine.rpc.Signals({ runnerReplicaId: mine.runner.replicaId }).pipe(
            Stream.filter(Predicate.isTagged('WorkAvailable')),
            Stream.mapEffect(() => claim),
            Stream.filter(({ workUnit }) => workUnit !== undefined),
            Stream.runHead
          )
        )
        .pipe(Effect.forkChild)

      // A claim that waits for the row answers only once it is let go.
      yield* Effect.timeoutOption(Deferred.await(firstAnswer), '500 millis')
      yield* Deferred.succeed(letGo, undefined)
      yield* Fiber.join(otherTransaction)

      const answer = yield* Effect.timeoutOption(Fiber.join(claimed), '5 seconds')

      expect(Option.getOrUndefined(Option.flatten(answer))?.workUnit?.id).toBe(mine.work.id)
    }).pipe(Effect.scoped)
  )

  it.live('does not wake a full or memory-held-back Runner again when a claim sees offered work', () =>
    Effect.gen(function* () {
      const full = yield* claimedRun(`${id}-full-no-rewake`)
      yield* inRuntime(
        Effect.gen(function* () {
          const db = yield* Db
          const store = yield* ProgramRunStore
          yield* db
            .update(runnerReplicas)
            .set({ capacityJson: { ioConcurrency: 1, computeConcurrency: 2 } })
            .where(eq(runnerReplicas.id, full.runner.replicaId))

          return yield* store.admit({
            workspaceId: full.runner.workspaceId,
            teamId: `${full.runner.workspaceId}-team`,
            loop: 'files',
            input: {},
            actor: { actorType: 'human', actorId: full.runner.ownerId },
            requestedByUserId: full.runner.ownerId
          })
        })
      )
      yield* Effect.sleep('300 millis')

      const expectNoExtraWake = <A, E>(
        runner: typeof full.runner,
        rpc: typeof full.rpc,
        as: typeof full.as,
        claim: Effect.Effect<A, E>
      ) =>
        Effect.scoped(
          Effect.gen(function* () {
            const extraWake = yield* Deferred.make<void>()
            const first = yield* Deferred.make<void>()
            let seen = 0

            yield* as(
              rpc.Signals({ runnerReplicaId: runner.replicaId }).pipe(
                Stream.filter(Predicate.isTagged('WorkAvailable')),
                Stream.runForEach(() =>
                  Effect.suspend(() => {
                    seen += 1

                    return seen === 1 ? Deferred.succeed(first, undefined) : Deferred.succeed(extraWake, undefined)
                  })
                )
              )
            ).pipe(Effect.forkScoped)

            yield* Deferred.await(first)
            const result = yield* claim
            const waited = yield* Effect.timeoutOption(Deferred.await(extraWake), '1500 millis')

            return { result, waited }
          })
        )

      const fullAttempt = yield* expectNoExtraWake(
        full.runner,
        full.rpc,
        full.as,
        full.as(
          full.rpc.Claim({
            runnerReplicaId: full.runner.replicaId,
            capacitySlot: 'slot-2',
            pool: 'io',
            idempotencyKey: createId()
          })
        )
      )

      expect(fullAttempt.result).toEqual({ replicaFull: true })
      expect(Option.isNone(fullAttempt.waited)).toBe(true)

      const held = yield* claimedRun(`${id}-held-back-no-rewake`)
      yield* held.as(held.rpc.Release({ workUnitId: held.work.id, lease: held.lease, unstarted: true }))
      yield* inRuntime(
        Effect.flatMap(Db, db =>
          db
            .update(runners)
            .set({
              appliedSettingsJson: {
                sandbox: 'docker',
                dockerImage: null,
                checkHosts: [],
                checkDockerImage: null,
                checkRegistryImage: null,
                fullAccessAllowed: false,
                programsInVm: true
              }
            })
            .where(eq(runners.id, held.runner.runnerId))
        )
      )
      yield* Effect.sleep('300 millis')

      const heldAttempt = yield* expectNoExtraWake(
        held.runner,
        held.rpc,
        held.as,
        held.as(
          held.rpc.Claim({
            runnerReplicaId: held.runner.replicaId,
            capacitySlot: 'slot-2',
            pool: 'io',
            idempotencyKey: createId(),
            freeMemoryMib: 1000
          })
        )
      )

      expect(heldAttempt.result).toEqual({
        heldBack: { workUnitId: held.work.id, runId: held.run.id, neededMemoryMib: 1024, freeMemoryMib: 1000 }
      })
      expect(Option.isNone(heldAttempt.waited)).toBe(true)
    }).pipe(Effect.scoped)
  )

  it.live('holds back a program for a Runner that says it runs them in VMs, and hands it out with its size', () =>
    Effect.gen(function* () {
      const mine = yield* claimedRun(`${id}-program-memory`)
      yield* mine.as(mine.rpc.Release({ workUnitId: mine.work.id, lease: mine.lease, unstarted: true }))
      yield* inRuntime(
        Effect.flatMap(Db, db =>
          db
            .update(runners)
            .set({
              appliedSettingsJson: {
                sandbox: 'docker',
                dockerImage: null,
                checkHosts: [],
                checkDockerImage: null,
                checkRegistryImage: null,
                fullAccessAllowed: false,
                programsInVm: true
              }
            })
            .where(eq(runners.id, mine.runner.runnerId))
        )
      )

      const claim = (freeMemoryMib: number) =>
        mine.as(
          mine.rpc.Claim({
            runnerReplicaId: mine.runner.replicaId,
            capacitySlot: 'slot-2',
            pool: 'io',
            idempotencyKey: createId(),
            freeMemoryMib
          })
        )

      expect(yield* claim(1000)).toEqual({
        heldBack: { workUnitId: mine.work.id, runId: mine.run.id, neededMemoryMib: 1024, freeMemoryMib: 1000 }
      })
      expect(yield* claim(1024)).toMatchObject({
        workUnit: { kind: 'orchestration', runId: mine.run.id },
        expected: { memoryMib: 1024 }
      })
    })
  )

  it.live(
    'holds back a check too large for the memory a claim gives, and hands it out with its size once it fits',
    () =>
      Effect.gen(function* () {
        const mine = yield* claimedRun(`${id}-memory`, true)
        const repoBindingId = `${mine.runner.workspaceId}-team-repo`

        yield* inRuntime(
          Effect.gen(function* () {
            const store = yield* ProgramRunStore
            yield* store.startVerification(mine.lease, {
              step: 'verify',
              deferredName: 'verify/verify',
              revision: 'head-1'
            })
            yield* store.suspend(mine.lease)
            yield* (yield* Db)
              .update(runners)
              .set({ settingsJson: { checkSandbox: 'vm' } })
              .where(eq(runners.id, mine.runner.runnerId))
          })
        )

        const claim = (freeMemoryMib: number) =>
          mine.as(
            mine.rpc.Claim({
              runnerReplicaId: mine.runner.replicaId,
              capacitySlot: 'slot-2',
              pool: 'compute',
              idempotencyKey: createId(),
              freeMemoryMib
            })
          )

        const expected = yield* mine.as(mine.rpc.ExpectedSize({ repoBindingId, work: { kind: 'verification' } }))
        expect(expected.memoryMib).toBe(6144)
        expect(yield* mine.as(mine.rpc.ExpectedSize({ work: { kind: 'agent' } }))).toMatchObject({ memoryMib: 8192 })

        expect(yield* claim(4096)).toEqual({
          heldBack: {
            workUnitId: expect.any(String),
            runId: mine.run.id,
            step: 'verify',
            neededMemoryMib: 6144,
            freeMemoryMib: 4096
          }
        })
        expect(yield* claim(6144)).toMatchObject({ workUnit: { kind: 'verification' }, expected })
      })
  )

  it.live('hands a check that a Runner says ran out of memory out again with twice as much', () =>
    Effect.gen(function* () {
      const mine = yield* claimedRun(`${id}-out-of-memory`, true)

      yield* inRuntime(
        Effect.gen(function* () {
          const store = yield* ProgramRunStore
          yield* store.startVerification(mine.lease, {
            step: 'verify',
            deferredName: 'verify/verify',
            revision: 'head-1'
          })
          yield* store.suspend(mine.lease)
          yield* (yield* Db)
            .update(runners)
            .set({
              settingsJson: { checkSandbox: 'vm' },
              capabilitiesJson: { ...capabilities, environmentMemoryMib: 32_768 }
            })
            .where(eq(runners.id, mine.runner.runnerId))
        })
      )

      const claim = Effect.suspend(() =>
        mine.as(
          mine.rpc.Claim({
            runnerReplicaId: mine.runner.replicaId,
            capacitySlot: 'slot-2',
            pool: 'compute',
            idempotencyKey: createId()
          })
        )
      )

      const { workUnit } = yield* claim

      if (workUnit === undefined) return yield* Effect.die('expected the verification')

      yield* mine.as(
        mine.rpc.Complete({
          workUnitId: workUnit.id,
          lease: { ...workUnit.lease, runnerReplicaId: mine.runner.replicaId },
          idempotencyKey: `${workUnit.id}-out-of-memory`,
          outcome: {
            status: 'failed',
            failureSummary: 'Check "test" ran out of memory with 8 GiB',
            outOfMemory: { work: { kind: 'check', check: 'test' }, memoryMib: 8192 }
          }
        })
      )

      expect(yield* claim).toMatchObject({ workUnit: { id: workUnit.id }, expected: { memoryMib: 16_384 } })
    })
  )

  it.live('hands a full Runner a resolveRevisions Step beside its slots, and its slots only checks', () =>
    Effect.gen(function* () {
      const mine = yield* claimedRun(`${id}-resolve-beside`, true)

      const reports = (more: Partial<RunnerCapabilities>) =>
        inRuntime(
          Effect.flatMap(Db, db =>
            db
              .update(runners)
              .set({ capabilitiesJson: { ...capabilities, resolve: true, ...more } })
              .where(eq(runners.id, mine.runner.runnerId))
          )
        )

      yield* inRuntime(
        Effect.gen(function* () {
          const store = yield* ProgramRunStore

          yield* store.startVerification(mine.lease, {
            step: 'pin',
            deferredName: 'resolve/pin',
            resolve: { revisions: ['origin/main'] }
          })

          for (const step of ['first', 'second', 'third'])
            yield* store.startVerification(mine.lease, { step, deferredName: `verify/${step}`, revision: 'head-1' })
          yield* store.suspend(mine.lease)
        })
      )
      yield* reports({ resolveBesideSlots: true })

      const claim = (capacitySlot: string, options: { readonly resolveOnly?: true } = {}) =>
        Effect.map(
          mine.as(
            mine.rpc.Claim({
              runnerReplicaId: mine.runner.replicaId,
              capacitySlot,
              pool: options.resolveOnly === true ? 'io' : 'compute',
              idempotencyKey: createId(),
              ...(options.resolveOnly === undefined ? undefined : { resolveOnly: true })
            })
          ),
          ({ workUnit }) => (workUnit?.kind === 'verification' ? workUnit.stepKey : workUnit?.kind)
        )

      // The older resolve is passed over by both slots, which fill the replica.
      expect([yield* claim('slot-1'), yield* claim('slot-2'), yield* claim('slot-3')]).toEqual([
        'first',
        'second',
        undefined
      ])
      expect(yield* claim('resolve-1', { resolveOnly: true })).toBe('pin')
      expect(yield* claim('resolve-1', { resolveOnly: true })).toBeUndefined()
    })
  )

  it.live(
    'hands a full Runner a deploy to a target that names none beside its slots, once it says it takes it so',
    () =>
      Effect.gen(function* () {
        const mine = yield* claimedRun(`${id}-deploy-beside`, true)

        const reports = (more: Partial<RunnerCapabilities>) =>
          inRuntime(
            Effect.flatMap(Db, db =>
              db
                .update(runners)
                .set({ capabilitiesJson: { ...capabilities, deploy: true, command: true, profile: true, ...more } })
                .where(eq(runners.id, mine.runner.runnerId))
            )
          )

        yield* inRuntime(
          Effect.gen(function* () {
            const store = yield* ProgramRunStore

            for (const step of ['first', 'second', 'deploy', 'later'])
              yield* store.startVerification(mine.lease, { step, deferredName: `verify/${step}`, revision: 'head-1' })
            yield* (yield* Db)
              .update(runVerifications)
              .set({ deployJson: { tag: 'v1.0.0' } })
              .where(and(eq(runVerifications.runId, mine.run.id), inArray(runVerifications.step, ['deploy', 'later'])))
            yield* store.suspend(mine.lease)
          })
        )

        const claim = (capacitySlot: string, options: { readonly unnamedDeployOnly?: true } = {}) =>
          Effect.map(
            mine.as(
              mine.rpc.Claim({
                runnerReplicaId: mine.runner.replicaId,
                capacitySlot,
                pool: options.unnamedDeployOnly === true ? 'io' : 'compute',
                idempotencyKey: createId(),
                ...options
              })
            ),
            ({ workUnit }) => (workUnit?.kind === 'verification' ? workUnit.stepKey : workUnit?.kind)
          )

        yield* reports({})
        expect(yield* claim('unnamed-deploy-1', { unnamedDeployOnly: true })).toBeUndefined()

        yield* reports({ unnamedDeployBesideSlots: true })
        expect([yield* claim('slot-1'), yield* claim('slot-2'), yield* claim('slot-3')]).toEqual([
          'first',
          'second',
          undefined
        ])
        expect(yield* claim('unnamed-deploy-1', { unnamedDeployOnly: true })).toBe('deploy')
        expect(yield* claim('unnamed-deploy-2', { unnamedDeployOnly: true })).toBe('later')
        expect(yield* claim('unnamed-deploy-3', { unnamedDeployOnly: true })).toBeUndefined()
      })
  )

  it.live('still hands a Runner from before resolveOnly a resolveRevisions Step in a slot', () =>
    Effect.gen(function* () {
      const mine = yield* claimedRun(`${id}-resolve-in-slot`, true)

      yield* inRuntime(
        Effect.gen(function* () {
          const store = yield* ProgramRunStore

          yield* (yield* Db)
            .update(runners)
            .set({ capabilitiesJson: { ...capabilities, resolve: true } })
            .where(eq(runners.id, mine.runner.runnerId))
          yield* store.startVerification(mine.lease, {
            step: 'pin',
            deferredName: 'resolve/pin',
            resolve: { revisions: ['origin/main'] }
          })
          yield* store.suspend(mine.lease)
        })
      )

      const { workUnit } = yield* mine.as(
        mine.rpc.Claim({
          runnerReplicaId: mine.runner.replicaId,
          capacitySlot: 'slot-1',
          pool: 'io',
          idempotencyKey: createId()
        })
      )

      expect(workUnit).toMatchObject({ kind: 'verification', resolve: { revisions: ['origin/main'] } })
    })
  )

  it.live(
    "keeps a file under a verification's lease as its check's, for the Runner and not for a program credential",
    () =>
      Effect.gen(function* () {
        const mine = yield* claimedRun(`${id}-check-files`, true)
        const theirs = yield* claimedRun(`${id}-check-files-theirs`)

        yield* inRuntime(
          Effect.gen(function* () {
            const store = yield* ProgramRunStore

            yield* store.startVerification(mine.lease, {
              step: 'verify',
              deferredName: 'verify/verify',
              revision: 'head-1'
            })
            yield* store.suspend(mine.lease)
          })
        )

        const { workUnit: verification } = yield* mine.as(
          mine.rpc.Claim({
            runnerReplicaId: mine.runner.replicaId,
            capacitySlot: 'slot-2',
            pool: 'compute',
            idempotencyKey: `${id}-check-files-verify`
          })
        )

        if (verification?.kind !== 'verification')
          return yield* new TestFailure({ message: 'expected the verification Work Unit' })

        const lease = {
          workUnitId: verification.id,
          leaseOwnerId: verification.lease.leaseOwnerId,
          runnerReplicaId: verification.lease.runnerReplicaId,
          leaseId: verification.lease.leaseId,
          attempt: verification.lease.attempt,
          fencingToken: verification.lease.fencingToken,
          capacitySlot: verification.lease.capacitySlot
        }

        const bytes = new TextEncoder().encode('e2e passed')

        const log = {
          lease,
          step: 'elsewhere',
          name: 'e2e.log',
          contentType: 'text/x-log',
          byteSize: bytes.byteLength,
          sha256: digestSha256(bytes, 'hex')
        }

        const { file } = yield* mine.as(mine.rpc.CreateRunFile(log))

        const [row] = yield* inRuntime(
          Effect.flatMap(Db, db => db.select().from(runFileRows).where(eq(runFileRows.id, file.id)))
        )

        expect(row).toMatchObject({
          runId: mine.run.id,
          step: 'verify',
          madeBy: 'check',
          verificationId: verification.id
        })

        const program = mintProgramCredential(yield* inRuntime(stepCredentialSecret), lease)
        const programRpc = yield* rpcClient

        const refusals = [
          yield* Effect.flip(
            RpcClient.withHeaders(programRpc.CreateRunFile({ ...log, name: 'program.log' }), {
              authorization: `Bearer ${program}`,
              'x-kitman-runner-id': mine.runner.runnerId,
              'x-kitman-rpc-protocol': '1'
            })
          ),
          yield* Effect.flip(theirs.as(theirs.rpc.CreateRunFile({ ...log, name: 'theirs.log' })))
        ]

        // Another Workspace's Runner learns nothing of this verification.
        expect(refusals.map(refusal => (isRunnerRpcError(refusal) ? refusal.status : refusal._tag))).toEqual([403, 404])
      }).pipe(Effect.scoped),
    30_000
  )

  it.live(
    "tells the Runner when a Step's timeout runs out, so its agent can run that long",
    () =>
      Effect.gen(function* () {
        const mine = yield* claimedRun(`${id}-deadline`)

        const { stepAttemptId } = yield* inRuntime(
          Effect.gen(function* () {
            const store = yield* ProgramRunStore

            yield* (yield* Db)
              .update(runners)
              .set({ capabilitiesJson: { ...capabilities, harnesses: ['pi'], defaultHarness: 'pi' } })
              .where(eq(runners.id, mine.runner.runnerId))

            const started = yield* store.startAgentStep(mine.lease, {
              step: 'build',
              deferredName: 'agent_work/build',
              role: 'implementer',
              agentId: 'agent-implementer',
              prompt: 'Build it',
              outputSchema: { type: 'object' },
              timeoutMillis: 3_600_000
            })

            yield* store.suspend(mine.lease)

            return started
          })
        )

        const { workUnit } = yield* mine.as(
          mine.rpc.Claim({
            runnerReplicaId: mine.runner.replicaId,
            capacitySlot: 'slot-2',
            pool: 'io',
            idempotencyKey: `${id}-deadline-claim`,
            leaseDurationSeconds: 60
          })
        )

        expect(workUnit?.id).toBe(stepAttemptId)

        const deadlineAt = workUnit?.kind === 'agent_step' ? workUnit.deadlineAt : undefined

        expect(Date.parse(deadlineAt ?? '') - (yield* Clock.currentTimeMillis)).toBeGreaterThan(3_500_000)
      }).pipe(Effect.scoped),
    30_000
  )

  it.live(
    "hands an agent Step's Surfaces to the replica that claims it, and their definitions under its lease alone",
    () =>
      Effect.gen(function* () {
        const mine = yield* claimedRun(`${id}-surfaces`)
        const replicaB = `${mine.runner.replicaId}-b`

        const ref: SurfaceRef = {
          name: 'web',
          repoBindingId: `${mine.runner.workspaceId}-repo`,
          baseCommit: 'a'.repeat(40),
          definitionDigest: surfaceDefinitionDigest(web),
          commit: 'b'.repeat(40)
        }

        const reporting = (surfaces: boolean) =>
          inRuntime(
            Effect.flatMap(Db, db =>
              db
                .update(runners)
                .set({ capabilitiesJson: { ...capabilities, harnesses: ['pi'], defaultHarness: 'pi', surfaces } })
                .where(eq(runners.id, mine.runner.runnerId))
            )
          )

        const { stepAttemptId } = yield* inRuntime(
          Effect.gen(function* () {
            const store = yield* ProgramRunStore
            const now = toDate(wallClockMillis())

            yield* (yield* Db).insert(runnerReplicas).values({
              id: replicaB,
              workspaceId: mine.runner.workspaceId,
              runnerId: mine.runner.runnerId,
              name: 'replica-b',
              status: 'active',
              healthStatus: 'healthy',
              drainState: 'accepting',
              capacityJson: { ioConcurrency: 2, computeConcurrency: 2 },
              lastHeartbeatAt: now,
              createdAt: now,
              updatedAt: now
            })

            // The orchestration runs on replica A, which lets its lease go to wait for the Step.
            const started = yield* store.startAgentStep(mine.lease, {
              step: 'look',
              deferredName: 'agent_work/look',
              role: 'reviewer',
              agentId: 'agent-reviewer',
              prompt: 'Look at it',
              outputSchema: { type: 'object' },
              surfaces: [ref]
            })

            yield* store.suspend(mine.lease)

            return started
          })
        )

        const claim = (name: string) =>
          Effect.map(
            mine.as(
              mine.rpc.Claim({
                runnerReplicaId: replicaB,
                pool: 'io',
                capacitySlot: 'slot-1',
                idempotencyKey: `${id}-surfaces-${name}`,
                leaseDurationSeconds: 60
              })
            ),
            ({ workUnit }) => workUnit
          )

        yield* reporting(false)
        expect(yield* claim('before-surfaces')).toBeUndefined()

        yield* reporting(true)
        const work = yield* claim('with-surfaces')

        expect(work).toMatchObject({
          kind: 'agent_step',
          id: stepAttemptId,
          lease: { runnerReplicaId: replicaB },
          surfaces: [ref]
        })

        if (work === undefined) return
        const { leaseExpiresAt: _expires, lastHeartbeatAt: _beat, ...held } = work.lease
        const lease = { workUnitId: work.id, ...held }

        const refusal = (asked: SurfaceRef, under = lease) =>
          Effect.map(Effect.flip(mine.as(mine.rpc.ApprovedSurface({ lease: under, ref: asked }))), error =>
            isRunnerRpcError(error) ? error.code : undefined
          )

        expect(yield* mine.as(mine.rpc.ApprovedSurface({ lease, ref }))).toEqual(web)
        expect(yield* refusal({ ...ref, definitionDigest: 'f'.repeat(64) })).toBe('SurfaceDefinitionMismatch')
        expect(yield* refusal(ref, { ...lease, leaseId: 'another-lease' })).toBeDefined()
        expect(yield* refusal(ref, mine.lease)).toBeDefined()
      }).pipe(Effect.scoped),
    30_000
  )

  it.live(
    'claims an OpenCode Step for a Runner only once it reports being signed in to the model’s provider',
    () =>
      Effect.gen(function* () {
        const mine = yield* claimedRun(`${id}-provider`)

        const reports = (harnessProviders?: HarnessProviders) =>
          inRuntime(
            Effect.flatMap(Db, db =>
              db
                .update(runners)
                .set({
                  capabilitiesJson: {
                    ...capabilities,
                    harnesses: ['opencode'],
                    ...(harnessProviders === undefined ? undefined : { harnessProviders })
                  }
                })
                .where(eq(runners.id, mine.runner.runnerId))
            )
          )

        const { stepAttemptId } = yield* inRuntime(
          Effect.gen(function* () {
            const store = yield* ProgramRunStore

            const started = yield* store.startAgentStep(mine.lease, {
              step: 'build',
              deferredName: 'agent_work/build',
              role: 'implementer',
              agentId: 'agent-implementer',
              prompt: 'Build it',
              outputSchema: { type: 'object' }
            })

            const choice = { harness: 'opencode', model: 'google-ai-plan/gemini-4-neon' }

            yield* (yield* Db)
              .update(stepAttempts)
              .set({
                launchJson: sql`${stepAttempts.launchJson} || ${encodeJsonStringSync({ ...choice, choices: [choice] })}::jsonb`
              })
              .where(eq(stepAttempts.id, started.stepAttemptId))
            yield* store.suspend(mine.lease)

            return started
          })
        )

        const claim = (key: string) =>
          Effect.map(
            mine.as(
              mine.rpc.Claim({
                runnerReplicaId: mine.runner.replicaId,
                capacitySlot: 'slot-2',
                pool: 'io',
                idempotencyKey: `${id}-provider-${key}`,
                leaseDurationSeconds: 60
              })
            ),
            ({ workUnit }) => workUnit?.id
          )

        yield* reports()
        expect(yield* claim('silent')).not.toBe(stepAttemptId)

        yield* reports({ opencode: ['opencode-go'] })
        expect(yield* claim('elsewhere')).not.toBe(stepAttemptId)

        yield* reports({ opencode: ['opencode-go', 'google-ai-plan'] })
        expect(yield* claim('signed-in')).toBe(stepAttemptId)
      }).pipe(Effect.scoped),
    30_000
  )

  it.live(
    'claims a Step a subscription signs in to only for the Runner’s owner, while Kitman has a record of their login',
    () =>
      Effect.gen(function* () {
        const mine = yield* claimedRun(`${id}-subscription`)
        const { runnerId, workspaceId, replicaId } = mine.runner
        const owner = `${runnerId}-owner`

        const stepAttemptId = yield* inRuntime(
          Effect.gen(function* () {
            const db = yield* Db
            const store = yield* ProgramRunStore

            yield* db.insert(users).values({ id: owner, name: 'Owner', email: `${owner}@example.com` })
            yield* db.insert(members).values({
              id: `${owner}-member`,
              organizationId: workspaceId,
              userId: owner,
              createdAt: toDate(wallClockMillis())
            })
            yield* db
              .update(runners)
              .set({
                scopeKind: 'personal',
                ownerUserId: owner,
                teamAccessMode: 'all',
                capabilitiesJson: {
                  ...capabilities,
                  harnesses: ['claude'],
                  harnessWaysInVm: { claude: ['subscription'] }
                },
                appliedSettingsJson: {
                  sandbox: 'vm',
                  dockerImage: null,
                  checkHosts: [],
                  checkDockerImage: null,
                  checkRegistryImage: null,
                  fullAccessAllowed: false
                }
              })
              .where(eq(runners.id, runnerId))

            const started = yield* store.startAgentStep(mine.lease, {
              step: 'build',
              deferredName: 'agent_work/build',
              role: 'implementer',
              agentId: 'agent-implementer',
              prompt: 'Build it',
              outputSchema: { type: 'object' }
            })

            const choice = { harness: 'claude' }

            yield* db
              .update(stepAttempts)
              .set({
                launchJson: sql`${stepAttempts.launchJson} || ${encodeJsonStringSync({ ...choice, choices: [choice] })}::jsonb`
              })
              .where(eq(stepAttempts.id, started.stepAttemptId))
            yield* store.suspend(mine.lease)

            return started.stepAttemptId
          })
        )

        const requestedBy = (metadata: { readonly requestedByUserId?: string }) =>
          inRuntime(
            Effect.flatMap(Db, db =>
              db
                .update(runs)
                .set({
                  triggerJson: sql`jsonb_set(${runs.triggerJson}, '{metadata}', ${encodeJsonStringSync(metadata)}::jsonb)`
                })
                .where(eq(runs.id, mine.run.id))
            )
          )

        const claim = (key: string) =>
          Effect.map(
            mine.as(
              mine.rpc.Claim({
                runnerReplicaId: replicaId,
                capacitySlot: 'slot-2',
                pool: 'io',
                idempotencyKey: `${id}-subscription-${key}`,
                leaseDurationSeconds: 60
              })
            ),
            ({ workUnit }) => (workUnit?.kind === 'agent_step' ? workUnit : undefined)
          )

        yield* requestedBy({ requestedByUserId: owner })
        expect(yield* claim('unrecorded')).toBeUndefined()

        yield* inRuntime(
          Effect.flatMap(Db, db =>
            db.insert(runnerLogins).values({
              runnerId,
              harness: 'claude',
              kind: 'setup_token',
              acceptedAt: toDate(wallClockMillis())
            })
          )
        )

        yield* requestedBy({ requestedByUserId: 'user-1' })
        expect(yield* claim('teammate')).toBeUndefined()

        yield* requestedBy({})
        expect(yield* claim('nobody')).toBeUndefined()

        yield* requestedBy({ requestedByUserId: owner })
        const step = yield* claim('owner')

        if (step === undefined) return yield* new TestFailure({ message: 'expected the agent Step' })
        expect(step).toMatchObject({ id: stepAttemptId, wayIn: 'subscription' })

        yield* mine.as(
          mine.rpc.Heartbeat({
            workUnitId: step.id,
            lease: step.lease,
            harnessStarted: true,
            ranIn: 'vm',
            wayIn: 'api_key'
          })
        )

        const [stored] = yield* inRuntime(
          Effect.flatMap(Db, db =>
            db.select({ launch: stepAttempts.launchJson }).from(stepAttempts).where(eq(stepAttempts.id, step.id))
          )
        )

        expect(stored?.launch?.wayIn).toBe('api_key')
      }).pipe(Effect.scoped),
    30_000
  )

  it.live(
    "hands a claimed agent Step and check its own levels' network hosts, no other Team's or Run's, and each blocked host with its level",
    () =>
      Effect.gen(function* () {
        const checked = yield* claimedRun(`${id}-hosts-check`, true)
        const stepped = yield* claimedRun(`${id}-hosts-step`)
        const checkedTeam = `${checked.runner.workspaceId}-team`
        const steppedTeam = `${stepped.runner.workspaceId}-team`
        const steppedRepo = `${steppedTeam}-repo`
        const otherTeam = `${stepped.runner.workspaceId}-other-team`
        const steppedParent = `${stepped.run.id}-parent`
        const otherRun = `${stepped.run.id}-other`

        const stepAttemptId = yield* inRuntime(
          Effect.gen(function* () {
            const db = yield* Db
            const store = yield* ProgramRunStore
            const now = toDate(wallClockMillis())

            yield* db.insert(teams).values({
              id: otherTeam,
              organizationId: stepped.runner.workspaceId,
              name: otherTeam,
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(repoBindings).values({
              id: steppedRepo,
              workspaceId: stepped.runner.workspaceId,
              teamId: steppedTeam,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: steppedTeam,
              name: 'platform',
              defaultTargetBranch: 'main',
              createdAt: now,
              updatedAt: now
            })

            const [steppedRun] = yield* db.select().from(runs).where(eq(runs.id, stepped.run.id))

            if (steppedRun === undefined) return yield* new TestFailure({ message: 'expected the Run' })

            yield* db.insert(runs).values([
              { ...steppedRun, id: steppedParent },
              { ...steppedRun, id: otherRun }
            ])
            yield* db
              .update(runs)
              .set({ repoBindingId: steppedRepo, parentRunId: steppedParent })
              .where(eq(runs.id, stepped.run.id))
            yield* db.insert(networkHosts).values(
              (
                [
                  [checked.runner.workspaceId, { teamId: checkedTeam }, 'check-team.example'],
                  [checked.runner.workspaceId, { runId: checked.run.id }, 'check-run.example'],
                  [checked.runner.workspaceId, { runId: checked.run.id }, 'check-blocked.example'],
                  [stepped.runner.workspaceId, { runId: stepped.run.id }, 'step-run.example'],
                  [stepped.runner.workspaceId, { runId: steppedParent }, 'step-parent-run.example'],
                  [stepped.runner.workspaceId, { runId: otherRun }, 'other-run.example'],
                  [stepped.runner.workspaceId, { runId: stepped.run.id }, 'team-only.example'],
                  [stepped.runner.workspaceId, { teamId: steppedTeam }, 'step-team.example'],
                  [stepped.runner.workspaceId, { teamId: otherTeam }, 'other-team.example'],
                  [stepped.runner.workspaceId, {}, 'step-workspace.example'],
                  [stepped.runner.workspaceId, { teamId: steppedTeam }, 'both.example'],
                  [stepped.runner.workspaceId, { teamId: steppedTeam }, 'both.example', 'block'],
                  [stepped.runner.workspaceId, {}, 'both.example', 'block'],
                  [stepped.runner.workspaceId, { teamId: steppedTeam }, 'team-only.example', 'block'],
                  [stepped.runner.workspaceId, { teamId: otherTeam }, 'other-block.example', 'block'],
                  [checked.runner.workspaceId, {}, 'check-blocked.example', 'block']
                ] as const
              ).map(([workspaceId, scope, host, effect]) => ({
                id: createId(),
                workspaceId,
                ...scope,
                host,
                effect: effect ?? ('allow' as const),
                addedByActorType: 'human' as const,
                addedByActorId: 'user-1',
                addedAt: now
              }))
            )

            yield* store.startVerification(checked.lease, {
              step: 'verify',
              deferredName: 'verify/verify',
              revision: 'head-1',
              resourceClass: 'exclusive'
            })
            yield* store.suspend(checked.lease)

            yield* db
              .update(runners)
              .set({ capabilitiesJson: { ...capabilities, harnesses: ['pi'], defaultHarness: 'pi' } })
              .where(eq(runners.id, stepped.runner.runnerId))

            const started = yield* store.startAgentStep(stepped.lease, {
              step: 'build',
              deferredName: 'agent_work/build',
              role: 'implementer',
              agentId: 'agent-implementer',
              prompt: 'Build it',
              outputSchema: { type: 'object' }
            })

            yield* store.suspend(stepped.lease)

            return started.stepAttemptId
          })
        )

        const claimOf = (claimed: typeof checked, name: string, pool: ResourcePool) =>
          Effect.map(
            claimed.as(
              claimed.rpc.Claim({
                runnerReplicaId: claimed.runner.replicaId,
                capacitySlot: 'slot-2',
                pool,
                idempotencyKey: `${id}-${name}`,
                leaseDurationSeconds: 60
              })
            ),
            ({ workUnit }) => workUnit
          )

        expect(yield* claimOf(checked, 'hosts-check-claim', 'compute')).toMatchObject({
          kind: 'verification',
          hosts: ['check-run.example', 'check-team.example'],
          blockedHosts: [{ host: 'check-blocked.example', level: 'workspace' }],
          resourceClass: 'exclusive'
        })
        expect(yield* claimOf(stepped, 'hosts-step-claim', 'io')).toMatchObject({
          kind: 'agent_step',
          id: stepAttemptId,
          hosts: ['step-parent-run.example', 'step-run.example', 'step-team.example', 'step-workspace.example'],
          blockedHosts: [
            { host: 'both.example', level: 'workspace' },
            { host: 'team-only.example', level: 'team' }
          ]
        })
      }).pipe(Effect.scoped),
    30_000
  )

  it.live(
    'names the held work a changed host applies to, and gives its Runner the new list and its heartbeats the revision',
    () =>
      Effect.gen(function* () {
        const { runner, run, lease, rpc, as } = yield* claimedRun(`${id}-hosts-change`, true)
        const team = `${runner.workspaceId}-team`
        const otherTeam = `${runner.workspaceId}-other-team`
        const parent = `${run.id}-parent`

        const verificationId = yield* inRuntime(
          Effect.gen(function* () {
            const db = yield* Db
            const store = yield* ProgramRunStore
            const now = toDate(wallClockMillis())
            const [own] = yield* db.select().from(runs).where(eq(runs.id, run.id))

            if (own === undefined) return yield* new TestFailure({ message: 'expected the Run' })

            yield* db.insert(teams).values({
              id: otherTeam,
              organizationId: runner.workspaceId,
              name: otherTeam,
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(runs).values({ ...own, id: parent })
            yield* db.update(runs).set({ parentRunId: parent }).where(eq(runs.id, run.id))

            const started = yield* store.startVerification(lease, {
              step: 'verify',
              deferredName: 'verify/verify',
              revision: 'head-1',
              resourceClass: 'exclusive'
            })

            yield* store.suspend(lease)

            return started.verificationId
          })
        )

        const { workUnit } = yield* as(
          rpc.Claim({
            runnerReplicaId: runner.replicaId,
            capacitySlot: 'slot-2',
            pool: 'compute',
            idempotencyKey: `${id}-hosts-change-claim`,
            leaseDurationSeconds: 60
          })
        )

        expect(workUnit?.id).toBe(verificationId)

        if (workUnit === undefined) return yield* new TestFailure({ message: 'expected the check' })
        const { leaseExpiresAt: _expires, lastHeartbeatAt: _heartbeat, ...held } = workUnit.lease

        const beat = Effect.map(
          as(rpc.Heartbeat({ workUnitId: workUnit.id, lease: held })),
          ({ networkRevision }) => networkRevision
        )

        const read = as(rpc.NetworkHosts({ lease: { ...held, workUnitId: workUnit.id } }))

        const change = (
          kind: 'add' | 'remove',
          input: Omit<NetworkHostChange, 'workspaceId' | 'actor'> &
            ({ teamId: string } | { runId: string } | { level: 'workspace' })
        ) =>
          NetworkHostStore.use((store): Effect.Effect<unknown, Error> =>
            store[kind]({
              ...input,
              workspaceId: runner.workspaceId,
              actor: { actorType: 'human', actorId: runner.ownerId, userId: runner.ownerId, workspaceRole: 'owner' }
            })
          ).pipe(Effect.provide(networkHostStore))

        const before = yield* read
        expect(before).toEqual({ revision: expect.any(String), allowed: [], blocked: [] })
        expect(yield* beat).toBe(before.revision)

        const heard = yield* as(
          Stream.runCollect(
            Stream.takeUntil(
              rpc.Signals({ runnerReplicaId: runner.replicaId, networkHosts: true }),
              Predicate.isTagged('RunSettled')
            )
          )
        ).pipe(Effect.timeout('15 seconds'), Effect.forkChild)

        yield* Effect.sleep('300 millis')
        yield* change('add', { teamId: otherTeam, host: 'elsewhere.example' })
        expect(yield* beat).toBe(before.revision)

        yield* change('add', { runId: parent, host: 'from-parent.example' })
        yield* change('add', { teamId: team, host: 'blocked.example', effect: 'block' })
        yield* change('add', { level: 'workspace', host: 'shared.example' })
        // Added before, so nothing changed.
        yield* change('add', { level: 'workspace', host: 'shared.example' })

        const after = yield* read
        expect(after).toMatchObject({
          allowed: ['from-parent.example', 'shared.example'],
          blocked: [{ host: 'blocked.example', level: 'team' }]
        })
        expect(after.revision).not.toBe(before.revision)
        expect(yield* beat).toBe(after.revision)

        yield* change('remove', { level: 'workspace', host: 'shared.example' })
        expect((yield* read).allowed).toEqual(['from-parent.example'])

        yield* inRuntime(
          Effect.flatMap(Db, db =>
            db.execute(
              sql`SELECT pg_notify('kitman_work_signal_fanout', ${JSON.stringify({ workspaceId: runner.workspaceId, runId: 'last', runSettled: true })})`
            )
          )
        )

        expect((yield* Fiber.join(heard)).filter(Predicate.isTagged('NetworkHostsChanged'))).toEqual(
          Array.from({ length: 4 }, () => NetworkHostsChanged.make({ workUnitId: workUnit.id }))
        )

        yield* as(rpc.Release({ workUnitId: workUnit.id, lease: held }))
        expect(yield* Effect.flip(read)).toMatchObject({ code: 'stale_lease' })
      }).pipe(Effect.scoped),
    30_000
  )

  it.live.each([
    ['nothing', [], 'agent-implementer', undefined],
    ['its Agent alone', [], 'agent-offline', 'agent'],
    ['its Run', ['run'], 'agent-offline', 'run'],
    ['its Team', ['run', 'team'], 'agent-implementer', 'team'],
    ['its Workspace', ['run', 'team', 'workspace'], 'agent-implementer', 'workspace']
  ] as const)(
    'hands a claimed agent Step web search blocked by %s, with the highest level that blocks',
    ([name, levels, agentId, level]) =>
      Effect.gen(function* () {
        const mine = yield* claimedRun(`${id}-policy-${name.replaceAll(' ', '-')}`)
        const { workspaceId, runnerId, replicaId } = mine.runner

        yield* inRuntime(
          Effect.gen(function* () {
            const db = yield* Db
            const store = yield* ProgramRunStore

            const scopes = { workspace: {}, team: { teamId: `${workspaceId}-team` }, run: { runId: mine.run.id } }

            for (const blocking of levels)
              yield* db.insert(policyBlocks).values({
                id: createId(),
                workspaceId,
                ...scopes[blocking],
                policy: 'webSearch',
                blockedByActorType: 'human',
                blockedByActorId: 'user-1',
                blockedAt: toDate(wallClockMillis())
              })

            yield* Effect.provide(
              deployedLoop({
                workspaceId,
                digest: digestSha256(`${workspaceId}:agents`, 'hex'),
                loopSlug: 'agents',
                manifest: { id: 'agents', capabilities: [], checkout: 'none' },
                bundle: 'fixture',
                agents: { 'agent-offline': { webSearch: 'blocked' } }
              }),
              kitmanDb
            )
            yield* db
              .update(runners)
              .set({ capabilitiesJson: { ...capabilities, harnesses: ['pi'], defaultHarness: 'pi' } })
              .where(eq(runners.id, runnerId))
            yield* store.startAgentStep(mine.lease, {
              step: 'build',
              deferredName: 'agent_work/build',
              role: 'implementer',
              agentId,
              prompt: 'Build it',
              outputSchema: { type: 'object' }
            })
            yield* store.suspend(mine.lease)
          })
        )

        const { workUnit } = yield* mine.as(
          mine.rpc.Claim({
            runnerReplicaId: replicaId,
            capacitySlot: 'slot-2',
            pool: 'io',
            idempotencyKey: `${runnerId}-policy`,
            leaseDurationSeconds: 60
          })
        )

        expect(workUnit?.kind).toBe('agent_step')
        expect(workUnit?.kind === 'agent_step' ? workUnit.policies : null).toEqual(
          level === undefined ? undefined : { webSearch: { level } }
        )
      }).pipe(Effect.scoped),
    30_000
  )

  const failedDelivery = (secret: string) => {
    const logged: unknown[] = []
    const capture = Logger.make<unknown, void>(({ message }) => void logged.push(message))

    return Effect.gen(function* () {
      const mine = yield* claimedRun(`${id}-${secret}`)

      const { stepAttemptId } = yield* inRuntime(
        Effect.gen(function* () {
          const store = yield* ProgramRunStore

          yield* (yield* Db)
            .update(runners)
            .set({ capabilitiesJson: { ...capabilities, harnesses: ['pi'], defaultHarness: 'pi' } })
            .where(eq(runners.id, mine.runner.runnerId))

          const started = yield* store.startAgentStep(mine.lease, {
            step: 'build',
            deferredName: 'agent_work/build',
            role: 'implementer',
            agentId: 'agent-implementer',
            prompt: 'Build it',
            outputSchema: { type: 'object' }
          })

          yield* store.suspend(mine.lease)

          yield* (yield* Db)
            .update(stepAttempts)
            .set({
              launchJson: sql`${stepAttempts.launchJson} || jsonb_build_object('secrets', jsonb_build_array(${secret}::text))`
            })
            .where(eq(stepAttempts.id, started.stepAttemptId))

          return started
        })
      )

      const { workUnit } = yield* mine.as(
        mine.rpc.Claim({
          runnerReplicaId: mine.runner.replicaId,
          capacitySlot: 'slot-2',
          pool: 'io',
          idempotencyKey: `${id}-${secret}-claim`,
          leaseDurationSeconds: 60
        })
      )

      expect(workUnit?.id).not.toBe(stepAttemptId)

      const [attempt] = yield* inRuntime(
        Effect.flatMap(Db, db =>
          db
            .select({ status: stepAttempts.status, failureSummary: stepAttempts.failureSummary })
            .from(stepAttempts)
            .where(eq(stepAttempts.id, stepAttemptId))
        )
      )

      return { attempt, log: logged.flat().map(String).join('\n') }
    }).pipe(Effect.provide(Logger.layer([capture])), Effect.scoped)
  }

  it.live(
    'fails a Step whose Secrets Kitman cannot deliver with a stable summary, and logs why here',
    () =>
      Effect.gen(function* () {
        const { attempt, log } = yield* failedDelivery('DEPLOY_TOKEN')

        expect(attempt).toEqual({
          status: 'failed',
          failureSummary: 'Kitman could not deliver the Secrets of this Step'
        })
        expect(log).toContain('step_secrets_failed')
        expect(log).toContain('select "value" from "secrets"')
        expect(log).not.toContain('the token a Secret holds')
      }),
    30_000
  )

  it.live(
    'fails a Step on a refusal of its Secrets with the reason, and logs it for whoever owns the keyring',
    () =>
      Effect.gen(function* () {
        const { attempt, log } = yield* failedDelivery('ROTATED_TOKEN')

        expect(attempt).toEqual({ status: 'failed', failureSummary: 'The Secret does not decrypt' })
        expect(log).toContain('step_secrets_failed')
      }),
    30_000
  )

  it.live(
    'tells a parked Step what it asked and how the person answered when it carries on',
    () =>
      Effect.gen(function* () {
        const mine = yield* claimedRun(`${id}-resume-notes`)

        const { stepAttemptId } = yield* inRuntime(
          Effect.gen(function* () {
            const store = yield* ProgramRunStore

            yield* (yield* Db)
              .update(runners)
              .set({ capabilitiesJson: { ...capabilities, harnesses: ['pi'], defaultHarness: 'pi' } })
              .where(eq(runners.id, mine.runner.runnerId))

            const started = yield* store.startAgentStep(mine.lease, {
              step: 'build',
              deferredName: 'agent_work/build',
              role: 'implementer',
              agentId: 'agent-implementer',
              prompt: 'Build it',
              outputSchema: { type: 'object' }
            })

            yield* store.suspend(mine.lease)

            return started
          })
        )

        const claim = (key: string) =>
          mine.as(
            mine.rpc.Claim({
              runnerReplicaId: mine.runner.replicaId,
              capacitySlot: 'slot-2',
              pool: 'io',
              idempotencyKey: `${id}-resume-notes-${key}`,
              leaseDurationSeconds: 60
            })
          )

        const { workUnit: first } = yield* claim('first')

        if (first?.kind !== 'agent_step') return yield* new TestFailure({ message: 'expected the agent Step' })
        expect(first.id).toBe(stepAttemptId)
        expect(first.resumeNotes).toBeUndefined()
        expect(first.ranIn).toBeUndefined()
        yield* mine.as(
          mine.rpc.Heartbeat({ workUnitId: first.id, lease: first.lease, harnessStarted: true, ranIn: 'vm' })
        )

        const questionId = `${id}-resume-notes-question`

        yield* inRuntime(
          Effect.flatMap(Db, db =>
            db.insert(questions).values({
              id: questionId,
              workspaceId: mine.runner.workspaceId,
              teamId: mine.run.teamId,
              runId: mine.run.id,
              stepKey: 'build',
              waitId: `${id}-resume-notes-wait`,
              prompt: 'Which identity provider?',
              freeText: true,
              stepAttemptId,
              responderPolicyJson: { eligibleMemberIds: ['user-1'], allowWorkspaceAdmins: true }
            })
          )
        )
        yield* mine.as(mine.rpc.Release({ workUnitId: first.id, lease: first.lease }))
        yield* inRuntime(
          Effect.flatMap(ProgramRunStore, store =>
            store.answerQuestion({
              questionId,
              value: 'Okta',
              answeredByUserId: 'user-1',
              idempotencyKey: `${id}-resume-notes-answer`
            })
          )
        )

        const { workUnit: resumed } = yield* claim('resumed')

        if (resumed?.kind !== 'agent_step') return yield* new TestFailure({ message: 'expected the agent Step' })
        expect(resumed.id).toBe(stepAttemptId)
        expect(resumed.ranIn).toBe('vm')
        expect(resumed.resumeNotes).toEqual([
          'Your last question to the person: Which identity provider?\n\nThe answer, which your `ask` call may not have returned: Okta'
        ])
      }).pipe(Effect.scoped),
    30_000
  )

  it.live(
    'gives a Step left at work back to its Runner as it was, with the steers sent while that was away',
    () =>
      Effect.gen(function* () {
        const mine = yield* claimedRun(`${id}-left-at-work`)

        const { stepAttemptId } = yield* inRuntime(
          Effect.gen(function* () {
            const store = yield* ProgramRunStore

            yield* (yield* Db)
              .update(runners)
              .set({ capabilitiesJson: { ...capabilities, harnesses: ['pi'], defaultHarness: 'pi' } })
              .where(eq(runners.id, mine.runner.runnerId))

            const started = yield* store.startAgentStep(mine.lease, {
              step: 'build',
              deferredName: 'agent_work/build',
              role: 'implementer',
              agentId: 'agent-implementer',
              prompt: 'Build it',
              outputSchema: { type: 'object' }
            })

            yield* store.suspend(mine.lease)

            return started
          })
        )

        const claim = (key: string, carriesOn?: readonly string[]) =>
          mine.as(
            mine.rpc.Claim({
              runnerReplicaId: mine.runner.replicaId,
              capacitySlot: 'slot-2',
              pool: 'io',
              idempotencyKey: `${id}-left-at-work-${key}`,
              leaseDurationSeconds: 60,
              ...(carriesOn === undefined ? undefined : { carriesOn })
            })
          )

        const { workUnit: first } = yield* claim('first')

        if (first?.kind !== 'agent_step') return yield* new TestFailure({ message: 'expected the agent Step' })
        yield* mine.as(
          mine.rpc.Heartbeat({ workUnitId: first.id, lease: first.lease, harnessStarted: true, ranIn: 'vm' })
        )
        yield* mine.as(mine.rpc.Release({ workUnitId: first.id, lease: first.lease, left: true }))
        yield* inRuntime(
          Effect.flatMap(Db, db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                yield* sendSteer(tx, {
                  runId: mine.run.id,
                  text: 'Keep the old name',
                  sender: { actorType: 'human', actorId: 'user-1' },
                  idempotencyKey: `${id}-left-at-work-steer`,
                  now: yield* currentDate
                })
              })
            )
          )
        )

        expect((yield* claim('unsaid')).workUnit).toBeUndefined()

        const { workUnit: again } = yield* claim('again', [stepAttemptId])

        if (again?.kind !== 'agent_step') return yield* new TestFailure({ message: 'expected the agent Step' })
        expect(again.id).toBe(first.id)
        expect(again.lease.leaseId).not.toBe(first.lease.leaseId)
        expect(again.steers).toEqual(['Keep the old name'])
      }).pipe(Effect.scoped),
    30_000
  )

  it.live(
    "resumes a Step on another Runner from its checkpoint after 11 minutes without its own, which then deletes the Step's Environment",
    () =>
      Effect.gen(function* () {
        const own = yield* claimedRun(`${id}-away`)
        const other = yield* inRuntime(ownRunner('away-other', 'workspace'))

        yield* inRuntime(
          Effect.gen(function* () {
            const db = yield* Db
            const store = yield* ProgramRunStore
            const { workspaceId } = own.runner

            const replicas = yield* db
              .delete(runnerReplicas)
              .where(eq(runnerReplicas.runnerId, other.runnerId))
              .returning()

            yield* db.update(runners).set({ workspaceId }).where(eq(runners.id, other.runnerId))
            yield* db.insert(runnerReplicas).values(replicas.map(replica => ({ ...replica, workspaceId })))
            yield* db
              .update(runners)
              .set({ capabilitiesJson: { ...capabilities, harnesses: ['pi'], defaultHarness: 'pi' } })
              .where(eq(runners.workspaceId, workspaceId))
            yield* store.startAgentStep(own.lease, {
              step: 'build',
              deferredName: 'agent_work/build',
              role: 'implementer',
              agentId: 'agent-implementer',
              prompt: 'Build it',
              outputSchema: { type: 'object' }
            })
            yield* store.suspend(own.lease)
          })
        )

        const otherRpc = yield* rpcClient

        const asOther = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          RpcClient.withHeaders(effect, {
            authorization: `Bearer agent:${other.agentId}`,
            'x-kitman-runner-id': other.runnerId,
            ...protocol
          })

        const claim = (replica: string, key: string) => ({
          runnerReplicaId: replica,
          capacitySlot: 'slot-2',
          pool: 'io' as const,
          idempotencyKey: `${id}-away-${key}`,
          leaseDurationSeconds: 60,
          carriesOn: []
        })

        const { workUnit: first } = yield* own.as(own.rpc.Claim(claim(own.runner.replicaId, 'first')))

        if (first?.kind !== 'agent_step') return yield* new TestFailure({ message: 'expected the agent Step' })

        const revision = 'a'.repeat(40)
        yield* own.as(
          own.rpc.Heartbeat({ workUnitId: first.id, lease: first.lease, harnessStarted: true, ranIn: 'vm' })
        )
        yield* own.as(
          own.rpc.SaveCheckpoint({
            lease: { workUnitId: first.id, ...first.lease },
            checkpoint: { ref: 'refs/kitman/checkpoints/build', revision }
          })
        )

        const engine = Context.get(yield* Layer.build(makeInMemoryEngine().layer), Engine)

        const { id: environment } = yield* engine.create({
          runnerId: own.runner.runnerId,
          work: { kind: 'agent', runId: own.run.id, workUnitId: first.id, repoBindingId: undefined },
          image: EnvironmentImage.make(`registry.test/environment@sha256:${'0'.repeat(64)}`),
          cpus: 1,
          memory: GiB.make(2)
        })

        yield* engine.start(environment)

        const environments = makeCheckEnvironments({ engine, runnerId: own.runner.runnerId, noteKey: 'note-key' })
        const sweep = environments.sweep(workUnitIds => own.as(own.rpc.WorkUnitHolds({ workUnitIds })))

        const awayFor = (minutes: number) =>
          inRuntime(
            Effect.flatMap(Db, db =>
              db
                .update(workUnits)
                .set({
                  lastHeartbeatAt: toDate(wallClockMillis() - minutes * 60_000),
                  leaseExpiresAt: toDate(wallClockMillis() - (minutes - 1) * 60_000)
                })
                .where(eq(workUnits.id, first.id))
            )
          )

        yield* awayFor(9)
        expect((yield* asOther(otherRpc.Claim(claim(other.replicaId, 'early')))).workUnit).toBeUndefined()
        yield* sweep
        expect(yield* engine.list({})).toMatchObject([{ id: environment, state: 'running' }])

        yield* awayFor(11)

        const { workUnit: retry } = yield* asOther(otherRpc.Claim(claim(other.replicaId, 'late')))

        if (retry?.kind !== 'agent_step') return yield* new TestFailure({ message: 'expected the Step again' })
        expect(retry).toMatchObject({ runId: own.run.id, stepKey: 'build', attempt: 2 })
        expect(
          yield* asOther(otherRpc.ResumeCheckpoint({ lease: { workUnitId: retry.id, ...retry.lease } }))
        ).toMatchObject({ ref: 'refs/kitman/checkpoints/build', revision })

        yield* sweep
        expect(yield* engine.list({})).toEqual([])
      }).pipe(Effect.scoped),
    30_000
  )

  it.live(
    "keeps an agent Step's session under its lease as a checkpoint file, for the Runner and not for a program credential",
    () =>
      Effect.gen(function* () {
        const mine = yield* claimedRun(`${id}-checkpoint-files`)
        const theirs = yield* claimedRun(`${id}-checkpoint-files-theirs`)

        const claimed = yield* inRuntime(
          Effect.gen(function* () {
            const store = yield* ProgramRunStore

            yield* store.startAgentStep(mine.lease, {
              step: 'build',
              deferredName: 'agent_work/build',
              role: 'implementer',
              agentId: 'agent-implementer',
              prompt: 'Build it',
              outputSchema: { type: 'object' }
            })
            yield* store.suspend(mine.lease)

            return yield* store.claimAgentStep({
              workspaceId: mine.runner.workspaceId,
              teamIds: [mine.run.teamId ?? ''],
              runnerId: mine.runner.runnerId,
              runnerReplicaId: mine.runner.replicaId,
              capacitySlot: 'slot-2',
              pool: 'io',
              idempotencyKey: `${id}-checkpoint-files-step`,
              harnesses: ['pi'],
              defaultHarness: 'pi',
              sandboxBackends: ['host'],
              leaseDurationSeconds: 60
            })
          })
        )

        if (claimed === undefined) return yield* new TestFailure({ message: 'expected the agent Step' })

        const lease = {
          workUnitId: claimed.attempt.id,
          leaseOwnerId: claimed.unit.leaseOwnerId ?? '',
          runnerReplicaId: claimed.unit.leaseRunnerReplicaId ?? '',
          leaseId: claimed.unit.leaseId ?? '',
          attempt: claimed.attempt.attempt,
          fencingToken: claimed.unit.fencingToken ?? '',
          capacitySlot: claimed.unit.capacitySlot ?? ''
        }

        const bytes = yield* (yield* Compression).zstd.compress(new TextEncoder().encode('the transcript'))

        const session = {
          lease,
          byteSize: bytes.byteLength,
          sha256: digestSha256(bytes, 'hex'),
          format: 'zstd' as const
        }

        const { file } = yield* mine.as(mine.rpc.CreateCheckpointFile(session))

        const [row] = yield* inRuntime(
          Effect.flatMap(Db, db => db.select().from(runFileRows).where(eq(runFileRows.id, file.id)))
        )

        expect(row).toMatchObject({
          runId: mine.run.id,
          step: 'build',
          stepAttemptId: claimed.attempt.id,
          madeBy: 'agent',
          purpose: 'checkpoint',
          name: `session-${session.sha256}.zst`,
          contentType: 'application/zstd'
        })

        const program = mintProgramCredential(yield* inRuntime(stepCredentialSecret), lease)
        const programRpc = yield* rpcClient

        const refusals = [
          yield* Effect.flip(
            RpcClient.withHeaders(programRpc.CreateCheckpointFile(session), {
              authorization: `Bearer ${program}`,
              'x-kitman-runner-id': mine.runner.runnerId,
              'x-kitman-rpc-protocol': '1'
            })
          ),
          yield* Effect.flip(theirs.as(theirs.rpc.CreateCheckpointFile(session)))
        ]

        expect(refusals.map(refusal => (isRunnerRpcError(refusal) ? refusal.status : refusal._tag))).toEqual([403, 404])
      }).pipe(Effect.scoped, Effect.provide(Compression.layer)),
    30_000
  )

  it.live(
    'answers a followUp sent twice through RunHostStep once, also after its Task was completed',
    () =>
      Effect.gen(function* () {
        const runner = yield* inRuntime(ownRunner('follow-up', 'workspace'))
        const team = `${runner.workspaceId}-team`
        const source = `${runner.workspaceId}-source`

        const run = yield* inRuntime(
          Effect.gen(function* () {
            const db = yield* Db

            yield* seedTeam(db, { workspaceId: runner.workspaceId, teamId: team, key: 'FUP' })
            yield* seedTask(db, { id: source, workspaceId: runner.workspaceId, teamId: team, key: 'FUP', number: 1 })
            yield* Effect.provide(
              deployedLoop({
                workspaceId: runner.workspaceId,
                digest: digestSha256(`${runner.workspaceId}:loop`, 'hex'),
                loopSlug: 'shows',
                manifest: { id: 'shows', capabilities: ['create_tasks'], checkout: 'none' },
                bundle: 'fixture'
              }),
              kitmanDb
            )

            const admitted = yield* (yield* ProgramRunStore).admit({
              workspaceId: runner.workspaceId,
              teamId: team,
              loop: 'shows',
              input: {},
              actor: { actorType: 'human', actorId: 'user-1' },
              requestedByUserId: 'user-1'
            })

            yield* db.update(runs).set({ taskId: source }).where(eq(runs.id, admitted.id))

            return admitted
          })
        )

        const rpc = yield* rpcClient

        const { workUnit: work } = yield* RpcClient.withHeaders(
          rpc.Claim({
            runnerReplicaId: runner.replicaId,
            capacitySlot: 'slot-1',
            pool: 'io',
            idempotencyKey: `${id}-follow-up`
          }),
          { authorization: `Bearer agent:${runner.agentId}`, 'x-kitman-runner-id': runner.runnerId, ...protocol }
        )

        if (work?.kind !== 'orchestration' || work.runId !== run.id || work.program === undefined)
          return yield* new TestFailure({ message: "expected the follow-up Run's orchestration Work Unit" })

        const asProgram = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          RpcClient.withHeaders(effect, {
            authorization: `Bearer ${work.program?.credential}`,
            'x-kitman-runner-id': runner.runnerId,
            'x-kitman-rpc-protocol': '1'
          })

        const lease = {
          workUnitId: work.id,
          leaseOwnerId: work.lease.leaseOwnerId,
          runnerReplicaId: work.lease.runnerReplicaId,
          leaseId: work.lease.leaseId,
          attempt: work.lease.attempt,
          fencingToken: work.lease.fencingToken,
          capacitySlot: work.lease.capacitySlot
        }

        const request = {
          kind: 'show',
          subject: ['It shows'],
          title: 'Show: it shows',
          body: '',
          acceptanceCriteria: ['It shows']
        }

        const followUp = (step: string, kind: string) =>
          asProgram(rpc.RunHostStep({ lease, step, hostStep: 'followUp', request: { ...request, kind } }))

        const filedTasks = Effect.flatMap(Db, db =>
          db
            .select({ id: tasks.id })
            .from(tasks)
            .where(and(eq(tasks.workspaceId, runner.workspaceId), sql`${tasks.originJson} ->> 'kind' = 'follow_up'`))
        )

        const first = yield* followUp('show-0', 'show')

        expect(first).toEqual({ taskId: expect.any(String), taskKey: 'FUP-2', created: true, added: 0 })
        expect(yield* followUp('show-0', 'show')).toEqual(first)

        yield* inRuntime(
          Effect.flatMap(Db, db => db.update(tasks).set({ stateCategory: 'completed' }).where(eq(tasks.teamId, team)))
        )

        expect(yield* followUp('show-0', 'show')).toEqual(first)
        expect(yield* inRuntime(filedTasks)).toHaveLength(1)

        const refused = yield* Effect.flip(followUp('split', 'split'))

        expect(
          isRunnerRpcError(refused) && { code: refused.code, status: refused.status, refused: refusedStep(refused) }
        ).toEqual({ code: 'follow_up_kind_reserved', status: 400, refused: true })

        const invalid = yield* Effect.flip(followUp('invalid', 'Show'))

        expect(
          isRunnerRpcError(invalid) && { code: invalid.code, status: invalid.status, refused: refusedStep(invalid) }
        ).toEqual({ code: 'follow_up_kind_invalid', status: 400, refused: true })

        const unjournalable = yield* Effect.flip(followUp('show\u00000', 'show'))

        expect(
          isRunnerRpcError(unjournalable) && {
            code: unjournalable.code,
            status: unjournalable.status,
            refused: refusedStep(unjournalable)
          }
        ).toEqual({ code: 'follow_up_step_name_invalid', status: 400, refused: true })
        expect(yield* inRuntime(filedTasks)).toHaveLength(1)
      }),
    30_000
  )
  it.live(
    'reads through runFileRoom how many more Run Files the Run may keep, and refuses a lease fenced out',
    () =>
      Effect.gen(function* () {
        const mine = yield* claimedRun(`${id}-file-room`)

        const kept = yield* Effect.forEach(['one.log', 'two.log'], name =>
          Effect.gen(function* () {
            const bytes = new TextEncoder().encode(name)

            const { file, upload } = yield* mine.as(
              mine.rpc.CreateRunFile({
                lease: mine.lease,
                step: 'build',
                name,
                contentType: 'text/plain',
                byteSize: bytes.byteLength,
                sha256: digestSha256(bytes, 'hex')
              })
            )

            if (upload?.kind !== 'single') return yield* new TestFailure({ message: 'expected a single upload' })

            yield* inRuntime(
              ObjectStorage.use(objects =>
                objects.local === undefined
                  ? Effect.die('the local driver has no upload endpoint')
                  : objects.local.put({
                      token: new URL(upload.url).pathname.split('/').at(-1) ?? '',
                      contentType: 'text/plain',
                      body: new Blob([bytes])
                    })
              )
            )

            return yield* mine.as(mine.rpc.CompleteRunFile({ lease: mine.lease, fileId: file.id }))
          })
        )

        expect(kept.map(file => file.status)).toEqual(['available', 'available'])

        const fiveFiles = yield* rpcClientOf('fiveFiles')

        const room = (step: string) =>
          RpcClient.withHeaders(
            fiveFiles.RunHostStep({ lease: mine.lease, step, hostStep: 'runFileRoom', request: {} }),
            {
              authorization: `Bearer ${mine.work.program?.credential}`,
              'x-kitman-runner-id': mine.runner.runnerId,
              'x-kitman-rpc-protocol': '1'
            }
          )

        expect(yield* room('room')).toEqual({ files: 3 })

        yield* inRuntime(
          Effect.flatMap(Db, db =>
            db.update(workUnits).set({ fencingToken: 'fenced-out' }).where(eq(workUnits.id, mine.work.id))
          )
        )

        const stale = yield* Effect.flip(room('room-again'))

        expect(isRunnerRpcError(stale) && { code: stale.code, status: stale.status }).toEqual({
          code: 'stale_lease',
          status: 409
        })
      }).pipe(Effect.scoped),
    30_000
  )

  it.live(
    "refuses runFileRoom under a verification's lease, which only the Run's program reads under its own",
    () =>
      Effect.gen(function* () {
        const mine = yield* claimedRun(`${id}-file-room-verifying`, true)

        yield* inRuntime(
          Effect.gen(function* () {
            const store = yield* ProgramRunStore

            yield* store.startVerification(mine.lease, {
              step: 'verify',
              deferredName: 'verify/verify',
              revision: 'head-1'
            })
            yield* store.suspend(mine.lease)
          })
        )

        const { workUnit: verification } = yield* mine.as(
          mine.rpc.Claim({
            runnerReplicaId: mine.runner.replicaId,
            pool: 'compute',
            capacitySlot: 'slot-2',
            idempotencyKey: `${id}-file-room-verifying-claim`
          })
        )

        if (verification?.kind !== 'verification')
          return yield* new TestFailure({ message: 'expected the verification Work Unit' })

        const refusal = yield* Effect.flip(
          mine.as(
            mine.rpc.RunHostStep({
              lease: {
                workUnitId: verification.id,
                leaseOwnerId: verification.lease.leaseOwnerId,
                runnerReplicaId: verification.lease.runnerReplicaId,
                leaseId: verification.lease.leaseId,
                attempt: verification.lease.attempt,
                fencingToken: verification.lease.fencingToken,
                capacitySlot: verification.lease.capacitySlot
              },
              step: 'room',
              hostStep: 'runFileRoom',
              request: {}
            })
          )
        )

        expect(isRunnerRpcError(refusal) && { code: refusal.code, status: refusal.status }).toEqual({
          code: 'runner_call_refused',
          status: 403
        })
      }).pipe(Effect.scoped),
    30_000
  )

  it.live(
    "lets a PM Run its Mission's lead owns start the ready gate through RunHostStep, and refuses one owned by anyone else as a failed Step",
    () =>
      Effect.gen(function* () {
        const runner = yield* inRuntime(ownRunner('start-gate', 'workspace'))
        const team = `${runner.workspaceId}-team`
        const lead = runner.ownerId
        const other = `${runner.workspaceId}-other`
        const pickup = `${team}:Ready for agents`

        const pmRuns = yield* inRuntime(
          Effect.gen(function* () {
            const db = yield* Db
            const now = toDate(wallClockMillis())

            yield* db.insert(users).values({ id: other, name: 'Other', email: `${other}@example.com` })
            yield* db.insert(members).values({
              id: `${other}-member`,
              organizationId: runner.workspaceId,
              userId: other,
              role: 'member',
              createdAt: now
            })
            yield* seedTeam(db, { workspaceId: runner.workspaceId, teamId: team, key: 'GTE' })
            yield* Effect.provide(
              deployedLoop({
                workspaceId: runner.workspaceId,
                digest: digestSha256(`${runner.workspaceId}:loop`, 'hex'),
                loopSlug: 'pm-mission',
                manifest: { id: 'pm-mission', capabilities: [], checkout: 'none' },
                bundle: 'fixture'
              }),
              kitmanDb
            )

            const pmOf = (name: string, owner: string, number: number) =>
              Effect.gen(function* () {
                const missionId = `${runner.workspaceId}-mission-${name}`
                const gateTaskId = `${runner.workspaceId}-gate-${name}`

                yield* seedTask(db, {
                  id: gateTaskId,
                  workspaceId: runner.workspaceId,
                  teamId: team,
                  key: 'GTE',
                  number
                })
                yield* db
                  .insert(missions)
                  .values({ id: missionId, workspaceId: runner.workspaceId, name, status: 'active', leadId: lead })
                yield* db.update(tasks).set({ missionId }).where(eq(tasks.id, gateTaskId))

                const admitted = yield* (yield* ProgramRunStore).admit({
                  workspaceId: runner.workspaceId,
                  teamId: team,
                  loop: 'pm-mission',
                  input: { missionId },
                  actor: { actorType: 'human', actorId: owner },
                  requestedByUserId: owner
                })

                yield* db
                  .update(missions)
                  .set({ gateTaskId, gateReadyTaskId: gateTaskId, pmRunId: admitted.id })
                  .where(eq(missions.id, missionId))

                return { runId: admitted.id, missionId, gateTaskId }
              })

            return { led: yield* pmOf('led', lead, 1), unled: yield* pmOf('unled', other, 2) }
          })
        )

        const rpc = yield* rpcClient
        const works = new Map<string, NonNullable<Effect.Success<ReturnType<typeof rpc.Claim>>['workUnit']>>()

        for (let tries = 0; tries < 4 && works.size < 2; tries++) {
          const { workUnit } = yield* RpcClient.withHeaders(
            rpc.Claim({
              runnerReplicaId: runner.replicaId,
              capacitySlot: `slot-${tries}`,
              pool: 'io',
              idempotencyKey: `${id}-gate-${tries}`
            }),
            { authorization: `Bearer agent:${runner.agentId}`, 'x-kitman-runner-id': runner.runnerId, ...protocol }
          )

          if (workUnit?.kind === 'orchestration') works.set(workUnit.runId, workUnit)
        }

        const startGate = (pm: { readonly runId: string; readonly missionId: string }) =>
          Effect.gen(function* () {
            const work = works.get(pm.runId)

            if (work?.kind !== 'orchestration' || work.program === undefined)
              return yield* new TestFailure({ message: `expected the orchestration Work Unit of ${pm.runId}` })

            return yield* RpcClient.withHeaders(
              rpc.RunHostStep({
                lease: {
                  workUnitId: work.id,
                  leaseOwnerId: work.lease.leaseOwnerId,
                  runnerReplicaId: work.lease.runnerReplicaId,
                  leaseId: work.lease.leaseId,
                  attempt: work.lease.attempt,
                  fencingToken: work.lease.fencingToken,
                  capacitySlot: work.lease.capacitySlot
                },
                step: 'gate:start',
                hostStep: 'startGate',
                request: { missionId: pm.missionId }
              }),
              { authorization: `Bearer ${work.program.credential}`, 'x-kitman-runner-id': runner.runnerId, ...protocol }
            )
          })

        const stateOf = (taskId: string) =>
          inRuntime(
            Effect.flatMap(Db, db =>
              db.select({ stateId: tasks.stateId }).from(tasks).where(eq(tasks.id, taskId))
            ).pipe(Effect.map(([task]) => task?.stateId))
          )

        expect(yield* startGate(pmRuns.led)).toEqual(
          GateStarted.make({ taskId: pmRuns.led.gateTaskId, fromStateId: `${team}:Backlog`, stateId: pickup })
        )
        expect(yield* stateOf(pmRuns.led.gateTaskId)).toBe(pickup)

        const unledState = yield* stateOf(pmRuns.unled.gateTaskId)
        const refused = yield* Effect.flip(startGate(pmRuns.unled))

        expect(
          isRunnerRpcError(refused) && {
            code: refused.code,
            status: refused.status,
            message: refused.message,
            refused: refusedStep(refused)
          }
        ).toEqual({
          code: 'gate_start_not_allowed',
          status: 400,
          message:
            "Only the Mission's lead, its Vision's owner, a Workspace admin or an agent of a Run one of them owns can start its gate Task",
          refused: true
        })
        expect(yield* stateOf(pmRuns.unled.gateTaskId)).toBe(unledState)

        // The refusal as the Runner hands it to pm-mission's startReadyGate, which journals it as gate_not_started.
        const failed = yield* Effect.flip(requested('gate:start', startGate(pmRuns.unled)))

        expect({ code: failed.code, reason: failed.reason }).toEqual({
          code: 'gate_start_not_allowed',
          reason: new GateStartNotAllowed({ taskId: pmRuns.unled.gateTaskId, missionId: pmRuns.unled.missionId })
            .message
        })
        expect(yield* stateOf(pmRuns.unled.gateTaskId)).toBe(unledState)
      }),
    30_000
  )
  it.live(
    "refuses a PM's retry of a Build whose land another unsettled Build of its Task refused as a failed Step, so the PM does not retry it",
    () =>
      Effect.gen(function* () {
        const runner = yield* inRuntime(ownRunner('retry-unsettled', 'workspace'))
        const team = `${runner.workspaceId}-team`
        const taskId = `${runner.workspaceId}-task`

        const owner = {
          actor: { actorType: 'human' as const, actorId: runner.ownerId },
          requestedByUserId: runner.ownerId
        }

        const deploy = (loopSlug: string, checkout: 'none' | 'write') =>
          Effect.provide(
            deployedLoop({
              workspaceId: runner.workspaceId,
              digest: digestSha256(`${runner.workspaceId}:${loopSlug}`, 'hex'),
              loopSlug,
              manifest: { id: loopSlug, capabilities: [], checkout },
              bundle: 'fixture'
            }),
            kitmanDb
          )

        const pm = yield* inRuntime(
          Effect.gen(function* () {
            const db = yield* Db

            yield* seedTeam(db, { workspaceId: runner.workspaceId, teamId: team, key: 'RTU' })
            yield* seedTask(db, { id: taskId, workspaceId: runner.workspaceId, teamId: team, key: 'RTU', number: 1 })
            yield* deploy('pm-mission', 'none')
            yield* deploy('build', 'write')

            return yield* (yield* ProgramRunStore).admit({
              workspaceId: runner.workspaceId,
              teamId: team,
              loop: 'pm-mission',
              input: {},
              ...owner
            })
          })
        )

        const rpc = yield* rpcClient

        const { workUnit: work } = yield* RpcClient.withHeaders(
          rpc.Claim({
            runnerReplicaId: runner.replicaId,
            capacitySlot: 'slot-1',
            pool: 'io',
            idempotencyKey: `${id}-retry-unsettled`
          }),
          { authorization: `Bearer agent:${runner.agentId}`, 'x-kitman-runner-id': runner.runnerId, ...protocol }
        )

        if (work?.kind !== 'orchestration' || work.runId !== pm.id || work.program === undefined)
          return yield* new TestFailure({ message: "expected the PM Run's orchestration Work Unit" })

        const build = () =>
          inRuntime(
            Effect.flatMap(ProgramRunStore, store =>
              store.admit({ workspaceId: runner.workspaceId, teamId: team, loop: 'build', input: {}, taskId, ...owner })
            )
          )

        const first = yield* build()
        const second = yield* build()
        const unsettled = `RTU-1 already has Run ${first.id}, which has not settled; wait for it, or stop it first`

        yield* inRuntime(
          Effect.flatMap(Db, db =>
            db
              .update(runs)
              .set({ status: 'failed', failureSummary: unsettled, completedAt: toDate(wallClockMillis()) })
              .where(eq(runs.id, second.id))
          )
        )

        const retry = RpcClient.withHeaders(
          rpc.RunHostStep({
            lease: {
              workUnitId: work.id,
              leaseOwnerId: work.lease.leaseOwnerId,
              runnerReplicaId: work.lease.runnerReplicaId,
              leaseId: work.lease.leaseId,
              attempt: work.lease.attempt,
              fencingToken: work.lease.fencingToken,
              capacitySlot: work.lease.capacitySlot
            },
            step: `retry:${second.id}:1`,
            hostStep: 'retryRun',
            request: { runId: second.id, reason: 'Retried once after StepFailed in land' }
          }),
          { authorization: `Bearer ${work.program.credential}`, 'x-kitman-runner-id': runner.runnerId, ...protocol }
        )

        const refused = yield* Effect.flip(retry)

        expect(
          isRunnerRpcError(refused) && {
            code: refused.code,
            status: refused.status,
            message: refused.message,
            refused: refusedStep(refused)
          }
        ).toEqual({ code: 'task_run_unsettled', status: 423, message: unsettled, refused: true })

        // The refusal as the Runner hands it to pm-mission's followFailedBuild, which journals it as not_retried.
        const failed = yield* Effect.flip(requested(`retry:${second.id}:1`, retry))

        expect({ code: failed.code, reason: failed.reason }).toEqual({ code: 'task_run_unsettled', reason: unsettled })

        const attemptOf = (runId: string) =>
          inRuntime(
            Effect.flatMap(Db, db =>
              db.select({ status: runs.status, attempt: runs.attempt }).from(runs).where(eq(runs.id, runId))
            )
          )

        expect(yield* attemptOf(second.id)).toEqual([{ status: 'failed', attempt: 1 }])
      }),
    30_000
  )

  it.live(
    'refuses pre-7 PutQuestion calls with KitOutdated naming the published protocol-7 release (or none), and retries on the current Kit',
    () =>
      Effect.gen(function* () {
        const runner = yield* inRuntime(ownRunner('kit-outdated', 'workspace'))
        const team = `${runner.workspaceId}-team`
        const kitName = `@test/outdated-${createId()}`
        const kitId = createId()
        const oldVersionId = createId()
        const newVersionId = createId()
        const oldDigest = digestSha256(`${runner.workspaceId}:old-bundle`, 'hex')
        const newDigest = digestSha256(`${runner.workspaceId}:new-bundle`, 'hex')
        const loopSlug = 'legacy-asker'
        const now = toDate(wallClockMillis())

        const owner = {
          actor: { actorType: 'human' as const, actorId: runner.ownerId },
          requestedByUserId: runner.ownerId
        }

        const declarations = {
          loops: [
            {
              id: loopSlug,
              title: 'Legacy asker',
              input: {},
              output: {},
              agents: {},
              checkout: 'none',
              when: [],
              offers: [],
              capabilities: ['ask']
            }
          ],
          agents: {}
        }

        yield* inRuntime(
          Effect.gen(function* () {
            const db = yield* Db

            yield* seedTeam(db, { workspaceId: runner.workspaceId, teamId: team, key: 'KOD' })
            yield* db.insert(kitBundles).values([
              { digest: oldDigest, bundle: Buffer.from('old'), uploadedAt: now, referencedAt: now },
              { digest: newDigest, bundle: Buffer.from('new'), uploadedAt: now, referencedAt: now }
            ])
            yield* db.insert(kits).values({
              id: kitId,
              workspaceId: runner.workspaceId,
              name: kitName,
              layer: 'workspace',
              source: 'npm',
              createdAt: now
            })
            yield* db.insert(kitVersions).values({
              id: oldVersionId,
              kitId,
              number: 1,
              bundleDigest: oldDigest,
              declarationsJson: declarations,
              setupDigests: [],
              protocolVersion: 5,
              npmName: kitName,
              npmVersion: '1.0.0',
              clean: true,
              deployedByActorType: 'human',
              deployedByActorId: runner.ownerId,
              deployedAt: now,
              status: 'current'
            })
            yield* db.insert(kitResources).values({
              kitId,
              workspaceId: runner.workspaceId,
              installed: true,
              kind: 'loop',
              resourceId: loopSlug,
              kit: kitName
            })
          })
        )

        const admitted = yield* inRuntime(
          Effect.flatMap(ProgramRunStore, store =>
            store.admit({ workspaceId: runner.workspaceId, teamId: team, loop: loopSlug, input: {}, ...owner })
          )
        )

        const rpc = yield* rpcClient

        const { workUnit: work } = yield* RpcClient.withHeaders(
          rpc.Claim({
            runnerReplicaId: runner.replicaId,
            capacitySlot: 'slot-1',
            pool: 'io',
            idempotencyKey: `${runner.workspaceId}-kit-outdated-claim`
          }),
          { authorization: `Bearer agent:${runner.agentId}`, 'x-kitman-runner-id': runner.runnerId, ...protocol }
        )

        if (work?.kind !== 'orchestration' || work.runId !== admitted.id || work.program === undefined)
          return yield* new TestFailure({ message: "expected the Run's orchestration Work Unit" })

        const programAuth = (version: number) => ({
          authorization: `Bearer ${work.program.credential}`,
          'x-kitman-runner-id': runner.runnerId,
          [RunnerHeaders.protocolVersion]: String(version)
        })

        const legacyPayload = {
          lease: {
            workUnitId: work.id,
            leaseOwnerId: work.lease.leaseOwnerId,
            runnerReplicaId: work.lease.runnerReplicaId,
            leaseId: work.lease.leaseId,
            attempt: work.lease.attempt,
            fencingToken: work.lease.fencingToken,
            capacitySlot: work.lease.capacitySlot
          },
          step: 'confirm',
          prompt: 'Legacy prompt?',
          options: ['Yes', 'No'],
          deferredName: 'ask/confirm'
        }

        // Before any protocol-7 release is published, KitOutdated says none is published yet.
        const noRelease = yield* Effect.flip(RpcClient.withHeaders(rpc.PutQuestion(legacyPayload), programAuth(1)))

        expect(noRelease).toBeInstanceOf(RunnerRpcError)
        expect(noRelease).toMatchObject({ code: 'KitOutdated', status: 400 })
        expect(noRelease.message).toContain(kitName)
        expect(noRelease.message).toContain('protocol 5')
        expect(noRelease.message).toContain('no release')

        // Once a protocol-7 release is published, KitOutdated names it for both protocol-1 and protocol-6 callers.
        yield* inRuntime(
          Effect.flatMap(Db, db =>
            db.insert(npmKitVersions).values({
              name: kitName,
              version: '2.1.0',
              bundleDigest: newDigest,
              declarationsJson: declarations,
              setupDigests: [],
              protocolVersion: RunnerRpcProtocolVersion,
              storedAt: now
            })
          )
        )

        for (const legacyProtocol of [1, 6]) {
          const withRelease = yield* Effect.flip(
            RpcClient.withHeaders(rpc.PutQuestion(legacyPayload), programAuth(legacyProtocol))
          )

          expect(withRelease).toBeInstanceOf(RunnerRpcError)
          expect(withRelease).toMatchObject({
            code: 'KitOutdated',
            status: 400
          })
          expect(withRelease.message).toContain(kitName)
          expect(withRelease.message).toContain('protocol 5')
          expect(withRelease.message).toContain('2.1.0')
          expect(refusedStep(withRelease)).toBe(true)
        }

        // Upgrade the Kit to protocol 7 and mark the Run as failed with KitOutdated.
        yield* inRuntime(
          Effect.gen(function* () {
            const db = yield* Db

            yield* db.update(kitVersions).set({ status: 'superseded' }).where(eq(kitVersions.id, oldVersionId))
            yield* db.insert(kitVersions).values({
              id: newVersionId,
              kitId,
              number: 2,
              bundleDigest: newDigest,
              declarationsJson: declarations,
              setupDigests: [],
              protocolVersion: RunnerRpcProtocolVersion,
              npmName: kitName,
              npmVersion: '2.1.0',
              clean: true,
              deployedByActorType: 'human',
              deployedByActorId: runner.ownerId,
              deployedAt: now,
              status: 'current'
            })
            yield* db.insert(runJournalActivities).values({
              runId: admitted.id,
              name: 'ask/confirm',
              attempt: 1,
              exitJson: journalFailure(
                JournalStepFailed.make({ step: 'confirm', reason: 'outdated', code: 'KitOutdated' })
              )
            })
            yield* db
              .update(runs)
              .set({
                status: 'failed',
                failureSummary: 'StepFailed: Step "confirm" failed: outdated',
                completedAt: now
              })
              .where(eq(runs.id, admitted.id))
            yield* db.update(workUnits).set({ status: 'failed', settledAt: now }).where(eq(workUnits.id, work.id))

            // Retrying a KitOutdated Run switches to the Kit's current version and clears the cached failure.
            yield* db
              .transaction(tx => resumeIn(tx, admitted.id))
              .pipe(Effect.provideService(Notifications, silentNotifications))
          })
        )

        const [retriedRun] = yield* inRuntime(
          Effect.flatMap(Db, db => db.select().from(runs).where(eq(runs.id, admitted.id)))
        )

        expect(retriedRun?.kitVersionId).toBe(newVersionId)
        expect(retriedRun?.kitBundleDigest).toBe(newDigest)
        expect(retriedRun?.attempt).toBe(2)

        const remainingActivities = yield* inRuntime(
          Effect.flatMap(Db, db =>
            db.select().from(runJournalActivities).where(eq(runJournalActivities.runId, admitted.id))
          )
        )

        expect(remainingActivities).toEqual([])

        // A retry for any other failure keeps the pinned Kit version and digest.
        const otherRun = yield* inRuntime(
          Effect.flatMap(ProgramRunStore, store =>
            store.admit({ workspaceId: runner.workspaceId, teamId: team, loop: loopSlug, input: {}, ...owner })
          )
        )

        yield* inRuntime(
          Effect.gen(function* () {
            const db = yield* Db

            yield* db
              .update(runs)
              .set({
                kitVersionId: oldVersionId,
                kitBundleDigest: oldDigest,
                status: 'failed',
                failureSummary: 'Error: transient boom',
                completedAt: now
              })
              .where(eq(runs.id, otherRun.id))
            yield* db
              .update(workUnits)
              .set({ status: 'failed', settledAt: now })
              .where(eq(workUnits.runId, otherRun.id))

            yield* db
              .transaction(tx => resumeIn(tx, otherRun.id))
              .pipe(Effect.provideService(Notifications, silentNotifications))
          })
        )

        const [otherRetried] = yield* inRuntime(
          Effect.flatMap(Db, db => db.select().from(runs).where(eq(runs.id, otherRun.id)))
        )

        expect(otherRetried?.kitVersionId).toBe(oldVersionId)
        expect(otherRetried?.kitBundleDigest).toBe(oldDigest)
      }),
    30_000
  )

  it.live(
    'migration 20261231165954 closes open legacy PutQuestion rows as withdrawn and records question.settled',
    () =>
      Effect.gen(function* () {
        const runner = yield* inRuntime(ownRunner('legacy-q-mig', 'workspace'))
        const team = `${runner.workspaceId}-team`
        const now = toDate(wallClockMillis())
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path

        const rebasedSql = yield* fs.readFileString(
          path.resolve('packages/db/drizzle/20270102072427_push_subscription_decisions/migration.sql')
        )

        const migrationSql = rebasedSql
          .split('--> statement-breakpoint')
          .find(statement =>
            statement.includes('Close every open Question that a pre-protocol-7 bundle opened through PutQuestion')
          )

        if (migrationSql === undefined)
          return yield* Effect.die(
            new Error('Could not find close_legacy_put_questions statement in push_subscription_decisions migration')
          )

        const deploy = (loopSlug: string) =>
          Effect.provide(
            deployedLoop({
              workspaceId: runner.workspaceId,
              digest: digestSha256(`${runner.workspaceId}:${loopSlug}`, 'hex'),
              loopSlug,
              manifest: { id: loopSlug, capabilities: ['ask'], checkout: 'none' },
              bundle: 'fixture'
            }),
            kitmanDb
          )

        const admitted = yield* inRuntime(
          Effect.gen(function* () {
            const db = yield* Db

            yield* seedTeam(db, { workspaceId: runner.workspaceId, teamId: team, key: 'LQM' })
            yield* deploy('mig-loop')

            return yield* (yield* ProgramRunStore).admit({
              workspaceId: runner.workspaceId,
              teamId: team,
              loop: 'mig-loop',
              input: {},
              actor: { actorType: 'human' as const, actorId: runner.ownerId },
              requestedByUserId: runner.ownerId
            })
          })
        )

        const legacyId = createId()
        const legacyPmId = createId()
        const decisionId = createId()
        const networkHostId = createId()
        const refusedPushId = createId()
        const feedbackConfirmId = createId()
        const stepAttemptId = createId()
        const agentAskedId = createId()

        const base = {
          workspaceId: runner.workspaceId,
          teamId: team,
          runId: admitted.id,
          stepKey: 'ask-step',
          prompt: 'Prompt?',
          responderPolicyJson: { eligibleMemberIds: [runner.ownerId], allowWorkspaceAdmins: true },
          createdAt: now,
          updatedAt: now
        }

        yield* inRuntime(
          Effect.gen(function* () {
            const db = yield* Db

            yield* db.insert(stepAttempts).values({
              id: stepAttemptId,
              workspaceId: runner.workspaceId,
              teamId: team,
              runId: admitted.id,
              stepKey: 'agent-step',
              sequence: 1,
              required: true,
              attempt: 1,
              // SAFETY: a program Step's attempt; nothing here reads its manifest.
              inputManifestJson: {} as never,
              // SAFETY: nor its execution.
              executionJson: {} as never,
              status: 'waiting',
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(questions).values([
              {
                ...base,
                id: legacyId,
                waitId: `${admitted.id}:ask/legacy`,
                deferredName: 'ask/legacy',
                options: ['Yes', 'No'],
                contract: 'legacy'
              },
              {
                ...base,
                id: legacyPmId,
                waitId: `${admitted.id}:ask/legacy-pm`,
                deferredName: 'ask/legacy-pm',
                options: ['Yes', 'No'],
                contract: 'legacy',
                pmTurn: 'open',
                pmTurnLevel: 'mission'
              },
              {
                ...base,
                id: decisionId,
                waitId: `${admitted.id}:ask/decision`,
                deferredName: 'ask/decision',
                contract: 'decision',
                decisionOptionsJson: [{ id: 'yes', label: 'Yes', consequence: 'Does it.' }],
                decisionRecommendationJson: { option: 'yes', why: 'Good.' }
              },
              {
                ...base,
                id: networkHostId,
                waitId: `${admitted.id}:net`,
                deferredName: 'network/example.com',
                networkHost: 'example.com',
                contract: 'legacy'
              },
              {
                ...base,
                id: refusedPushId,
                waitId: `${admitted.id}:push`,
                deferredName: 'push/refused',
                refusedPush: 'working',
                contract: 'legacy'
              },
              {
                ...base,
                id: feedbackConfirmId,
                waitId: `${admitted.id}:fb`,
                deferredName: 'feedback/confirm',
                confirmsFeedbackDraftId: 'draft-1',
                contract: 'legacy'
              },
              {
                ...base,
                id: agentAskedId,
                waitId: `${admitted.id}:agent`,
                stepAttemptId,
                contract: 'legacy'
              }
            ])

            yield* db.execute(sql.raw(migrationSql))
          })
        )

        const rows = yield* inRuntime(
          Effect.flatMap(Db, db =>
            db
              .select({
                id: questions.id,
                status: questions.status,
                closedBecause: questions.closedBecause,
                pmTurn: questions.pmTurn
              })
              .from(questions)
              .where(eq(questions.runId, admitted.id))
          )
        )

        const byId = new Map(rows.map(row => [row.id, row]))

        expect(byId.get(legacyId)).toMatchObject({ status: 'no_longer_needed', closedBecause: 'withdrawn' })
        expect(byId.get(legacyPmId)).toMatchObject({
          status: 'no_longer_needed',
          closedBecause: 'withdrawn',
          pmTurn: 'ended'
        })
        expect(byId.get(decisionId)?.status).toBe('open')
        expect(byId.get(networkHostId)?.status).toBe('open')
        expect(byId.get(refusedPushId)?.status).toBe('open')
        expect(byId.get(feedbackConfirmId)?.status).toBe('open')
        expect(byId.get(agentAskedId)?.status).toBe('open')

        const settledEvents = yield* inRuntime(
          Effect.flatMap(Db, db =>
            db
              .select()
              .from(events)
              .where(and(eq(events.workspaceId, runner.workspaceId), eq(events.eventType, 'question.settled')))
          )
        )

        expect(settledEvents).toHaveLength(2)
        expect(settledEvents.map(event => event.id).toSorted()).toEqual(
          [`question.settled:${admitted.id}:${legacyId}`, `question.settled:${admitted.id}:${legacyPmId}`].toSorted()
        )
        expect(settledEvents.every(event => toJsonObject(event.payloadJson)?.closedBecause === 'withdrawn')).toBe(true)

        const dispatches = yield* inRuntime(
          Effect.flatMap(Db, db =>
            db
              .select()
              .from(eventDispatches)
              .where(
                inArray(
                  eventDispatches.eventId,
                  settledEvents.map(event => event.id)
                )
              )
          )
        )

        expect(dispatches).toHaveLength(2)
        expect(dispatches.every(dispatch => dispatch.queuedAt !== null && dispatch.dispatchedAt === null)).toBe(true)
      }).pipe(Effect.provide(BunServices.layer)),
    30_000
  )
})
