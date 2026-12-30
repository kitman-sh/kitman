import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { type CommandResult, createId, type DeployStatus, type Event } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  changeRequests,
  changeRequestTasks,
  deploys,
  members,
  missionDeliveryGrantActs,
  missionDeliveryGrants,
  missions,
  organizations,
  questions,
  releaseCommits,
  releases,
  repoBindings,
  runJournalDeferreds,
  runnerReplicas,
  runners,
  runs,
  runVerifications,
  tasks,
  teamDeliverySettings,
  users,
  workUnits
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import type { Notifications } from '@kitman/tasks/application'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { recordDeployOfEventIn } from './deploy-records'
import { deployedLoop } from './deployed-loop.test-support'
import { MissionReleases, MissionReleasesLive } from './mission-delivery'
import { ProgramRunStore, ProgramRunStoreLive, type ProgramLease, type VerificationClaim } from './program-run.store'
import { releaseFinishedIn } from './release-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `mission-grant-deploy-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const gatedTeam = `${id}-gated`

/** In full auto, with releases a person starts. */
const autoTeam = `${id}-auto`

/** In full auto, with releases that wait for nobody. */
const flowingTeam = `${id}-flowing`

const person = `${id}-person`

const runnerId = `${id}-runner`

const replicaId = `${id}-replica`

const sha = (seed: string) => digestSha256(`${id}:${seed}`, 'hex').slice(0, 40)

const ago = (minutes: number) => toDate(wallClockMillis() - minutes * 60_000)

const releaseManifest = {
  id: 'release',
  title: 'Release',
  capabilities: ['ask', 'publish_release'],
  checkout: 'none',
  input: {
    type: 'object',
    properties: {
      repoBindingId: { type: 'string' },
      releaseScope: { type: 'object' },
      closesMission: { type: 'boolean' },
      continues: { type: 'object' },
      deployTarget: { type: 'string' }
    }
  },
  output: { type: 'object' },
  when: [
    {
      name: 'release-due',
      event: 'release.due',
      input: { closesMission: 'closesMission', releaseScope: 'releaseScope', repoBindingId: 'repoBindingId' }
    }
  ]
}

const deployManifest = {
  id: 'deploy',
  title: 'Deploy',
  capabilities: ['ask', 'verify', 'run_command', 'publish_release'],
  checkout: 'read',
  input: {
    type: 'object',
    properties: {
      repoBindingId: { type: 'string' },
      tag: { type: 'string' },
      target: { type: 'string' },
      promote: { type: 'boolean' },
      rollback: { type: 'boolean' }
    }
  },
  output: { type: 'object' }
}

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const times = { createdAt: now, updatedAt: now }

  yield* db.insert(organizations).values({ id: workspaceId, name: id, slug: workspaceId, createdAt: now })
  yield* db.insert(users).values({ id: person, name: 'Ada', email: `${person}@example.com` })
  yield* db
    .insert(members)
    .values({ id: `${person}-member`, organizationId: workspaceId, userId: person, createdAt: now })

  for (const [teamId, key, delivery, releaseTrigger] of [
    [gatedTeam, 'GAT', 'gated', null],
    [autoTeam, 'AUT', 'auto', 'manual'],
    [flowingTeam, 'FLO', 'auto', 'merge']
  ] as const) {
    yield* seedTeam(db, { workspaceId, teamId, key })
    yield* db
      .insert(teamDeliverySettings)
      .values({ teamId, workspaceId, delivery, releaseTrigger })
      .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { delivery, releaseTrigger } })
  }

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
    name: 'fleet',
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

  for (const manifest of [releaseManifest, deployManifest])
    yield* deployedLoop({
      workspaceId,
      digest: digestSha256(`${id}:${manifest.id}`, 'hex'),
      loopSlug: manifest.id,
      manifest,
      bundle: manifest.id
    })
})

