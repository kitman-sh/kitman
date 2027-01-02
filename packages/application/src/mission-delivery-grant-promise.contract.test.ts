import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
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
  events as recordedEvents,
  members,
  missions,
  organizations,
  releaseCommits,
  releases,
  repoBindings,
  runnerReplicas,
  runners,
  runVerifications,
  tasks,
  teamDeliverySettings,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { MissionCommands, MissionQueries, type MissionDeliveryGrantSet } from '@kitman/tasks/application'
import { MissionId, UserId } from '@kitman/tasks/domain'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { EventServiceLive } from './event.service'
import { ExternalEffectLedgerLive } from './external-effect-ledger'
import { ForgeWrites, HostEffects, HostEffectsLive, type RunChangeRequests, type RunReleases } from './host-effect'
import { ProgramEventsLive } from './program-events'
import { ProgramRunStore, ProgramRunStoreLive, type ProgramLease } from './program-run.store'
import { ReleaseHistories } from './release-records'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `mission-grant-promise-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const lead = UserId.make(`${id}-lead`)

const runnerId = `${id}-runner`

const replicaId = `${id}-replica`

const sha = (seed: string) => digestSha256(`${id}:${seed}`, 'hex').slice(0, 40)

const ago = (minutes: number) => toDate(wallClockMillis() - minutes * 60_000)

const deployCapabilities = ['ask', 'verify', 'run_command', 'publish_release']

const releaseCapabilities = [...deployCapabilities, 'call']

const conductorCapabilities = ['ask', 'merge_change_request', 'read_change_request']

const inputOf = (...properties: readonly string[]) => ({
  type: 'object',
  properties: Object.fromEntries(properties.map(name => [name, { type: 'string' }]))
})

const manifests = [
  {
    id: 'pm-mission',
    capabilities: [...new Set(['read_mission', ...releaseCapabilities, ...conductorCapabilities])],
    checkout: 'none'
  },
  { id: 'conductor', capabilities: conductorCapabilities, checkout: 'none', input: inputOf('changeRequestId') },
  {
    id: 'release',
    capabilities: releaseCapabilities,
    checkout: 'none',
    input: inputOf('repoBindingId', 'revision')
  },
  {
    id: 'deploy',
    capabilities: deployCapabilities,
    checkout: 'read',
    input: inputOf('repoBindingId', 'tag', 'target')
  }
]

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const times = { createdAt: now, updatedAt: now }

  yield* db.insert(organizations).values({ id: workspaceId, name: id, slug: workspaceId, createdAt: now })
  yield* db.insert(users).values({ id: lead, name: 'Ada', email: `${lead}@example.com` })
  yield* db.insert(members).values({ id: `${lead}-member`, organizationId: workspaceId, userId: lead, createdAt: now })
  yield* seedTeam(db, { workspaceId, teamId, key: 'GAT' })
  yield* db
    .insert(teamDeliverySettings)
    .values({ teamId, workspaceId, delivery: 'gated' })
    .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { delivery: 'gated' } })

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

  for (const manifest of manifests)
    yield* deployedLoop({
      workspaceId,
      digest: digestSha256(`${id}:${manifest.id}`, 'hex'),
      loopSlug: manifest.id,
      manifest,
      bundle: manifest.id
    })
})

const mergeRevisionOf = (number: string) => sha(`merge-${number}`)

/** A forge that merges and tags what it is told to. */
const forge = () => {
  const merged: string[] = []
  const tagged = new Map<string, string>()
  const unused = () => Effect.die(new Error('This test merges and tags alone'))
  const account = { adapterVersion: 'gitlab.v1', accountScopeDigest: digestSha256(id, 'hex') } as const

  const requests: RunChangeRequests = {
    ...account,
    repositoryId: Effect.succeed('42'),
    merge: ({ number }) =>
      Effect.sync(() => {
        merged.push(number)

        return { status: 'merged' as const, revision: mergeRevisionOf(number) }
      }),
    findMerge: ({ number }) =>
      Effect.sync(() => (merged.includes(number) ? { revision: mergeRevisionOf(number) } : null)),
    mergeQueue: () => Effect.succeed({ available: false, queued: false, draft: false }),
    dequeue: unused,
    pipeline: () => Effect.succeed({ head: sha('head'), jobs: [] }),
    parents: () => Effect.succeed([]),
    contains: () => Effect.succeed(false),
    enqueue: unused,
    changedFiles: unused,
    diffStat: unused,
    filesAt: unused,
    textAt: unused,
    describe: unused,
    open: unused,
    find: unused,
    rewrite: unused,
    close: unused,
    rerunFailed: unused,
    rerunAt: unused,
    deleteBranch: unused,
    branchHead: unused,
    ensureBranch: unused,
    openBetween: unused,
    includes: unused,
    pipelineAt: unused,
    checksRequired: unused,
    requiredChecks: unused,
    unsignedCommits: unused,
    checksAt: unused,
    reviewThreads: unused,
    openBy: unused
  }

  const releaseOf = (tag: string, revision: string) => ({
    tag,
    revision,
    url: `https://gitlab.com/acme/platform/-/releases/${tag}`
  })

  const writer: RunReleases = {
    ...account,
    publish: ({ tag, ref }) =>
      Effect.sync(() => {
        tagged.set(tag, ref)

        return releaseOf(tag, ref)
      }),
    find: ({ tag }) =>
      Effect.sync(() => {
        const revision = tagged.get(tag)

        return revision === undefined ? null : releaseOf(tag, revision)
      }),
    tagged: () => Effect.succeed(null),
    listTags: () => Effect.sync(() => Object.fromEntries(tagged.entries())),
    releaseCommand: () => Effect.succeed({ status: 'none' as const })
  }

  return {
    merged,
    tagged,
    layer: Layer.succeed(ForgeWrites)({
      comments: unused,
      changeRequests: () => Effect.succeed(requests),
      releases: () => Effect.succeed(writer),
      configuration: unused
    })
  }
}

