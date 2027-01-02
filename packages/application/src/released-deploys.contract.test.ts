import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, type CommandResult } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  organizations,
  releases,
  repoBindings,
  runnerReplicas,
  runners,
  runs,
  runVerifications,
  teams
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { approveUnchangedDeployFiles, UnchangedDeployFiles } from './deploy-approvals.test-support'
import { deployedLoop } from './deployed-loop.test-support'
import { setInputDefault } from './input-defaults'
import { ProgramRunStore, ProgramRunStoreLive, type ProgramLease, type VerificationClaim } from './program-run.store'
import { RunOperations, RunOperationsLive } from './run-operations'
import { SecretStore } from './secret.store'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `released-deploys-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const runnerId = `${id}-runner`

const replicaId = `${id}-replica`

const repoBindingId = `${id}-repo`

const otherRepoBindingId = `${id}-other-repo`

const loop = `${id}-deployer`

const person = 'user-1'

/** A Deploy Target that names the Runner, and one that names none. */
const [named, unnamed] = ['fleet', 'staging'] as const

const commits = { 'v1.1.0': '1'.repeat(40), 'v1.2.0': '2'.repeat(40), 'v1.3.0': '3'.repeat(40) } as const

const v = (tag: keyof typeof commits) => ({ tag, revision: commits[tag] })

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const times = { createdAt: now, updatedAt: now }

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db.insert(teams).values({ id: teamId, organizationId: workspaceId, name: teamId, ...times })

  for (const [bindingId, name] of [
    [repoBindingId, 'platform'],
    [otherRepoBindingId, 'other']
  ] as const)
    yield* db.insert(repoBindings).values({
      id: bindingId,
      workspaceId,
      teamId,
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: id,
      name,
      defaultTargetBranch: 'main',
      deployTargetRunnersJson: { [named]: [runnerId] },
      ...times
    })

  for (const target of [named, unnamed]) yield* approveUnchangedDeployFiles({ workspaceId, repoBindingId, target })

  const releasing = (bindingId: string, tag: string, revision: string | null) =>
    db.insert(releases).values({
      id: `release-${createId()}`,
      workspaceId,
      teamId,
      repoBindingId: bindingId,
      tag,
      version: tag.slice(1),
      prerelease: false,
      revision,
      source: 'forge',
      publishedAt: now,
      ...times
    })

  for (const [tag, revision] of Object.entries(commits)) yield* releasing(repoBindingId, tag, revision)
  yield* releasing(repoBindingId, 'v1.4.0', null)
  yield* releasing(otherRepoBindingId, 'v2.0.0', '4'.repeat(40))

  yield* db.insert(agentHosts).values({ id: `${id}-host`, ...times })
  yield* db.insert(agents).values({
    id: `${id}-agent`,
    name: 'runner',
    hostId: `${id}-host`,
    mode: 'autonomous',
    publicKey: '{}',
    metadata: encodeJsonStringSync({ workspaceId, runnerId }),
    ...times
  })
  yield* db.insert(runners).values({
    id: runnerId,
    workspaceId,
    agentIdentityId: `${id}-agent`,
    scopeKind: 'workspace',
    teamAccessMode: 'all',
    name: 'fleet-eu',
    status: 'active',
    capabilitiesJson: {
      harnesses: [],
      configWriters: [],
      sandboxBackends: [],
      deliveryTools: [],
      bun: { available: true },
      secretProviderTypes: [],
      resourceLimits: {}
    },
    lastHeartbeatAt: now,
    ...times
  })
  yield* db.insert(runnerReplicas).values({
    id: replicaId,
    workspaceId,
    runnerId,
    name: replicaId,
    status: 'active',
    healthStatus: 'healthy',
    drainState: 'accepting',
    capacityJson: {},
    lastHeartbeatAt: now,
    ...times
  })
  yield* deployedLoop({
    workspaceId,
    digest: digestSha256(loop, 'hex'),
    loopSlug: loop,
    manifest: {
      id: loop,
      capabilities: ['run_command', 'publish_release', 'call'],
      checkout: 'read',
      input: {
        type: 'object',
        properties: { repoBindingId: { type: 'string' }, scriptTag: { type: 'string' } }
      },
      offers: [{ id: 'again', title: 'Deploy again', loop }]
    },
    bundle: 'deployer'
  })
})

contract('a deploy to a target that names Runners', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

  // SAFETY: test double; the stores here read only the Run's redactor.
  const secretStore = Layer.succeed(SecretStore, {
    redactor: () => Effect.succeed(<A>(value: A) => value),
    redactorIn: () => Effect.succeed(<A>(value: A) => value)
  } as never)

  const runtime = ManagedRuntime.make(
    Layer.provideMerge(
      RunOperationsLive,
      Layer.provideMerge(
        ProgramRunStoreLive,
        Layer.mergeAll(
          Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client)),
          secretStore,
          UnchangedDeployFiles
        )
      )
    )
  )

  const run = <A, E>(effect: Effect.Effect<A, E, ProgramRunStore | RunOperations | KitmanDb>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const withStore = <A, E>(work: (store: ProgramRunStore['Service']) => Effect.Effect<A, E>) =>
    run(Effect.flatMap(ProgramRunStore, work))

  const withDb = <A, E>(work: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => run(Effect.flatMap(KitmanDb, work))

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => runtime.dispose())

  type Actor = { readonly actorType: 'human' | 'delegated_agent' | 'agent'; readonly actorId: string }

  const human: Actor = { actorType: 'human', actorId: person }

  const admit = (input: JsonObject = {}, actor = human) =>
    Effect.map(
      withStore(store =>
        store.admit({
          workspaceId,
          teamId,
          loop,
          input: { repoBindingId, ...input },
          actor,
          requestedByUserId: person
        })
      ),
      admitted => admitted.id
    )

  /** The Run's program under a lease of its own. */
  const programOf = (runId: string) =>
    withStore(store =>
      Effect.gen(function* () {
        for (let tries = 0; tries < 20; tries++) {
          const claimed = yield* store.claimOrchestration({
            workspaceId,
            teamIds: [teamId],
            runnerId,
            runnerReplicaId: replicaId,
            capacitySlot: 'slot-1',
            idempotencyKey: createId(),
            leaseDurationSeconds: 60
          })

          if (claimed === undefined) break
          const lease: ProgramLease = { workUnitId: claimed.id, ...claimed.lease }

          if (claimed.runId === runId) return lease
          yield* store.suspend(lease)
        }

        return yield* Effect.die(`no orchestration for ${runId}`)
      })
    )

  const launch = (
    lease: ProgramLease,
    { tag = 'v1.1.0', target = named }: { readonly tag?: string; readonly target?: string } = {}
  ) =>
    withStore(store =>
      store.startVerification(lease, {
        step: 'deploy',
        deferredName: 'command/deploy',
        command: { run: 'deploy', args: [tag, 'v1.0.0'], env: { KITMAN_DEPLOY_TARGET: target } }
      })
    )

  const claimDeploy = (deployOnly = true) =>
    withStore(store =>
      Effect.andThen(
        deployOnly ? store.readDeployFiles({ workspaceId, runnerId }) : Effect.void,
        store.claimVerification({
          workspaceId,
          teamIds: [teamId],
          runnerId,
          runnerReplicaId: replicaId,
          capacitySlot: deployOnly ? 'deploy-1' : 'slot-2',
          pool: deployOnly ? 'io' : 'compute',
          idempotencyKey: createId(),
          deploys: true,
          runsCommands: true,
          readsProfiles: true,
          ...(deployOnly ? { deployOnly } : { personalOwnerUserId: person })
        })
      )
    )

  const settle = (
    claimed: VerificationClaim | undefined,
    outcome: Parameters<ProgramRunStore['Service']['completeVerification']>[1]
  ) =>
    claimed === undefined
      ? Effect.die('the deploy was not offered')
      : withStore(store =>
          store.completeVerification(
            {
              workUnitId: claimed.verification.id,
              leaseOwnerId: runnerId,
              runnerReplicaId: replicaId,
              leaseId: claimed.unit.leaseId ?? '',
              attempt: claimed.verification.attempt,
              fencingToken: claimed.unit.fencingToken ?? '',
              capacitySlot: claimed.unit.capacitySlot ?? ''
            },
            outcome
          )
        )

  const complete = (claimed: VerificationClaim | undefined, commanded: CommandResult) =>
    settle(claimed, {
      status: 'completed',
      evidence: { head: { revision: 'a'.repeat(40), tree: 'b'.repeat(40), checks: [] }, commanded }
    })

  const exited: CommandResult = { status: 'exited', exitCode: 0, lastLine: '', outputTail: '', durationMs: 1 }

  const record = (lease: ProgramLease, target: string, tag = 'v1.1.0') =>
    withStore(store => store.recordDeploy(lease, { step: 'record', target, tag, status: 'deployed' }))

  /** Why the Run's deploy was refused; undefined while it waits for a Runner. */
  const refusalOf = (runId: string) =>
    Effect.map(
      withDb(db =>
        db
          .select({ status: runVerifications.status, reason: runVerifications.failureSummary })
          .from(runVerifications)
          .where(and(eq(runVerifications.runId, runId), eq(runVerifications.step, 'deploy')))
      ),
      ([deploy]) => (deploy?.status === 'failed' ? deploy.reason : undefined)
    )

  const setDefault = (values: JsonObject) =>
    withDb(db =>
      db.transaction(tx =>
        setInputDefault(tx, {
          workspaceId,
          teamId: undefined,
          projectId: undefined,
          loop,
          values,
          off: false,
          userId: person
        })
      )
    )

  const refused = (input: JsonObject, deploy?: Parameters<typeof launch>[1], actor?: Actor) =>
    Effect.gen(function* () {
      const runId = yield* admit(input, actor)
      yield* launch(yield* programOf(runId), deploy)
      const reason = yield* refusalOf(runId)

      expect(yield* claimDeploy()).toBeUndefined()

      return reason
    })

  it.live('runs the script of the tag it deploys, at the commit of its Release, and records so', () =>
    Effect.gen(function* () {
      const lease = yield* programOf(yield* admit())
      yield* launch(lease)
      const claimed = yield* claimDeploy()

      expect(claimed?.verification.releasedJson).toEqual({ deployed: v('v1.1.0'), script: v('v1.1.0') })
      yield* complete(claimed, exited)
      expect(yield* record(lease, named)).toMatchObject({ tag: 'v1.1.0', scriptTag: 'v1.1.0' })
    })
  )

  it.live('runs the script of the newer released tag a person chose, and records which', () =>
    Effect.gen(function* () {
      const lease = yield* programOf(yield* admit({ scriptTag: 'v1.2.0' }))
      yield* launch(lease)
      const claimed = yield* claimDeploy()

      expect(claimed?.verification).toMatchObject({
        commandJson: { args: ['v1.1.0', 'v1.0.0'] },
        releasedJson: { deployed: v('v1.1.0'), script: v('v1.2.0') }
      })
      yield* complete(claimed, exited)
      expect(yield* record(lease, named)).toMatchObject({ tag: 'v1.1.0', scriptTag: 'v1.2.0' })
    })
  )

  it.live('records no script tag where the tag gives no deploy command, so another tool deployed it', () =>
    Effect.gen(function* () {
      const lease = yield* programOf(yield* admit())
      yield* launch(lease)
      yield* complete(yield* claimDeploy(), { status: 'missing' })
      expect(yield* record(lease, named)).not.toHaveProperty('scriptTag')
    })
  )

  it.live('records no script tag where the Runner refused the deploy, so no script ran', () =>
    Effect.gen(function* () {
      const lease = yield* programOf(yield* admit())
      yield* launch(lease)
      yield* settle(yield* claimDeploy(), {
        status: 'failed',
        failureClass: 'DeployRefused',
        failureSummary: 'v1.1.0 was moved since its Release'
      })
      expect(yield* record(lease, named)).not.toHaveProperty('scriptTag')
    })
  )

  it.live('refuses a script tag no person chose', () =>
    Effect.gen(function* () {
      const byAgent = /^Only a person may choose the tag that supplies the deploy script.*v1\.2\.0/u

      for (const actorType of ['agent', 'delegated_agent'] as const)
        expect(yield* refused({ scriptTag: 'v1.2.0' }, {}, { actorType, actorId: 'agent-1' })).toMatch(byAgent)

      const parent = yield* programOf(yield* admit())

      const { runId } = yield* withStore(store =>
        store.admitChild(parent, {
          step: 'child',
          loop,
          input: { repoBindingId, scriptTag: 'v1.2.0' },
          deferredName: 'call/child'
        })
      )

      yield* launch(yield* programOf(runId))
      expect(yield* refusalOf(runId)).toMatch(byAgent)
    })
  )

  it.live('takes a script tag again when a person runs again a Run a person gave it, never one an agent gave it', () =>
    Effect.gen(function* () {
      const again = (actor: Actor) =>
        Effect.gen(function* () {
          const first = yield* admit({ scriptTag: 'v1.2.0' }, actor)
          yield* withDb(db => db.update(runs).set({ status: 'completed' }).where(eq(runs.id, first)))

          const { run: rerun } = yield* run(
            Effect.flatMap(RunOperations, operations =>
              operations.action({ runId: first, actionId: 'again', actor: human, requestedByUserId: person })
            )
          )

          yield* launch(yield* programOf(rerun.id))

          return yield* refusalOf(rerun.id)
        })

      expect(yield* again({ actorType: 'agent', actorId: 'agent-1' })).toMatch(/^Only a person may choose/u)
      expect(yield* again(human)).toBeUndefined()
      yield* complete(yield* claimDeploy(), exited)
    })
  )

  it.live('refuses a script tag a person’s start carries on from a Run no person gave it', () =>
    Effect.gen(function* () {
      const started = yield* run(
        Effect.flatMap(RunOperations, operations =>
          operations.start({
            workspaceId,
            teamId,
            loop,
            input: { repoBindingId, scriptTag: 'v1.2.0' },
            inputNotTheirs: true,
            actor: human,
            requestedByUserId: person,
            authorize: () => Effect.void
          })
        )
      )

      yield* launch(yield* programOf(started.run.id))
      expect(yield* refusalOf(started.run.id)).toMatch(/^Only a person may choose/u)
    })
  )

  it.live('refuses a script tag that is no Release of the repository, or is older', () =>
    Effect.gen(function* () {
      expect(yield* refused({ scriptTag: 'v9.9.9' })).toMatch(/v9\.9\.9 .*no Release of it in this repository/u)
      expect(yield* refused({ scriptTag: 'v2.0.0' })).toMatch(/v2\.0\.0 .*no Release of it in this repository/u)
      expect(yield* refused({ scriptTag: 'v1.1.0' }, { tag: 'v1.2.0' })).toMatch(/v1\.1\.0 .*older than v1\.2\.0/u)
    })
  )

  it.live('refuses a tag Kitman did not release, or whose commit it does not know', () =>
    Effect.gen(function* () {
      expect(yield* refused({}, { tag: 'main' })).toMatch(/no Release of main in this repository/u)
      expect(yield* refused({}, { tag: 'v1.4.0' })).toMatch(/which commit v1\.4\.0 was released at/u)
      expect(yield* refused({ scriptTag: 'v1.4.0' })).toMatch(/which commit v1\.4\.0 was released at/u)
    })
  )

  it.live('leaves a target that names no Runners to the base branch, and refuses it a script tag', () =>
    Effect.gen(function* () {
      const lease = yield* programOf(yield* admit())
      yield* launch(lease, { tag: 'main', target: unnamed })
      const claimed = yield* claimDeploy(false)

      expect(claimed?.verification.releasedJson).toBeNull()
      yield* complete(claimed, exited)
      expect(yield* record(lease, unnamed, 'main')).not.toHaveProperty('scriptTag')

      expect(yield* refused({ scriptTag: 'v1.2.0' }, { target: unnamed })).toMatch(
        /only for a Deploy Target that names Runners/u
      )
    })
  )

  it.live('is held to its target as it is when a Runner claims it, not as it was when it started', () =>
    Effect.gen(function* () {
      const naming = (target: string) =>
        withDb(db =>
          db
            .update(repoBindings)
            .set({ deployTargetRunnersJson: { [target]: [runnerId] } })
            .where(eq(repoBindings.id, repoBindingId))
        )

      const released = yield* admit()
      yield* launch(yield* programOf(released), { target: unnamed })
      yield* naming(unnamed)
      const claimed = yield* claimDeploy()

      expect(claimed?.verification.releasedJson).toEqual({ deployed: v('v1.1.0'), script: v('v1.1.0') })
      yield* complete(claimed, exited)
      yield* naming(named)

      const unreleased = yield* admit()
      yield* launch(yield* programOf(unreleased), { tag: 'main', target: unnamed })
      yield* naming(unnamed)
      expect(yield* claimDeploy()).toBeUndefined()
      expect(yield* refusalOf(unreleased)).toMatch(/no Release of main/u)
      yield* naming(named)
    })
  )

  it.live('refuses a script tag an Input Default gives, which no one chose for this Run', () =>
    Effect.gen(function* () {
      yield* setDefault({ scriptTag: 'v1.2.0' })
      expect(yield* refused({})).toMatch(/^Only a person may choose/u)
      yield* setDefault({})
    })
  )
})