contract('deploys under a Mission delivery grant', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))

  const runtime = ManagedRuntime.make(
    Layer.provideMerge(MissionReleasesLive, Layer.provideMerge(ProgramRunStoreLive, database))
  )

  const run = <A, E>(effect: Effect.Effect<A, E, ProgramRunStore | MissionReleases | KitmanDb | Notifications>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const inDb = <A, E>(use: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => run(Effect.flatMap(KitmanDb, use))

  const inStore = <A, E>(use: (store: ProgramRunStore['Service']) => Effect.Effect<A, E>) =>
    run(Effect.flatMap(ProgramRunStore, use))

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => runtime.dispose())

  const repositoryOf = (deployTargetsJson: string[] = []) =>
    Effect.gen(function* () {
      const repoBindingId = createId()

      yield* inDb(db =>
        db.insert(repoBindings).values({
          id: repoBindingId,
          workspaceId,
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: id,
          name: repoBindingId,
          defaultTargetBranch: 'main',
          deployTargetsJson
        })
      )

      return repoBindingId
    })

  const missionOf = Effect.gen(function* () {
    const missionId = createId()

    yield* inDb(db =>
      db
        .insert(missions)
        .values({ id: missionId, workspaceId, name: missionId, status: 'active', releaseTrigger: 'manual' })
    )

    return missionId
  })

  const grantOf = (missionId: string, values: Partial<typeof missionDeliveryGrants.$inferInsert> = {}) =>
    Effect.gen(function* () {
      const grantId = createId()

      yield* inDb(db =>
        db.insert(missionDeliveryGrants).values({
          id: grantId,
          workspaceId,
          missionId,
          ceiling: 'deploy',
          deployTargetsJson: ['production'],
          grantedByUserId: person,
          grantedAt: ago(1),
          ...values
        })
      )

      return grantId
    })

  let numbered = 0

  const taskOf = (missionId: string, teamId = gatedTeam) =>
    Effect.gen(function* () {
      const taskId = createId()
      const number = ++numbered
      const key = teamId === gatedTeam ? 'GAT' : 'AUT'

      yield* inDb(db =>
        Effect.gen(function* () {
          yield* seedTask(db, {
            id: taskId,
            workspaceId,
            teamId,
            key,
            number,
            title: `${key}-${number}`,
            state: 'Done'
          })
          yield* db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))
        })
      )

      return taskId
    })

  /** Merges a ChangeRequest, with a Task of the Mission when it is given. */
  const merged = (
    repoBindingId: string,
    {
      revision,
      missionId,
      source = 'feature/work',
      target = 'main',
      minutesAgo = 30,
      teamId = gatedTeam
    }: {
      readonly revision: string
      readonly missionId?: string
      readonly source?: string
      readonly target?: string
      readonly minutesAgo?: number
      readonly teamId?: string
    }
  ) =>
    Effect.gen(function* () {
      const changeRequestId = createId()
      const number = String(++numbered)
      const taskId = missionId === undefined ? undefined : yield* taskOf(missionId, teamId)

      yield* inDb(db =>
        Effect.gen(function* () {
          yield* db.insert(changeRequests).values({
            id: changeRequestId,
            workspaceId,
            teamId,
            repoBindingId,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: id,
            repositoryName: repoBindingId,
            providerRepositoryId: repoBindingId,
            url: `https://gitlab.com/acme/platform/-/merge_requests/${number}`,
            externalId: number,
            title: source,
            sourceBranch: source,
            targetBranch: target,
            status: 'merged',
            mergeRevision: revision,
            mergedAt: ago(minutesAgo),
            lastObservedAt: ago(minutesAgo),
            createdByActorType: 'agent',
            createdByActorId: 'run:build'
          })

          if (taskId !== undefined)
            yield* db.insert(changeRequestTasks).values({
              changeRequestId,
              taskId,
              workspaceId,
              linkedByActorType: 'agent',
              linkedByActorId: 'run:build'
            })
        })
      )
    })

  const runRow = (runId: string) =>
    Effect.map(
      inDb(db => db.select().from(runs).where(eq(runs.id, runId))),
      ([row]) => {
        if (row === undefined) throw new Error(`No Run ${runId}`)

        return row
      }
    )

  const changeRun = (runId: string, values: Partial<typeof runs.$inferInsert>) =>
    inDb(db => db.update(runs).set(values).where(eq(runs.id, runId)))

  const leaseOf = (runId: string, teamId: string) =>
    inStore(store =>
      Effect.gen(function* () {
        for (let tries = 0; tries < 20; tries++) {
          const work = yield* store.claimOrchestration({
            workspaceId,
            teamIds: [teamId],
            runnerId,
            runnerReplicaId: replicaId,
            capacitySlot: createId(),
            idempotencyKey: createId(),
            leaseDurationSeconds: 60
          })

          if (work === undefined) break
          const lease: ProgramLease = { workUnitId: work.id, ...work.lease }

          if (work.runId === runId) return lease
          yield* store.suspend(lease)
        }

        return yield* Effect.die(`no orchestration for ${runId}`)
      })
    )

  type Admitted = {
    readonly loop: 'release' | 'deploy'
    readonly missionId?: string
    readonly repoBindingId: string
    readonly teamId?: string
    readonly input?: JsonObject
    readonly actorType?: 'human' | 'delegated_agent'
  }

  const admitted = ({
    loop,
    missionId,
    repoBindingId,
    teamId = gatedTeam,
    input = {},
    actorType = 'human'
  }: Admitted) =>
    Effect.gen(function* () {
      const { id: runId } = yield* inStore(store =>
        store.admit({
          workspaceId,
          teamId,
          loop,
          input: { repoBindingId, ...input },
          actor: { actorType, actorId: person },
          requestedByUserId: person,
          ...(missionId === undefined ? undefined : { missionId })
        })
      )

      return { runId, lease: yield* leaseOf(runId, teamId) }
    })

  /** Another Run like `runId`'s, which no Runner works. */
  const runBeside = (runId: string, values: Partial<typeof runs.$inferInsert>) =>
    Effect.gen(function* () {
      const besideId = createId()
      const row = yield* runRow(runId)

      yield* inDb(db =>
        db.insert(runs).values({ ...row, id: besideId, startKey: null, status: 'blocked', claimable: false, ...values })
      )

      return besideId
    })

  const below = (runId: string, parentRunId: string) =>
    Effect.gen(function* () {
      const { contextJson } = yield* runRow(runId)

      if (contextJson === null) throw new Error('The Run has no context')

      yield* changeRun(runId, {
        parentRunId,
        contextJson: { ...contextJson, startedBy: { kind: 'run', runId: parentRunId, attended: true } }
      })
    })

  /** Has `runId` started by a PM's Run, for the person it works for, who gave no Input. */
  const byPm = (runId: string) =>
    Effect.gen(function* () {
      const { contextJson, triggerJson } = yield* runRow(runId)
      const pmId = yield* runBeside(runId, { loopId: 'pm-mission', inputJson: {} })

      if (contextJson === null) throw new Error('The Run has no context')

      yield* changeRun(runId, {
        startedByRunId: pmId,
        contextJson: { ...contextJson, startedBy: { kind: 'run', runId: pmId, attended: true } },
        triggerJson: { ...triggerJson, metadata: { requestedByUserId: person } }
      })
    })

  type Answer = NonNullable<(typeof questions.$inferSelect)['answerJson']>

  const byAuto = { byAuto: true } as const

  const byThePm = { answeredByUserId: person, answeredByAgent: 'pm-mission' } as const

  /** A Question of `runId` a signed-in person answered, unless `by` says otherwise. */
  const answered = (
    runId: string,
    stepKey: string,
    value = 'Approve',
    by: Partial<Answer> = { answeredByUserId: person }
  ) =>
    inDb(db =>
      db.insert(questions).values({
        id: createId(),
        workspaceId,
        teamId: gatedTeam,
        runId,
        stepKey,
        waitId: createId(),
        prompt: 'Go on?',
        deferredName: createId(),
        responderPolicyJson: { eligibleMemberIds: [person], allowWorkspaceAdmins: true },
        status: 'answered',
        answerJson: {
          value,
          answeredAt: toDate(wallClockMillis()).toISOString(),
          idempotencyKey: createId(),
          ...by
        }
      })
    )

  type Released = Partial<typeof releases.$inferInsert> & { readonly commits?: readonly string[] }

  /** The Release of `tag`, read, which a Run published unless `values` say otherwise. */
  const released = (repoBindingId: string, tag: string, { commits = [sha(tag)], ...values }: Released) =>
    inDb(db =>
      Effect.gen(function* () {
        const releaseId = createId()

        yield* db.insert(releases).values({
          id: releaseId,
          workspaceId,
          teamId: gatedTeam,
          repoBindingId,
          tag,
          version: tag.slice(1),
          prerelease: false,
          revision: sha(tag),
          previousKnown: true,
          source: 'run',
          state: 'read',
          publishedAt: ago(20),
          ...values
        })
        yield* db.insert(releaseCommits).values(commits.map(revision => ({ releaseId, revision })))
      })
    )

  const changeRelease = (repoBindingId: string, tag: string, values: Partial<typeof releases.$inferInsert>) =>
    inDb(db =>
      db
        .update(releases)
        .set(values)
        .where(and(eq(releases.repoBindingId, repoBindingId), eq(releases.tag, tag)))
    )

  const running = (repoBindingId: string, tag: string, target = 'production', revision: string | null = sha(tag)) =>
    inDb(db =>
      db.insert(deploys).values({
        id: createId(),
        workspaceId,
        teamId: gatedTeam,
        repoBindingId,
        target,
        tag,
        revision,
        status: 'deployed',
        source: 'event',
        sourceKey: createId(),
        deployedAt: ago(15)
      })
    )

  const actsOf = (missionId: string) =>
    inDb(db =>
      db
        .select()
        .from(missionDeliveryGrantActs)
        .where(eq(missionDeliveryGrantActs.missionId, missionId))
        .orderBy(missionDeliveryGrantActs.actedAt)
    )

  type Deploying = { readonly runId: string; readonly lease: ProgramLease }

  type Launch = {
    readonly tag?: string
    readonly target?: string
    readonly step?: string
    readonly previous?: string
    readonly env?: Readonly<Record<string, string>>
  }

  const launched = (
    { lease }: Deploying,
    {
      tag = 'v1.0.0',
      target = 'production',
      step = 'run/command',
      previous,
      env = { KITMAN_DEPLOY_TARGET: target }
    }: Launch = {}
  ) =>
    Effect.map(
      inStore(store =>
        store.startVerification(lease, {
          step,
          deferredName: `command/${step}`,
          command: { run: 'deploy', args: previous === undefined ? [tag] : [tag, previous], env }
        })
      ),
      ({ verificationId }) => verificationId
    )

  const claimNext = inStore(store =>
    store.claimVerification({
      workspaceId,
      teamIds: [gatedTeam, autoTeam, flowingTeam],
      runnerId,
      runnerReplicaId: replicaId,
      capacitySlot: createId(),
      idempotencyKey: createId(),
      personalOwnerUserId: person,
      pool: 'compute',
      deploys: true,
      runsCommands: true,
      readsProfiles: true
    })
  )

  const failureOf = (verificationId: string) =>
    inDb(db =>
      Effect.gen(function* () {
        const [verification] = yield* db
          .select({
            status: runVerifications.status,
            summary: runVerifications.failureSummary,
            exit: runJournalDeferreds.exitJson
          })
          .from(runVerifications)
          .innerJoin(
            runJournalDeferreds,
            and(
              eq(runJournalDeferreds.runId, runVerifications.runId),
              eq(runJournalDeferreds.name, runVerifications.deferredName)
            )
          )
          .where(eq(runVerifications.id, verificationId))

        const [unit] = yield* db.select().from(workUnits).where(eq(workUnits.id, verificationId))

        return { ...verification, exit: encodeJsonStringSync(verification?.exit ?? null), leasedTo: unit?.leaseOwnerId }
      })
    )

  /** Launches the deploy and offers it to a Runner. */
  const offered = (deploying: Deploying, launch: Launch = {}) =>
    Effect.gen(function* () {
      const verificationId = yield* launched(deploying, launch)

      return { verificationId, claim: yield* claimNext }
    })

  const expectAdmitted = (deploying: Deploying, launch: Launch = {}) =>
    Effect.gen(function* () {
      const { verificationId, claim } = yield* offered(deploying, launch)

      if (claim === undefined) {
        throw new Error(`The deploy was not offered: ${(yield* failureOf(verificationId)).summary}`)
      }

      expect(claim.verification.id).toBe(verificationId)

      return claim
    })

  const expectRefused = (
    deploying: Deploying,
    launch: Launch = {},
    why = "needs a person's approval or a live delivery grant"
  ) =>
    Effect.gen(function* () {
      const { verificationId, claim } = yield* offered(deploying, launch)

      expect(claim).toBeUndefined()

      const failure = yield* failureOf(verificationId)

      expect(failure).toMatchObject({ status: 'failed', summary: expect.stringContaining(why), leasedTo: null })
      expect(failure.exit).toContain('DeliveryGrantRequired')
    })

  /** Ends the deploy, so another to its target may start. */
  const reported = (
    claim: VerificationClaim,
    outcome: Parameters<ProgramRunStore['Service']['completeVerification']>[1]
  ) =>
    inStore(store =>
      store.completeVerification(
        {
          workUnitId: claim.verification.id,
          leaseOwnerId: runnerId,
          runnerReplicaId: replicaId,
          leaseId: claim.unit.leaseId ?? '',
          attempt: claim.verification.attempt,
          fencingToken: claim.unit.fencingToken ?? '',
          capacitySlot: claim.unit.capacitySlot ?? ''
        },
        outcome
      )
    )

  const commanded = (claim: VerificationClaim, result: CommandResult) =>
    reported(claim, {
      status: 'completed',
      evidence: { head: { revision: 'a'.repeat(40), tree: 'b'.repeat(40), checks: [] }, commanded: result }
    })

  const exited = (exitCode: number, lastLine = ''): CommandResult => ({
    status: 'exited',
    exitCode,
    lastLine,
    outputTail: lastLine,
    durationMs: 1
  })

  /** Starts a promotion's next target once the one before it is deployed and recorded. */
  const deployedAt = (deploying: Deploying, claim: VerificationClaim, target: string, tag = 'v1.0.0') =>
    Effect.andThen(
      commanded(claim, exited(0)),
      inStore(store =>
        store.recordDeploy(deploying.lease, { step: `record/${target}`, target, tag, status: 'deployed' })
      )
    )

  /** A repository whose `production` runs v0.9.0, and v1.0.0 the Mission's Release holds one ChangeRequest of its own. */
  const shippable = ({ targets, teamId = gatedTeam }: { readonly targets?: string[]; readonly teamId?: string } = {}) =>
    Effect.gen(function* () {
      const repoBindingId = yield* repositoryOf(targets)
      const missionId = yield* missionOf
      const publisher = yield* admitted({ loop: 'release', missionId, repoBindingId, teamId })

      yield* released(repoBindingId, 'v0.9.0', { source: 'forge', publishedAt: ago(60) })
      yield* merged(repoBindingId, { revision: sha('v1.0.0'), missionId, teamId })
      yield* released(repoBindingId, 'v1.0.0', { previousTag: 'v0.9.0', runId: publisher.runId })
      yield* running(repoBindingId, 'v0.9.0')

      return { repoBindingId, missionId, publisherId: publisher.runId }
    })

  type Of = { readonly repoBindingId: string; readonly missionId: string; readonly teamId?: string }

  const deployOf = ({ repoBindingId, missionId, teamId = gatedTeam }: Of, input: JsonObject = {}) =>
    admitted({ loop: 'deploy', missionId, repoBindingId, teamId, input: { tag: 'v1.0.0', ...input } })

  describe('under a live grant', () => {
    it.effect('records the act as started in the transaction that leases the deploy', () =>
      Effect.gen(function* () {
        const at = yield* shippable()
        const grantId = yield* grantOf(at.missionId)
        const deploying = yield* deployOf(at)
        const verificationId = yield* launched(deploying)

        expect(yield* actsOf(at.missionId)).toEqual([])
        expect((yield* claimNext)?.verification.id).toBe(verificationId)
        expect(yield* actsOf(at.missionId)).toEqual([
          expect.objectContaining({
            grantId,
            runId: deploying.runId,
            stepKey: 'run/command',
            act: 'deploy',
            outcome: 'started',
            repoBindingId: at.repoBindingId,
            tag: 'v1.0.0',
            deployTarget: 'production'
          })
        ])
      })
    )

    it.effect('takes a deploy that names no target as one to production', () =>
      Effect.gen(function* () {
        const at = yield* shippable()
        yield* grantOf(at.missionId)
        yield* expectAdmitted(yield* deployOf(at), { env: {} })
        expect(yield* actsOf(at.missionId)).toMatchObject([{ deployTarget: 'production' }])
      })
    )

    it.effect.each([
      { why: 'does not cover the Deploy Target production', grant: { deployTargetsJson: ['staging'] } },
      { why: 'goes up to merge', grant: { ceiling: 'merge', deployTargetsJson: [] } },
      { why: 'goes up to tag', grant: { ceiling: 'tag', deployTargetsJson: [] } },
      { why: 'was revoked', grant: { revokedAt: ago(0), revokedReason: 'Changed my mind' } },
      { why: 'has expired', grant: { grantedAt: ago(9), expiresAt: ago(1) } }
    ] as const)('refuses unrun when the grant $why', ({ why, grant }) =>
      Effect.gen(function* () {
        const at = yield* shippable()
        yield* grantOf(at.missionId, {
          ...grant,
          ...('deployTargetsJson' in grant ? { deployTargetsJson: [...grant.deployTargetsJson] } : undefined)
        })
        yield* expectRefused(yield* deployOf(at), {}, why)
        expect(yield* actsOf(at.missionId)).toMatchObject([{ act: 'deploy', outcome: 'refused' }])
      })
    )

    it.effect('refuses unrun once the Mission has ended', () =>
      Effect.gen(function* () {
        const at = yield* shippable()
        yield* grantOf(at.missionId)
        const deploying = yield* deployOf(at)
        yield* inDb(db => db.update(missions).set({ status: 'completed' }).where(eq(missions.id, at.missionId)))
        yield* expectRefused(deploying, {}, 'the Mission is completed')
      })
    )

    it.effect('refuses a rollback', () =>
      Effect.gen(function* () {
        const at = yield* shippable()
        yield* grantOf(at.missionId)
        yield* expectRefused(yield* deployOf(at, { rollback: true }), {}, 'a rollback')
      })
    )

    it.effect.each([
      { name: 'the forge reported', values: { source: 'forge' }, why: 'no record of publishing' },
      { name: 'no Run published', values: { runId: null }, why: 'no record of publishing' },
      { name: 'a Release adopted', values: { adopted: true }, why: 'no record of publishing' },
      { name: 'Kitman has yet to read', values: { state: 'pending' }, why: 'has not read' },
      { name: 'Kitman could not read', values: { state: 'unreadable' }, why: 'has not read' },
      {
        name: 'whose previous version is unknown',
        values: { previousKnown: false },
        why: 'cannot verify the full range'
      },
      {
        name: 'whose previous version Kitman has not',
        values: { previousTag: 'v0.9.5' },
        why: 'cannot verify the full range'
      },
      { name: 'that follows no version', values: { previousTag: null }, why: 'cannot verify the full range' },
      {
        name: 'whose versions follow each other',
        values: { previousTag: 'v1.0.0' },
        why: 'cannot verify the full range'
      }
    ] as const)('refuses a tag $name', ({ values, why }) =>
      Effect.gen(function* () {
        const at = yield* shippable()
        yield* grantOf(at.missionId)
        yield* changeRelease(at.repoBindingId, 'v1.0.0', values)
        yield* expectRefused(yield* deployOf(at), {}, why)
      })
    )

    it.effect('refuses a tag Kitman has no Release of', () =>
      Effect.gen(function* () {
        const at = yield* shippable()
        yield* grantOf(at.missionId)
        yield* expectRefused(yield* deployOf(at), { tag: 'v3.0.0' }, 'no record of publishing')
      })
    )

    it.effect('refuses while it does not know what the target runs', () =>
      Effect.gen(function* () {
        const at = yield* shippable()
        yield* grantOf(at.missionId, { deployTargetsJson: ['staging'] })
        yield* expectRefused(yield* deployOf(at), { target: 'staging' }, 'does not know which tag staging runs')
      })
    )

    it.effect('deploys the tag the target runs already again, and refuses it once the tag has moved', () =>
      Effect.gen(function* () {
        const at = yield* shippable()
        yield* grantOf(at.missionId)
        yield* changeRelease(at.repoBindingId, 'v1.0.0', { previousTag: null })
        yield* running(at.repoBindingId, 'v1.0.0', 'production', sha('v1.0.0').toUpperCase())
        yield* inDb(db =>
          db
            .update(deploys)
            .set({ deployedAt: ago(1) })
            .where(and(eq(deploys.repoBindingId, at.repoBindingId), eq(deploys.tag, 'v1.0.0')))
        )
        const claim = yield* expectAdmitted(yield* deployOf(at))
        yield* commanded(claim, exited(0))

        yield* changeRelease(at.repoBindingId, 'v1.0.0', { revision: sha('moved') })
        yield* expectRefused(yield* deployOf(at), {}, 'cannot verify the full range')
      })
    )
  })

  describe('over the Releases its target does not run yet', () => {
    /** Mission B's v1.0.0, then Mission A's v1.1.0, with production on v0.9.0. */
    const followed = (earlier: Partial<typeof releases.$inferInsert> = { prerelease: false }) =>
      Effect.gen(function* () {
        const { repoBindingId, missionId: other, publisherId } = yield* shippable()
        const missionId = yield* missionOf

        yield* merged(repoBindingId, { revision: sha('v1.1.0'), missionId, minutesAgo: 10 })
        yield* released(repoBindingId, 'v1.1.0', { previousTag: 'v1.0.0', runId: publisherId, publishedAt: ago(5) })
        yield* changeRelease(repoBindingId, 'v1.0.0', earlier)
        yield* grantOf(missionId)

        return { repoBindingId, missionId, other }
      })

    const later = { tag: 'v1.1.0' } as const

    it.effect.each([
      { ceiling: 'tag' as const, deployTargetsJson: [] },
      { ceiling: 'deploy' as const, deployTargetsJson: ['staging'] }
    ])("refuses an earlier Release of another Mission's, tagged up to $ceiling and never deployed there", grant =>
      Effect.gen(function* () {
        const at = yield* followed()
        yield* grantOf(at.other, { ceiling: grant.ceiling, deployTargetsJson: [...grant.deployTargetsJson] })
        yield* running(at.repoBindingId, 'v1.0.0', 'staging')
        yield* expectRefused(yield* deployOf(at, later), later, 'work outside this Mission')
      })
    )

    it.effect('admits it once the target runs that earlier Release', () =>
      Effect.gen(function* () {
        const at = yield* followed()
        yield* inDb(db =>
          db
            .update(deploys)
            .set({ tag: 'v1.0.0', revision: sha('v1.0.0') })
            .where(eq(deploys.repoBindingId, at.repoBindingId))
        )
        yield* expectAdmitted(yield* deployOf(at, later), later)
      })
    )

    it.effect("admits several of the Mission's own Releases at once", () =>
      Effect.gen(function* () {
        const at = yield* shippable()
        yield* merged(at.repoBindingId, { revision: sha('v1.1.0'), missionId: at.missionId })
        yield* released(at.repoBindingId, 'v1.1.0', { previousTag: 'v1.0.0', runId: at.publisherId })
        yield* grantOf(at.missionId)
        yield* expectAdmitted(yield* deployOf(at, later), later)
      })
    )

    it.effect.each([
      { state: 'pending' },
      { state: 'unreadable' },
      { previousKnown: false },
      { previousTag: null },
      { previousTag: 'v0.8.0' },
      { tag: 'v0.9.9' }
    ] as const)('refuses when the Release between them is $0', earlier =>
      Effect.gen(function* () {
        const at = yield* followed(earlier)
        yield* expectRefused(yield* deployOf(at, later), later, 'cannot verify the full range')
      })
    )

    it.effect('refuses when an undeployed Release says it ships a Task of another Mission', () =>
      Effect.gen(function* () {
        const at = yield* shippable()
        yield* grantOf(at.missionId)
        const taskId = yield* taskOf(yield* missionOf)
        yield* changeRun(at.publisherId, { inputJson: { releaseScope: { tasks: [{ id: taskId }] } } })
        yield* expectRefused(yield* deployOf(at), {}, 'work outside this Mission')
      })
    )

    /** `develop` landed with Mission B's work in v1.0.0, and again with Mission A's in v1.1.0. */
    const sharedBranch = Effect.gen(function* () {
      const repoBindingId = yield* repositoryOf()
      const [missionId, other] = [yield* missionOf, yield* missionOf]
      const { runId } = yield* admitted({ loop: 'release', missionId, repoBindingId })

      yield* merged(repoBindingId, { revision: sha('theirs'), missionId: other, target: 'develop', minutesAgo: 50 })
      yield* merged(repoBindingId, { revision: sha('first'), source: 'develop', minutesAgo: 40 })
      yield* merged(repoBindingId, { revision: sha('ours'), missionId, target: 'develop', minutesAgo: 30 })
      yield* merged(repoBindingId, { revision: sha('second'), source: 'develop', minutesAgo: 20 })
      yield* released(repoBindingId, 'v0.9.0', { source: 'forge' })
      yield* released(repoBindingId, 'v1.0.0', { previousTag: 'v0.9.0', runId, commits: [sha('first')] })
      yield* released(repoBindingId, 'v1.1.0', { previousTag: 'v1.0.0', runId, commits: [sha('second')] })
      yield* grantOf(missionId)

      return { repoBindingId, missionId }
    })

    it.effect("admits a shared branch's second landing where the target runs its first, and refuses it elsewhere", () =>
      Effect.gen(function* () {
        const at = yield* sharedBranch
        yield* running(at.repoBindingId, 'v1.0.0', 'production', null)
        yield* expectAdmitted(yield* deployOf(at, later), later)

        const behind = yield* sharedBranch
        yield* running(behind.repoBindingId, 'v0.9.0')
        yield* expectRefused(yield* deployOf(behind, later), later, 'work outside this Mission')
      })
    )

    it.effect("refuses a squashed landing of another Mission's integration branch", () =>
      Effect.gen(function* () {
        const at = yield* shippable()
        yield* grantOf(at.missionId)
        const other = yield* missionOf

        yield* merged(at.repoBindingId, {
          revision: sha('inner'),
          missionId: other,
          target: 'mission/b',
          minutesAgo: 50
        })
        yield* merged(at.repoBindingId, { revision: sha('squashed'), source: 'mission/b', minutesAgo: 25 })
        yield* released(at.repoBindingId, 'v1.1.0', {
          previousTag: 'v1.0.0',
          runId: at.publisherId,
          commits: [sha('squashed')]
        })
        yield* expectRefused(yield* deployOf(at, later), later, 'work outside this Mission')
      })
    )
  })

  describe('approved for one target', () => {
    it.effect.each([
      'promote:production',
      'promote:production#2',
      'run/grant-fallback:production',
      'run#2/grant-fallback:production',
      'run/grant-fallback:production#3',
      'promote[production]/run/grant-fallback:production',
      'promote[production]#2/run#2/grant-fallback:production#2'
    ])('deploys to it alone on %s', step =>
      Effect.gen(function* () {
        const at = yield* shippable()
        const deploying = yield* deployOf(at)

        yield* answered(deploying.runId, step, 'Deploy to production')
        yield* expectAdmitted(deploying)
        expect(yield* actsOf(at.missionId)).toEqual([])
        yield* expectRefused(deploying, { step: 'run/command:2', target: 'staging' })
      })
    )

    it.effect.each([
      { step: 'run', target: 'production' },
      { step: 'promote[staging]/run', target: 'staging' }
    ])(
      "deploys on the retry a person approves after $step was refused, as Deploy's fallback asks",
      ({ step, target }) =>
        Effect.gen(function* () {
          const deploying = yield* deployOf(yield* shippable())

          yield* expectRefused(deploying, { step: `${step}/command`, target })
          yield* answered(deploying.runId, `${step}/grant-fallback:${target}`, `Deploy to ${target}`)
          yield* expectAdmitted(deploying, { step: `${step}/command:2`, target })
        })
    )

    it.effect.each([
      { name: 'an agent', by: byThePm },
      { name: 'full auto', by: byAuto },
      { name: 'its default', by: { answeredByUserId: person, byDefault: true } }
    ] as const)('refuses on the answer of $name', ({ by }) =>
      Effect.gen(function* () {
        const deploying = yield* deployOf(yield* shippable())
        yield* answered(deploying.runId, 'promote:production', 'Deploy to production', by)
        yield* expectRefused(deploying)
      })
    )

    it.effect.each([
      ['promote:production', 'Stop here'],
      ['promote:production-eu', 'Deploy to production'],
      ['deploy/grant-fallback:production', 'Deploy to production']
    ] as const)('refuses on %s answered %s', ([step, value]) =>
      Effect.gen(function* () {
        const deploying = yield* deployOf(yield* shippable())
        yield* answered(deploying.runId, step, value)
        yield* expectRefused(deploying)
      })
    )
  })

  describe('called by a Release', () => {
    /** A Release of the Mission and the Deploy it calls, in a full-auto Team with a manual trigger. */
    const called = ({
      actorType = 'human',
      targets,
      release: releaseInput,
      deploy = {}
    }: {
      readonly actorType?: 'human' | 'delegated_agent'
      readonly targets?: string[]
      readonly release?: JsonObject
      readonly deploy?: JsonObject
    } = {}) =>
      Effect.gen(function* () {
        const at = {
          ...(yield* shippable({ teamId: autoTeam, ...(targets === undefined ? undefined : { targets }) })),
          teamId: autoTeam
        }

        const release = yield* admitted({
          loop: 'release',
          actorType,
          ...at,
          ...(releaseInput === undefined ? undefined : { input: releaseInput })
        })

        const deploying = yield* deployOf(at, deploy)

        yield* below(deploying.runId, release.runId)

        return { ...at, release, deploying }
      })

    const inSet = (releaseId: string, repoBindingId: string) =>
      Effect.gen(function* () {
        const setId = yield* runBeside(releaseId, {
          loopId: 'release-set',
          inputJson: { repositories: [{ repoBindingId }] }
        })

        yield* below(releaseId, setId)

        return setId
      })

    const continues = { continues: { runId: 'earlier', tag: 'v1.0.0', revision: sha('v1.0.0') } } as const

    const grantShown = ({ lease }: Deploying, target = 'production') =>
      Effect.map(
        inStore(store => store.deployTarget(lease, target)),
        ({ missionDeliveryGrant }) => missionDeliveryGrant
      )

    const shown = { ceiling: 'deploy', deployTargets: ['production', 'staging'] } as const

    /** Both checks, which share one rule: what admits the deploy, and what the Release and the Deploy are told of a grant. */
    const expectCovered = (
      { missionId, release, deploying }: Effect.Success<ReturnType<typeof called>>,
      covered: boolean
    ) =>
      Effect.gen(function* () {
        if (covered) yield* expectAdmitted(deploying)
        else yield* expectRefused(deploying)

        yield* grantOf(missionId, { deployTargetsJson: [...shown.deployTargets] })

        expect(yield* grantShown(release)).toEqual(covered ? undefined : shown)
        expect(yield* grantShown(deploying)).toEqual(covered ? undefined : shown)
      })

    it.effect.each(['approve/ask', 'approve/ask:2', 'approve#2/ask', 'approve#2/ask:3'])(
      "deploys to its target on a person's approval of %s, without a grant",
      step =>
        Effect.gen(function* () {
          const at = yield* called({ actorType: 'delegated_agent' })
          yield* answered(at.release.runId, step)
          yield* expectCovered(at, true)
        })
    )

    it.effect.each(['setApproved/ask', 'setApproved#2/ask'])("deploys on a person's approval of %s above it", step =>
      Effect.gen(function* () {
        const at = yield* called({ actorType: 'delegated_agent' })
        yield* answered(yield* inSet(at.release.runId, at.repoBindingId), step)
        yield* expectCovered(at, true)
      })
    )

    it.effect("deploys on full auto's approval in a Release or Release Set a person started", () =>
      Effect.gen(function* () {
        const alone = yield* called()
        yield* answered(alone.release.runId, 'approve/ask', 'Approve', byAuto)
        yield* expectCovered(alone, true)

        const together = yield* called()
        yield* answered(
          yield* inSet(together.release.runId, together.repoBindingId),
          'setApproved/ask',
          'Approve',
          byAuto
        )
        yield* expectCovered(together, true)
      })
    )

    it.effect('refuses on the approval of a PM, of nobody, or full auto in a Release or Set the PM started', () =>
      Effect.gen(function* () {
        const answeredByPm = yield* called()
        yield* answered(answeredByPm.release.runId, 'approve/ask', 'Approve', byThePm)
        yield* expectCovered(answeredByPm, false)

        yield* expectCovered(yield* called(), false)

        const startedByPm = yield* called()
        yield* byPm(startedByPm.release.runId)
        yield* answered(startedByPm.release.runId, 'approve/ask', 'Approve', byAuto)
        yield* expectCovered(startedByPm, false)

        const setByPm = yield* called()
        const setId = yield* inSet(setByPm.release.runId, setByPm.repoBindingId)
        yield* byPm(setId)
        yield* answered(setId, 'setApproved/ask', 'Approve', byAuto)
        yield* expectCovered(setByPm, false)
      })
    )

    it.effect("refuses in a Release a person's agent started, that full auto approved or that continues one", () =>
      Effect.gen(function* () {
        const approved = yield* called({ actorType: 'delegated_agent' })
        yield* answered(approved.release.runId, 'approve/ask', 'Approve', byAuto)

        expect((yield* runRow(approved.release.runId)).triggerJson.metadata).toMatchObject({
          requestedByUserId: person
        })
        yield* expectCovered(approved, false)
        yield* expectCovered(yield* called({ actorType: 'delegated_agent', release: continues }), false)
      })
    )

    it.effect(
      'deploys the tag alone that a Release a person started continues, and refuses in one the PM started',
      () =>
        Effect.gen(function* () {
          yield* expectCovered(yield* called({ release: continues }), true)

          const another = yield* called({ release: { continues: { ...continues.continues, tag: 'v0.9.0' } } })
          yield* expectRefused(another.deploying)

          const startedByPm = yield* called({ release: continues })
          yield* byPm(startedByPm.release.runId)
          yield* expectCovered(startedByPm, false)
        })
    )

    it.effect('refuses on the approval of a Release that is not its parent', () =>
      Effect.gen(function* () {
        const at = yield* called()
        const between = yield* runBeside(at.deploying.runId, { loopId: 'plan', parentRunId: at.release.runId })
        yield* below(at.deploying.runId, between)
        yield* answered(at.release.runId, 'approve/ask')
        yield* expectRefused(at.deploying)
      })
    )

    it.effect('refuses another target than the one it was called with', () =>
      Effect.gen(function* () {
        const at = yield* called({ deploy: { target: 'staging' } })
        yield* answered(at.release.runId, 'approve/ask')
        yield* expectRefused(at.deploying, { target: 'production' })
        yield* expectAdmitted(at.deploying, { target: 'staging', step: 'run/command:2' })
      })
    )

    it.effect.each(['records', 'reports with an Event'] as const)(
      "covers a promotion's first target, and none after it once the Run %s that deploy",
      how =>
        Effect.gen(function* () {
          const at = yield* called({ targets: ['staging', 'production'], deploy: { promote: true } })
          yield* answered(at.release.runId, 'approve/ask')
          yield* grantOf(at.missionId, { ceiling: 'tag', deployTargetsJson: [] })

          expect(yield* grantShown(at.deploying, 'staging')).toBeUndefined()
          expect(yield* grantShown(at.deploying)).toEqual({ ceiling: 'tag', deployTargets: [] })

          const staging = yield* expectAdmitted(at.deploying, {
            target: 'staging',
            step: 'promote[staging]/run/command'
          })

          if (how === 'records') yield* deployedAt(at.deploying, staging, 'staging')
          else {
            yield* commanded(staging, { status: 'missing' })
            yield* running(at.repoBindingId, 'v1.0.0', 'staging')
          }

          const production = { target: 'production', step: 'promote[production]/run/command' } as const

          expect(yield* grantShown(at.deploying)).toEqual({ ceiling: 'tag', deployTargets: [] })
          yield* expectRefused(at.deploying, production)
          yield* answered(
            at.deploying.runId,
            'promote[production]/run/grant-fallback:production',
            'Deploy to production'
          )
          expect(yield* grantShown(at.deploying)).toBeUndefined()
          yield* expectAdmitted(at.deploying, { ...production, step: 'promote[production]/run/command:2' })
        })
    )

    it.effect('takes the first target that does not run the tag yet as where a promotion starts', () =>
      Effect.gen(function* () {
        const at = yield* called({ targets: ['staging', 'production'], deploy: { promote: true } })
        yield* answered(at.release.runId, 'approve/ask')
        yield* expectRefused(at.deploying)

        const ahead = yield* called({ targets: ['staging', 'production'], deploy: { promote: true } })
        yield* answered(ahead.release.runId, 'approve/ask')
        yield* running(ahead.repoBindingId, 'v1.0.0', 'staging')
        yield* expectAdmitted(ahead.deploying)
      })
    )

    /** Release now of the Mission's merged work, previewed and confirmed. */
    const releaseNow = (missionId: string, actorType: 'human' | 'delegated_agent') =>
      Effect.gen(function* () {
        const request = (options: { readonly preview: boolean; readonly confirm?: string }) =>
          run(
            Effect.flatMap(MissionReleases, service =>
              service.release(
                { workspaceId, hiddenTeamIds: new Set() },
                { projectId: missionId, actor: { actorType, actorId: person }, requestedByUserId: person, ...options }
              )
            )
          )

        const { plan } = yield* request({ preview: true })
        const { repositories } = yield* request({ preview: false, confirm: plan })
        const runId = repositories[0]?.runId

        if (runId === undefined) throw new Error(`Release now started nothing: ${encodeJsonStringSync(repositories)}`)

        return { runId, lease: yield* leaseOf(runId, autoTeam) }
      })

    const releasedNow = (actorType: 'human' | 'delegated_agent') =>
      Effect.gen(function* () {
        const repoBindingId = yield* repositoryOf()
        const missionId = yield* missionOf

        yield* merged(repoBindingId, { revision: sha('v1.0.0'), missionId, teamId: autoTeam })
        const release = yield* releaseNow(missionId, actorType)
        const deploying = yield* deployOf({ repoBindingId, missionId, teamId: autoTeam })

        yield* below(deploying.runId, release.runId)

        return { repoBindingId, missionId, teamId: autoTeam, release, deploying, publisherId: release.runId }
      })

    it.effect.each([
      ['human', true],
      ['delegated_agent', false]
    ] as const)('full auto approving a Release now that a %s started covers its deploy: %s', ([actorType, covered]) =>
      Effect.gen(function* () {
        const at = yield* releasedNow(actorType)
        yield* answered(at.release.runId, 'approve/ask', 'Approve', byAuto)
        yield* expectCovered(at, covered)
      })
    )

    it.effect.each([
      ['human', true],
      ['delegated_agent', false]
    ] as const)('a Release now that a %s started to go on from a failed deploy covers it: %s', ([actorType, covered]) =>
      Effect.gen(function* () {
        const first = yield* releasedNow('human')

        yield* released(first.repoBindingId, 'v1.0.0', { teamId: autoTeam, runId: first.release.runId })
        yield* inStore(store =>
          store.finish(first.release.lease, { status: 'completed', output: { status: 'deploy_failed', tag: 'v1.0.0' } })
        )

        const release = yield* releaseNow(first.missionId, actorType)

        expect((yield* runRow(release.runId)).inputJson).toMatchObject({
          continues: { runId: first.release.runId, tag: 'v1.0.0', revision: sha('v1.0.0') }
        })

        const deploying = yield* deployOf(first)

        yield* below(deploying.runId, release.runId)
        yield* expectCovered({ ...first, release, deploying }, covered)
      })
    )

    it.effect('shows no grant where full auto releases by itself, in no Mission, or where none is live', () =>
      Effect.gen(function* () {
        const repoBindingId = yield* repositoryOf()
        const missionId = yield* missionOf
        yield* inDb(db => db.update(missions).set({ releaseTrigger: null }).where(eq(missions.id, missionId)))
        yield* grantOf(missionId)
        const flowing = yield* deployOf({ repoBindingId, missionId, teamId: flowingTeam })
        expect(yield* grantShown(flowing)).toBeUndefined()
        yield* expectAdmitted(flowing)

        const alone = yield* admitted({ loop: 'deploy', repoBindingId, input: { tag: 'v1.0.0' } })
        expect(yield* grantShown(alone, 'staging')).toBeUndefined()
        yield* expectAdmitted(alone, { target: 'staging' })

        const revoked = yield* shippable()
        yield* grantOf(revoked.missionId, { revokedAt: ago(0), revokedReason: 'Changed my mind' })
        expect(yield* grantShown(yield* deployOf(revoked))).toBeUndefined()
      })
    )
  })

  describe('settles how the deploy ended', () => {
    const started = (launch: Launch = {}) =>
      Effect.gen(function* () {
        const at = yield* shippable()
        yield* grantOf(at.missionId, { deployTargetsJson: ['production', 'staging'] })
        const deploying = yield* deployOf(at)
        const claim = yield* expectAdmitted(deploying, launch)

        return { ...at, deploying, claim }
      })

    const expectSettled = (missionId: string, outcome: string, detail?: string) =>
      Effect.gen(function* () {
        expect(yield* actsOf(missionId)).toMatchObject([
          {
            outcome,
            tag: 'v1.0.0',
            ...(detail === undefined ? undefined : { detail: expect.stringContaining(detail) })
          }
        ])
      })

    const record = ({ lease }: Deploying, status: DeployStatus, tag = 'v1.0.0', target = 'production') =>
      inStore(store => store.recordDeploy(lease, { step: createId(), target, tag, status, detail: 'As it said' }))

    it.effect.each([
      { status: 'deployed', exit: exited(0), outcome: 'deployed' },
      { status: 'deployed', exit: exited(4, 'kitman-deploy: export_failed no push'), outcome: 'export_failed' },
      { status: 'failed', exit: exited(1), outcome: 'failed' },
      { status: 'rollback_failed', exit: exited(3), outcome: 'rollback_failed' }
    ] as const)('as $outcome when the Run records it', ({ status, exit, outcome }) =>
      Effect.gen(function* () {
        const { missionId, deploying, claim } = yield* started()

        yield* commanded(claim, exit)
        yield* expectSettled(missionId, 'started')
        yield* record(deploying, status, 'v1.0.0', 'staging')
        yield* expectSettled(missionId, 'started')
        yield* record(deploying, status)
        yield* expectSettled(missionId, outcome, 'As it said')
      })
    )

    it.effect('as rolled back when the Run records it, keeping the tag it deployed', () =>
      Effect.gen(function* () {
        const { missionId, deploying, claim } = yield* started()

        yield* commanded(claim, { status: 'missing' })
        yield* record(deploying, 'rolled_back', 'v0.9.0')
        yield* expectSettled(missionId, 'rolled_back', 'v0.9.0')
      })
    )

    it.effect.each([
      { exit: exited(0, 'kitman-deploy: published a candidate'), outcome: 'published', detail: 'a candidate' },
      { exit: exited(2, 'kitman-deploy: rolled_back unhealthy'), outcome: 'rolled_back', detail: 'unhealthy' },
      { exit: { status: 'interrupted' }, outcome: 'failed', detail: 'Its Runner stopped' }
    ] as const)('as $outcome when its command says so alone', ({ exit, outcome, detail }) =>
      Effect.gen(function* () {
        const { missionId, claim } = yield* started()

        yield* commanded(claim, exit)
        yield* expectSettled(missionId, outcome, detail)
      })
    )

    it.effect('as rolled back to the tag its command was given', () =>
      Effect.gen(function* () {
        const { missionId, claim } = yield* started({ previous: 'v0.9.0' })

        yield* commanded(claim, exited(2, 'kitman-deploy: rolled_back unhealthy'))
        yield* expectSettled(missionId, 'rolled_back', 'Rolled back to v0.9.0: unhealthy')
      })
    )

    it.effect.each([
      { failure: { failureSummary: 'It could not be set up to run' }, outcome: 'failed' },
      { failure: { failureSummary: 'deploy did not exit within 3h' }, outcome: 'timed_out' },
      { failure: { failureSummary: 'Its tag moved', failureClass: 'DeployRefused' }, outcome: 'refused' },
      { failure: { failureSummary: 'A person refused it', failureClass: 'DeployNotApproved' }, outcome: 'refused' }
    ] as const)('as $outcome when its verification fails: $failure.failureSummary', ({ failure, outcome }) =>
      Effect.gen(function* () {
        const { missionId, claim } = yield* started()

        yield* reported(claim, { status: 'failed', ...failure })
        yield* expectSettled(missionId, outcome, failure.failureSummary)
      })
    )

    it.effect('as refused when the grant is revoked before a Runner that gave it back unrun takes it again', () =>
      Effect.gen(function* () {
        const { missionId, claim } = yield* started()

        yield* inStore(store =>
          store.completeVerification(
            {
              workUnitId: claim.verification.id,
              leaseOwnerId: runnerId,
              runnerReplicaId: replicaId,
              leaseId: claim.unit.leaseId ?? '',
              attempt: claim.verification.attempt,
              fencingToken: claim.unit.fencingToken ?? '',
              capacitySlot: claim.unit.capacitySlot ?? ''
            },
            {
              status: 'completed',
              evidence: {
                head: { revision: 'a'.repeat(40), tree: 'b'.repeat(40), checks: [] },
                deployScriptFound: true
              }
            }
          )
        )
        yield* expectSettled(missionId, 'started')
        yield* inDb(db =>
          db
            .update(missionDeliveryGrants)
            .set({ revokedAt: ago(0), revokedReason: 'Changed my mind' })
            .where(eq(missionDeliveryGrants.missionId, missionId))
        )
        expect(yield* claimNext).toBeUndefined()
        expect((yield* failureOf(claim.verification.id)).exit).toContain('DeliveryGrantRequired')
        yield* expectSettled(missionId, 'refused', 'was revoked')
      })
    )

    const event = (repoBindingId: string, data: JsonObject): Event => {
      const eventId = createId()
      const at = toDate(wallClockMillis()).toISOString()
      const actor = { actorType: 'human', actorId: person } as const

      return {
        contractVersion: 'run.v1',
        id: eventId,
        workspaceId,
        sourceKind: 'manual',
        eventType: 'deploy',
        source: { kind: 'manual', actor, requestId: eventId, requestIdempotencyKey: eventId },
        auth: { mode: 'actor', actor },
        correlation: {},
        occurredAt: at,
        receivedAt: at,
        ordering: { key: eventId, guarantee: 'arrival', gapPolicy: 'process_arrival' },
        payload: {
          schema: { kind: 'typebox_ref', name: 'deploy', version: '1', sha256: sha('schema') },
          data: { repoBindingId, ...data },
          digest: sha(eventId)
        },
        deduplication: { scope: eventId, keyDigest: sha(eventId), basis: 'actor_idempotency' },
        createdAt: at
      }
    }

    const reportedBy = (posted: Event) =>
      inDb(db =>
        db.transaction(tx => recordDeployOfEventIn(tx, posted)).pipe(Effect.provideService(TeamReader, { person }))
      )

    it.effect.each(['deployed', 'failed', 'rolled_back', 'rollback_failed'] as const)(
      'as %s when a deploy Event of its tag and target says so',
      status =>
        Effect.gen(function* () {
          const { missionId, repoBindingId, claim } = yield* started()

          yield* commanded(claim, { status: 'missing' })

          for (const other of [
            { tag: 'v0.9.0', target: 'production' },
            { tag: 'v1.0.0', target: 'staging' }
          ])
            yield* reportedBy(event(repoBindingId, { ...other, status }))

          yield* reportedBy(event(yield* repositoryOf(), { tag: 'v1.0.0', status }))
          yield* expectSettled(missionId, 'started')
          yield* reportedBy(event(repoBindingId, { tag: 'v1.0.0', status, detail: 'From CI' }))
          yield* expectSettled(missionId, status, 'From CI')
        })
    )

    it.effect('not by a deploy Event once its Run has ended', () =>
      Effect.gen(function* () {
        const { missionId, repoBindingId, claim, deploying } = yield* started()

        yield* commanded(claim, { status: 'missing' })
        yield* changeRun(deploying.runId, { status: 'completed' })
        yield* reportedBy(event(repoBindingId, { tag: 'v1.0.0' }))
        yield* expectSettled(missionId, 'started')
      })
    )

    it.effect('leaves a later deploy alone when an Event is delivered again', () =>
      Effect.gen(function* () {
        const { missionId, repoBindingId, claim, deploying } = yield* started()
        const failed = event(repoBindingId, { tag: 'v1.0.0', status: 'failed' })

        yield* commanded(claim, { status: 'missing' })
        yield* reportedBy(failed)
        yield* expectAdmitted(deploying, { step: 'run/command:2' })
        yield* reportedBy(failed)
        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'failed' }, { outcome: 'started' }])
      })
    )

    it.effect.each([
      ['timed_out', 'timed_out'],
      ['deploy_failed', 'failed'],
      ['published', 'published'],
      ['rolled_back', 'rolled_back'],
      ['deployed', 'deployed'],
      ['rollback_failed', 'rollback_failed'],
      ['export_failed', 'export_failed'],
      ['not_deployed', 'failed']
    ] as const)('at the end of its Run whose Output says %s, as %s', ([status, outcome]) =>
      Effect.gen(function* () {
        const { missionId, claim, deploying } = yield* started()

        yield* commanded(claim, { status: 'missing' })
        yield* inStore(store =>
          store.finish(deploying.lease, { status: 'completed', output: { status, reason: 'How it went' } })
        )
        yield* expectSettled(missionId, outcome, 'How it went')
      })
    )

    it.effect('as failed when its Run fails or is stopped', () =>
      Effect.gen(function* () {
        const failing = yield* started()
        yield* commanded(failing.claim, { status: 'missing' })
        yield* inStore(store => store.finish(failing.deploying.lease, { status: 'failed', failureSummary: 'It broke' }))
        yield* expectSettled(failing.missionId, 'failed', 'It broke')

        const stopping = yield* started()
        yield* inStore(store => store.stop(stopping.deploying.runId, 'No longer wanted'))
        yield* expectSettled(stopping.missionId, 'failed', 'No longer wanted')
      })
    )
  })

  describe('completing merge on a completed Mission', () => {
    const setupCompletingDeploy = (grantValues: Partial<typeof missionDeliveryGrants.$inferInsert> = {}) =>
      Effect.gen(function* () {
        const at = yield* shippable({ targets: ['staging', 'production'] })

        yield* running(at.repoBindingId, 'v0.9.0', 'staging')

        const grantId = yield* grantOf(at.missionId, {
          ceiling: 'deploy',
          deployTargetsJson: ['staging'],
          ...grantValues
        })

        const revision = sha('v1.0.0')

        const pm = yield* admitted({ loop: 'release', missionId: at.missionId, repoBindingId: at.repoBindingId })

        yield* changeRun(pm.runId, { loopId: 'pm-mission', inputJson: {} })
        yield* changeRun(at.publisherId, {
          purpose: 'pm:release',
          startedByRunId: pm.runId,
          startKey: `owner:${person}:pm-release:${at.missionId}:${at.repoBindingId}:${revision}`,
          inputJson: { repoBindingId: at.repoBindingId, revision }
        })

        const deploying = yield* deployOf(at)

        yield* below(deploying.runId, at.publisherId)
        yield* inDb(db =>
          db
            .update(missions)
            .set({ status: 'completed', releaseTrigger: 'manual' })
            .where(eq(missions.id, at.missionId))
        )

        return { ...at, grantId, deploying, revision }
      })

    it.effect(
      'deploys to granted target, refuses ungranted target, and closes the grant when the Release settles',
      () =>
        Effect.gen(function* () {
          const { missionId, grantId, publisherId, deploying } = yield* setupCompletingDeploy()

          yield* expectAdmitted(deploying, { target: 'staging', step: 'run/staging' })
          yield* expectRefused(
            deploying,
            { target: 'production', step: 'run/production' },
            'does not cover the Deploy Target production'
          )

          const now = toDate(wallClockMillis())

          const ended = yield* inDb(db =>
            db
              .update(runs)
              .set({ status: 'completed', outputJson: { status: 'deployed', tag: 'v1.0.0' }, completedAt: now })
              .where(eq(runs.id, publisherId))
              .returning()
          )

          const [finishedRun] = ended

          if (finishedRun === undefined) throw new Error('Publisher run missing')

          yield* run(Effect.flatMap(KitmanDb, db => db.transaction(tx => releaseFinishedIn(tx, finishedRun))))

          const [closed] = yield* inDb(db =>
            db.select().from(missionDeliveryGrants).where(eq(missionDeliveryGrants.id, grantId))
          )

          expect(closed).toMatchObject({ revokedByUserId: null, revokedReason: 'The Mission ended' })
          expect(closed?.revokedAt).not.toBeNull()
          expect(yield* actsOf(missionId)).toMatchObject([
            { act: 'deploy', deployTarget: 'staging', outcome: 'started' },
            { act: 'deploy', deployTarget: 'production', outcome: 'refused' }
          ])
        })
    )

    it.effect('refuses a standalone deploy or a canceled/revoked/expired completing deploy', () =>
      Effect.gen(function* () {
        const standalone = yield* setupCompletingDeploy()
        const unrelated = yield* deployOf(standalone)

        yield* expectRefused(unrelated, { target: 'staging' }, 'the Mission is completed')

        const canceled = yield* setupCompletingDeploy()

        yield* inDb(db => db.update(missions).set({ status: 'canceled' }).where(eq(missions.id, canceled.missionId)))
        yield* expectRefused(canceled.deploying, { target: 'staging' }, 'the Mission is canceled')

        const revoked = yield* setupCompletingDeploy()

        yield* inDb(db =>
          db
            .update(missionDeliveryGrants)
            .set({ revokedAt: ago(0), revokedReason: 'Changed my mind' })
            .where(eq(missionDeliveryGrants.id, revoked.grantId))
        )
        yield* expectRefused(revoked.deploying, { target: 'staging' }, "the Mission's delivery grant was revoked")

        const expired = yield* setupCompletingDeploy({ expiresAt: ago(1) })

        yield* expectRefused(expired.deploying, { target: 'staging' }, "the Mission's delivery grant has expired")
      })
    )

    it.effect('refuses a deploy with a wrong tag, missing tag, or wrong repository, and closes on store.stop', () =>
      Effect.gen(function* () {
        const at = yield* setupCompletingDeploy()

        // Wrong tag (v0.9.0 was not published by publisherId).
        yield* expectRefused(
          at.deploying,
          { tag: 'v0.9.0', target: 'staging', step: 'run/wrong-tag' },
          'the Mission is completed'
        )

        // Empty tag.
        yield* expectRefused(
          at.deploying,
          { tag: '', target: 'staging', step: 'run/empty-tag' },
          'the Mission is completed'
        )

        // Wrong repository.
        const otherRepo = yield* repositoryOf(['staging'])
        const wrongRepoDeploy = yield* deployOf({ repoBindingId: otherRepo, missionId: at.missionId })

        yield* below(wrongRepoDeploy.runId, at.publisherId)
        yield* expectRefused(wrongRepoDeploy, { target: 'staging' }, 'the Mission is completed')

        // Stopping the parent pm:release closes the grant immediately.
        yield* inStore(store => store.stop(at.publisherId, 'Canceled by operator'))

        const [closed] = yield* inDb(db =>
          db.select().from(missionDeliveryGrants).where(eq(missionDeliveryGrants.id, at.grantId))
        )

        expect(closed).toMatchObject({ revokedByUserId: null, revokedReason: 'The Mission ended' })
        expect(closed?.revokedAt).not.toBeNull()
      })
    )
  })
})