contract("a person lets the PM deliver one Mission's work, as far as they allow and no further", () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))
  const host = forge()

  const events = EventServiceLive.pipe(
    Layer.provide(Layer.mergeAll(ProgramEventsLive.pipe(Layer.provide(database)), database))
  )

  const histories = Layer.succeed(ReleaseHistories)({
    of: () =>
      Effect.succeed({
        tags: () => Effect.succeed([{ name: 'v1.0.0', commit: sha('v1.0.0') }]),
        resolve: ref => Effect.succeed(host.tagged.get(ref) ?? null),
        reaches: () => Effect.succeed(true),
        commits: (_, at) => Effect.succeed({ commits: [at], complete: true })
      })
  })

  const runtime = ManagedRuntime.make(
    Layer.provideMerge(
      HostEffectsLive,
      Layer.mergeAll(
        Layer.provideMerge(ProgramRunStoreLive, database),
        ExternalEffectLedgerLive.pipe(Layer.provide(database)),
        host.layer,
        histories,
        events
      )
    )
  )

  const run = <A, E>(
    effect: Effect.Effect<A, E, ProgramRunStore | HostEffects | KitmanDb | MissionCommands | MissionQueries>
  ) => Effect.promise(() => runtime.runPromise(effect))

  /** An effect of `run`, failing with the message it was refused with. */
  const attempted = <A>(effect: Effect.Effect<A>) =>
    Effect.catchDefect(effect, refused => Effect.fail(refused instanceof Error ? refused.message : String(refused)))

  const inDb = <A, E>(use: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => run(Effect.flatMap(KitmanDb, use))

  const inStore = <A, E>(use: (store: ProgramRunStore['Service']) => Effect.Effect<A, E>) =>
    run(Effect.flatMap(ProgramRunStore, use))

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => runtime.dispose())

  const leaseOf = (runId: string) =>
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

  /** A Mission Ada leads under `manual` releases, in a repository whose stage and production run v1.0.0, and its PM. */
  const missionWithPm = Effect.gen(function* () {
    const missionId = MissionId.make(createId())
    const repoBindingId = createId()
    const releaseId = createId()

    yield* inDb(db =>
      Effect.gen(function* () {
        yield* db.insert(repoBindings).values({
          id: repoBindingId,
          workspaceId,
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: id,
          name: repoBindingId,
          defaultTargetBranch: 'main',
          deployTargetsJson: ['stage', 'production']
        })
        yield* db.insert(missions).values({
          id: missionId,
          workspaceId,
          name: missionId,
          status: 'active',
          releaseTrigger: 'manual',
          leadId: lead
        })
        yield* db.insert(releases).values({
          id: releaseId,
          workspaceId,
          teamId,
          repoBindingId,
          tag: 'v1.0.0',
          version: '1.0.0',
          prerelease: false,
          revision: sha('v1.0.0'),
          source: 'forge',
          state: 'read',
          publishedAt: ago(60)
        })
        yield* db.insert(releaseCommits).values({ releaseId, revision: sha('v1.0.0') })
        yield* db.insert(deploys).values(
          ['stage', 'production'].map(target => ({
            id: createId(),
            workspaceId,
            teamId,
            repoBindingId,
            target,
            tag: 'v1.0.0',
            revision: sha('v1.0.0'),
            status: 'deployed' as const,
            source: 'event' as const,
            sourceKey: createId(),
            deployedAt: ago(50)
          }))
        )
      })
    )

    const pm = yield* inStore(store =>
      store.admit({
        workspaceId,
        teamId,
        loop: 'pm-mission',
        input: {},
        actor: { actorType: 'human', actorId: lead },
        requestedByUserId: lead,
        missionId
      })
    )

    return { missionId, repoBindingId, pm: yield* leaseOf(pm.id) }
  })

  type Mission = Effect.Success<typeof missionWithPm>

  const ofLead = ({ missionId }: Pick<Mission, 'missionId'>) => ({
    workspaceId,
    projectId: missionId,
    actor: { type: 'human', id: lead } as const
  })

  const allow = (mission: Mission, grant: typeof MissionDeliveryGrantSet.Type) =>
    run(Effect.flatMap(MissionCommands, commands => commands.setDeliveryGrant({ ...ofLead(mission), ...grant })))

  const revoke = (mission: Mission) =>
    run(Effect.flatMap(MissionCommands, commands => commands.revokeDeliveryGrant(ofLead(mission))))

  /** What each act came to, newest first. */
  const actsOf = ({ missionId }: Mission) =>
    Effect.map(
      run(Effect.flatMap(MissionQueries, queries => queries.deliveryGrantActs({ workspaceId, projectId: missionId }))),
      ({ items }) =>
        items.map(({ act, outcome, deployTarget }) =>
          [act, ...(deployTarget === undefined ? [] : [deployTarget]), outcome].join(' ')
        )
    )

  const started = ({ missionId, pm }: Mission, loop: string, input: JsonObject) =>
    Effect.gen(function* () {
      const { runId } = yield* inStore(store => store.startRun(pm, { step: createId(), loop, input, missionId }))

      return yield* leaseOf(runId)
    })

  let numbered = 0

  /** An open ChangeRequest into the default branch, for a Task of the Mission. */
  const workOf = ({ missionId, repoBindingId }: Mission) =>
    Effect.gen(function* () {
      const changeRequestId = createId()
      const taskId = createId()
      const number = ++numbered

      yield* inDb(db =>
        Effect.gen(function* () {
          yield* seedTask(db, {
            id: taskId,
            workspaceId,
            teamId,
            key: 'GAT',
            number,
            title: `GAT-${number}`,
            state: 'Done'
          })
          yield* db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))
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
            externalId: String(number),
            title: `GAT-${number}`,
            sourceBranch: `fix/${number}`,
            targetBranch: 'main',
            status: 'open',
            lastObservedAt: ago(1),
            createdByActorType: 'agent',
            createdByActorId: 'run:build'
          })
          yield* db.insert(changeRequestTasks).values({
            changeRequestId,
            taskId,
            workspaceId,
            linkedByActorType: 'agent',
            linkedByActorId: 'run:build'
          })
        })
      )

      return { changeRequestId, revision: mergeRevisionOf(String(number)) }
    })

  const merging = (mission: Mission, changeRequestId: string) =>
    Effect.gen(function* () {
      const conductor = yield* started(mission, 'conductor', { changeRequestId })

      const merge = run(
        Effect.flatMap(HostEffects, effects =>
          effects.merge(conductor, { step: 'landed/merge', changeRequestId, head: sha('head') })
        )
      )

      return { conductor, merge }
    })

  const landed = (mission: Mission) =>
    Effect.gen(function* () {
      const { changeRequestId, revision } = yield* workOf(mission)
      const { conductor, merge } = yield* merging(mission, changeRequestId)

      expect(yield* merge).toEqual({ status: 'merged', revision })
      yield* inStore(store => store.finish(conductor, { status: 'completed', output: { status: 'merged', revision } }))

      return revision
    })

  const tagging = ({ repoBindingId, ...mission }: Mission, revision: string, tag: string, previousTag: string) =>
    Effect.gen(function* () {
      const release = yield* started({ repoBindingId, ...mission }, 'release', { repoBindingId, revision })

      const publish = run(
        Effect.flatMap(HostEffects, effects =>
          effects.release(release, { step: 'publish/tag', tag, revision, title: tag, notes: '- Faster', previousTag })
        )
      )

      return { release, publish }
    })

  const claimNext = inStore(store =>
    store.claimVerification({
      workspaceId,
      teamIds: [teamId],
      runnerId,
      runnerReplicaId: replicaId,
      capacitySlot: createId(),
      idempotencyKey: createId(),
      personalOwnerUserId: lead,
      pool: 'compute',
      deploys: true,
      runsCommands: true,
      readsProfiles: true
    })
  )

  /** Has the Release call Deploy for `target`, and offers the `deploy` command to a Runner. */
  const deploying = ({ repoBindingId }: Mission, release: ProgramLease, tag: string, target: string) =>
    Effect.gen(function* () {
      const child = yield* inStore(store =>
        store.admitChild(release, {
          step: `deploy:${target}`,
          loop: 'deploy',
          input: { repoBindingId, tag, target },
          deferredName: `call/deploy:${target}`
        })
      )

      const deploy = yield* leaseOf(child.runId)

      const { verificationId } = yield* inStore(store =>
        store.startVerification(deploy, {
          step: 'run/command',
          deferredName: 'command/run/command',
          command: { run: 'deploy', args: [tag], env: { KITMAN_DEPLOY_TARGET: target } }
        })
      )

      const claim = yield* claimNext

      const [verification] = yield* inDb(db =>
        db
          .select({ status: runVerifications.status, summary: runVerifications.failureSummary })
          .from(runVerifications)
          .where(eq(runVerifications.id, verificationId))
      )

      return { deploy, verificationId, claim, verification }
    })

  const landMergedOf = ({ missionId }: Mission) =>
    Effect.map(
      inDb(db =>
        db
          .select({ correlation: recordedEvents.correlationJson, data: recordedEvents.payloadJson })
          .from(recordedEvents)
          .where(and(eq(recordedEvents.workspaceId, workspaceId), eq(recordedEvents.eventType, 'mission.land_merged')))
      ),
      rows => rows.flatMap(({ correlation, data }) => (correlation?.missionId === missionId ? [data] : []))
    )

  it.effect('lands, tags and deploys to stage by itself, and never to production', () =>
    Effect.gen(function* () {
      const mission = yield* missionWithPm
      const { missionId, repoBindingId, pm } = mission

      yield* allow(mission, { ceiling: 'deploy', deployTargets: ['stage'] })

      const revision = yield* landed(mission)

      expect(yield* landMergedOf(mission)).toMatchObject([
        { repoBindingId, revision, releaseTrigger: 'manual', alreadyReleased: false }
      ])
      expect(yield* inStore(store => store.getMission(pm, missionId))).toMatchObject({
        deliveryGrant: { ceiling: 'deploy', deployTargets: ['stage'] },
        repositoryDeployTargets: [{ repoBindingId, deployTargets: ['stage', 'production'] }]
      })

      const { release, publish } = yield* tagging(mission, revision, 'v1.1.0', 'v1.0.0')

      expect(yield* publish).toMatchObject({ tag: 'v1.1.0', revision })

      const stage = yield* deploying(mission, release, 'v1.1.0', 'stage')

      expect(stage.claim?.verification.id).toBe(stage.verificationId)
      yield* inStore(store =>
        store.recordDeploy(stage.deploy, {
          step: 'record/deploy',
          target: 'stage',
          tag: 'v1.1.0',
          status: 'deployed'
        })
      )

      const production = yield* deploying(mission, release, 'v1.1.0', 'production')

      expect(production.claim).toBeUndefined()
      expect(production.verification).toMatchObject({
        status: 'failed',
        summary: expect.stringContaining('does not cover the Deploy Target production')
      })
      expect(yield* actsOf(mission)).toEqual([
        'deploy production refused',
        'deploy stage deployed',
        'tag tagged',
        'merge merged'
      ])
    })
  )

  it.effect('stops at once where the person lowers the grant, and altogether when they end it', () =>
    Effect.gen(function* () {
      const mission = yield* missionWithPm

      yield* allow(mission, { ceiling: 'tag' })
      const { publish } = yield* tagging(mission, yield* landed(mission), 'v1.1.0', 'v1.0.0')

      yield* allow(mission, { ceiling: 'merge' })
      host.tagged.clear()

      expect(yield* Effect.flip(attempted(publish))).toContain('goes up to merge, not tag')
      expect(host.tagged.size).toBe(0)

      const { changeRequestId } = yield* workOf(mission)
      const { merge } = yield* merging(mission, changeRequestId)
      const mergedBefore = host.merged.length

      yield* revoke(mission)

      expect(yield* Effect.flip(attempted(merge))).toContain("the Mission's delivery grant was revoked")
      expect(host.merged.length).toBe(mergedBefore)
      expect(yield* actsOf(mission)).toEqual(['merge refused', 'tag refused', 'merge merged'])
    })
  )

  it.effect("leaves another Mission's work to a person", () =>
    Effect.gen(function* () {
      const granted = yield* missionWithPm
      const other = yield* missionWithPm

      yield* allow(granted, { ceiling: 'deploy', deployTargets: ['stage'] })

      const { changeRequestId } = yield* workOf(other)
      const ungranted = yield* merging(other, changeRequestId)
      const mergedBefore = host.merged.length

      expect(yield* Effect.flip(attempted(ungranted.merge))).toContain('the Mission has no delivery grant')
      expect(yield* actsOf(granted)).toEqual([])

      const reaching = yield* merging(granted, changeRequestId)

      expect(yield* Effect.flip(attempted(reaching.merge))).toContain(
        `work outside this Mission (Tasks: 1 in the Mission "${other.missionId}")`
      )
      expect(host.merged.length).toBe(mergedBefore)
      expect(yield* actsOf(granted)).toEqual(['merge refused'])
    })
  )
})
