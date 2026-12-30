import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, releaseCommandName, type ReleaseShippedCommits } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import { TestFailure } from '@kitman/core/test-failure'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  changeRequests,
  changeRequestTasks,
  members,
  missionDeliveryGrantActs,
  missionDeliveryGrants,
  missions,
  organizations,
  questions,
  releaseCommits,
  releases,
  repoBindings,
  runnerReplicas,
  runners,
  runs,
  runVerifications,
  tasks,
  teamDeliverySettings,
  users,
  visions,
  workUnits
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import type { Notifications } from '@kitman/tasks/application'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Result from 'effect/Result'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { DeliveryGrantRequired } from './errors'
import { EventServiceLive } from './event.service'
import { ExternalEffectLedgerLive } from './external-effect-ledger'
import { ForgeProviderError, type RunRelease } from './forge-errors'
import { ForgeWrites, HostEffects, HostEffectsLive, type RunReleases } from './host-effect'
import { MissionReleases, MissionReleasesLive } from './mission-delivery'
import { releaseCarriesOtherMissionsIn, settleCommandReleaseTagActIn } from './mission-delivery-grant'
import { verifyCommandRelease } from './program-run/forge-effects'
import { ProgramEventsLive } from './program-events'
import { ProgramRunStore, ProgramRunStoreLive, type ProgramLease } from './program-run.store'
import { releaseFinishedIn } from './release-events'
import { ReleaseHistories, type ReleaseHistory } from './release-records'
import { RunOperations, RunOperationsLive } from './run-operations'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `mission-grant-tag-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const gatedTeam = `${id}-gated`

const autoTeam = `${id}-auto`

/** In full auto, with releases that wait for nobody. */
const flowingTeam = `${id}-flowing`

const person = `${id}-person`

const runnerId = `${id}-runner`

const replicaId = `${id}-replica`

const sha = (seed: string) => digestSha256(`${id}:${seed}`, 'hex').slice(0, 40)

const head = sha('head')

const ago = (minutes: number) => toDate(wallClockMillis() - minutes * 60_000)

const releaseManifest = {
  id: 'release',
  title: 'Release',
  capabilities: ['ask', 'publish_release', 'run_command'],
  checkout: 'none',
  input: {
    type: 'object',
    properties: {
      repoBindingId: { type: 'string' },
      releaseScope: { type: 'object' },
      closesMission: { type: 'boolean' }
    }
  },
  output: { type: 'object' },
  offers: [{ id: 'retry', title: 'Retry', loop: 'release' }],
  when: [
    {
      name: 'release-due',
      event: 'release.due',
      input: { closesMission: 'closesMission', releaseScope: 'releaseScope', repoBindingId: 'repoBindingId' }
    }
  ]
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
  yield* deployedLoop({
    workspaceId,
    digest: digestSha256(`${id}:release`, 'hex'),
    loopSlug: 'release',
    manifest: releaseManifest,
    bundle: 'release'
  })
})

/** A forge that tags what it is told to, looking at Kitman's acts as each write reaches it. */
const forge = (seen: Effect.Effect<void, Error>) => {
  const published: (RunRelease & { readonly marker: string; readonly ref: string })[] = []
  /** Tags made outside Kitman, with their commits. */
  const byHand = new Map<string, string>()

  const behaviour = {
    /** The forge tags, then the connection closes before it answers. */
    loseResponse: false,
    /** The connection closes before the tag reaches the forge. */
    unreached: false,
    refuse: false
  }

  const lost = new TestFailure({ message: 'The connection closed before the forge answered' })
  const unused = () => Effect.die(new Error('This test tags alone'))

  const writer: RunReleases = {
    adapterVersion: 'gitlab.v1',
    accountScopeDigest: digestSha256(id, 'hex'),
    publish: ({ tag, ref, effectMarker }) =>
      Effect.gen(function* () {
        if (behaviour.unreached) return yield* lost
        yield* seen

        if (behaviour.refuse) return yield* new ForgeProviderError('GITLAB_HTTP_403', 'Tags are protected')
        const release = { tag, revision: ref, url: `https://gitlab.com/acme/platform/-/releases/${tag}` }

        published.push({ ...release, ref, marker: effectMarker })

        return behaviour.loseResponse ? yield* lost : release
      }),
    find: ({ tag, effectMarker }) =>
      Effect.sync(() => {
        const found = published.find(entry => entry.tag === tag && entry.marker === effectMarker)

        return found === undefined ? null : { tag, revision: found.revision, url: found.url }
      }),
    tagged: ({ tag }) =>
      Effect.sync(() => {
        const revision = byHand.get(tag)

        return revision === undefined ? null : { revision }
      }),
    listTags: () =>
      Effect.sync(() =>
        Object.fromEntries([...byHand.entries(), ...published.map(entry => [entry.tag, entry.revision] as const)])
      ),
    releaseCommand: () => Effect.succeed({ status: 'none' as const })
  }

  return {
    published,
    byHand,
    behaviour,
    layer: Layer.succeed(ForgeWrites)({
      comments: unused,
      changeRequests: unused,
      releases: () => Effect.succeed(writer),
      configuration: unused
    })
  }
}

type History = {
  readonly tags: Map<string, string>
  /** The commits each `base..head` lists; `base` is empty for a history with none. */
  readonly commits: Map<string, readonly string[]>
  readonly heads: Map<string, string>
  /** The tagged commits a revision reaches; all of them when left out. */
  unreachable: ReadonlySet<string>
  complete: boolean
  unreadable: boolean
  readonly asked: string[]
  /** How often Kitman read anything of it. */
  reads: number
}

/** Each repository's history, by its RepoBinding. */
const forgeHistories = () => {
  const histories = new Map<string, History>()

  const of = (repoBindingId: string) => {
    const known = histories.get(repoBindingId)

    if (known !== undefined) return known

    const made: History = {
      tags: new Map([['1.0.0', sha('1.0.0')]]),
      commits: new Map(),
      heads: new Map(),
      unreachable: new Set(),
      complete: true,
      unreadable: false,
      asked: [],
      reads: 0
    }

    histories.set(repoBindingId, made)

    return made
  }

  const reader = (history: History): ReleaseHistory => {
    const read = <A>(value: () => A) =>
      Effect.suspend(() => {
        history.reads += 1

        return history.unreadable
          ? Effect.fail(new TestFailure({ message: 'The forge does not answer' }))
          : Effect.sync(value)
      })

    return {
      tags: () => read(() => [...history.tags].map(([name, commit]) => ({ name, commit }))),
      resolve: ref => read(() => history.heads.get(ref) ?? history.tags.get(ref) ?? null),
      reaches: (_, ancestor) => read(() => !history.unreachable.has(ancestor)),
      commits: (base, at) =>
        read(() => {
          history.asked.push(`${base ?? ''}..${at}`)

          return { commits: history.commits.get(`${base ?? ''}..${at}`) ?? [at], complete: history.complete }
        })
    }
  }

  return {
    of,
    layer: Layer.succeed(ReleaseHistories)({
      of: ({ repoBindingId }) => Effect.sync(() => reader(of(repoBindingId)))
    })
  }
}

contract("a tag in a Mission, held to the Mission's delivery grant", () => {
  /** The Missions with a `started` tag act as each publish saw them, in a transaction of its own. */
  const seenByForge: string[][] = []

  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))
  const outside = ManagedRuntime.make(database)

  const startedNow = Effect.flatMap(KitmanDb, db =>
    db
      .select({ missionId: missionDeliveryGrantActs.missionId })
      .from(missionDeliveryGrantActs)
      .where(
        and(
          eq(missionDeliveryGrantActs.workspaceId, workspaceId),
          eq(missionDeliveryGrantActs.act, 'tag'),
          eq(missionDeliveryGrantActs.outcome, 'started')
        )
      )
  )

  const host = forge(
    Effect.promise(() => outside.runPromise(startedNow)).pipe(
      Effect.map(started => void seenByForge.push(started.map(({ missionId }) => missionId)))
    )
  )

  const histories = forgeHistories()

  const events = EventServiceLive.pipe(
    Layer.provide(Layer.mergeAll(ProgramEventsLive.pipe(Layer.provide(database)), database))
  )

  const runtime = ManagedRuntime.make(
    Layer.provideMerge(
      Layer.mergeAll(HostEffectsLive, MissionReleasesLive, RunOperationsLive),
      Layer.mergeAll(
        Layer.provideMerge(ProgramRunStoreLive, database),
        ExternalEffectLedgerLive.pipe(Layer.provide(database)),
        host.layer,
        histories.layer,
        events
      )
    )
  )

  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      ProgramRunStore | HostEffects | MissionReleases | RunOperations | KitmanDb | Notifications
    >
  ) => Effect.promise(() => runtime.runPromise(effect))

  const inDb = <A, E>(use: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => run(Effect.flatMap(KitmanDb, use))

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => Promise.all([runtime.dispose(), outside.dispose()]))

  const repositoryOf = Effect.gen(function* () {
    const repoBindingId = createId()
    const now = toDate(wallClockMillis())

    yield* inDb(db =>
      db.insert(repoBindings).values({
        id: repoBindingId,
        workspaceId,
        provider: 'gitlab',
        host: 'gitlab.com',
        owner: id,
        name: repoBindingId,
        defaultTargetBranch: 'main',
        createdAt: now,
        updatedAt: now
      })
    )

    return repoBindingId
  })

  const missionOf = (values: Partial<typeof missions.$inferInsert> = {}) =>
    Effect.gen(function* () {
      const missionId = createId()

      yield* inDb(db =>
        db.insert(missions).values({
          id: missionId,
          workspaceId,
          name: missionId,
          status: 'active',
          releaseTrigger: 'manual',
          ...values
        })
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
          ceiling: 'tag',
          grantedByUserId: person,
          grantedAt: ago(1),
          ...values
        })
      )

      return grantId
    })

  const revoke = (grantId: string) =>
    inDb(db =>
      db
        .update(missionDeliveryGrants)
        .set({ revokedAt: toDate(wallClockMillis()), revokedReason: 'Changed my mind' })
        .where(eq(missionDeliveryGrants.id, grantId))
    )

  let numbered = 0

  const taskOf = (missionId: string | null, teamId = gatedTeam) =>
    Effect.gen(function* () {
      const taskId = createId()
      const number = ++numbered
      const key = teamId === gatedTeam ? 'GAT' : teamId === autoTeam ? 'AUT' : 'FLO'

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

  type Merged = {
    readonly revision: string
    readonly source: string
    readonly target?: string
    readonly minutesAgo: number
    readonly taskId?: string
    readonly values?: Partial<typeof changeRequests.$inferInsert>
  }

  const mergedInto = (
    repoBindingId: string,
    { revision, source, target = 'main', minutesAgo, taskId, values }: Merged
  ) =>
    Effect.gen(function* () {
      const changeRequestId = createId()
      const number = String(++numbered)

      yield* inDb(db =>
        Effect.gen(function* () {
          yield* db.insert(changeRequests).values({
            id: changeRequestId,
            workspaceId,
            teamId: gatedTeam,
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
            createdByActorId: 'run:build',
            ...values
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

  const releasedAs = (repoBindingId: string, tag: string, commits: readonly string[]) =>
    inDb(db =>
      Effect.gen(function* () {
        const releaseId = createId()

        yield* db.insert(releases).values({
          id: releaseId,
          workspaceId,
          teamId: gatedTeam,
          repoBindingId,
          tag,
          version: tag,
          prerelease: tag.includes('-'),
          revision: commits.at(-1) ?? null,
          source: 'forge',
          state: 'read',
          publishedAt: ago(60)
        })
        yield* db.insert(releaseCommits).values(commits.map(revision => ({ releaseId, revision })))

        return releaseId
      })
    )

  const runRow = (runId: string) =>
    Effect.map(
      inDb(db => db.select().from(runs).where(eq(runs.id, runId))),
      ([row]) => {
        if (row === undefined) throw new Error(`No Run ${runId}`)

        return row
      }
    )

  const leaseOf = (runId: string, teamId: string) =>
    run(
      Effect.gen(function* () {
        const store = yield* ProgramRunStore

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

  type Release = {
    readonly missionId?: string
    readonly repoBindingId: string
    readonly teamId?: string
    readonly input?: JsonObject
    readonly actorType?: 'human' | 'delegated_agent'
  }

  /** A Release as admission makes one, under a lease of its program. */
  const releaseOf = ({ missionId, repoBindingId, teamId = gatedTeam, input = {}, actorType = 'human' }: Release) =>
    Effect.gen(function* () {
      const admitted = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.admit({
            workspaceId,
            teamId,
            loop: 'release',
            input: { repoBindingId, ...input },
            actor: { actorType, actorId: person },
            requestedByUserId: person,
            ...(missionId === undefined ? undefined : { missionId })
          })
        )
      )

      return { runId: admitted.id, lease: yield* leaseOf(admitted.id, teamId) }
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

  /** Puts a Release below a Release Set that is started as the Release was, or as `values` say. */
  const inSet = (runId: string, repoBindingId: string, values: Partial<typeof runs.$inferInsert> = {}) =>
    Effect.gen(function* () {
      const { contextJson } = yield* runRow(runId)

      const setId = yield* runBeside(runId, {
        loopId: 'release-set',
        inputJson: { repositories: [{ repoBindingId }] },
        ...values
      })

      if (contextJson === null) throw new Error('The Run has no context')

      yield* inDb(db =>
        db
          .update(runs)
          .set({
            parentRunId: setId,
            contextJson: { ...contextJson, startedBy: { kind: 'run', runId: setId, attended: true } }
          })
          .where(eq(runs.id, runId))
      )

      return setId
    })

  /** Has `runId` started by a PM's Run, for the person it works for, who gave no Input. */
  const byPm = (runId: string) =>
    Effect.gen(function* () {
      const { contextJson, triggerJson } = yield* runRow(runId)
      const pmId = yield* runBeside(runId, { loopId: 'pm-mission', inputJson: {} })

      if (contextJson === null) throw new Error('The Run has no context')

      yield* inDb(db =>
        db
          .update(runs)
          .set({
            startedByRunId: pmId,
            contextJson: { ...contextJson, startedBy: { kind: 'run', runId: pmId, attended: true } },
            triggerJson: { ...triggerJson, metadata: { requestedByUserId: person } }
          })
          .where(eq(runs.id, runId))
      )
    })

  type Answer = NonNullable<(typeof questions.$inferSelect)['answerJson']>

  type Approval = {
    readonly step: string
    readonly value?: string
    readonly head?: string
    readonly by?: Partial<Answer>
  }

  /** A Question of `runId` a signed-in person answered with `Approve`, unless `value` or `by` says otherwise. */
  const answered = (runId: string, { step, value = 'Approve', head: shown, by }: Approval) =>
    inDb(db =>
      db.insert(questions).values({
        id: createId(),
        workspaceId,
        teamId: gatedTeam,
        runId,
        stepKey: step,
        waitId: createId(),
        prompt: 'Publish it?',
        deferredName: createId(),
        responderPolicyJson: { eligibleMemberIds: [person], allowWorkspaceAdmins: true },
        ...(shown === undefined ? undefined : { evidenceJson: { head: shown } }),
        status: 'answered',
        answerJson: {
          value,
          answeredAt: toDate(wallClockMillis()).toISOString(),
          idempotencyKey: createId(),
          ...(by ?? { answeredByUserId: person })
        }
      })
    )

  type Tag = Partial<Parameters<HostEffects['Service']['release']>[1]>

  const tagWith = (lease: ProgramLease, tag: Tag = {}) =>
    run(
      Effect.result(
        Effect.flatMap(HostEffects, effects =>
          effects.release(lease, {
            step: 'publish',
            tag: '1.1.0',
            revision: head,
            title: 'Release',
            notes: '- Faster totals',
            previousTag: '1.0.0',
            ...tag
          })
        )
      )
    )

  const actsOf = (missionId: string) =>
    inDb(db =>
      db
        .select()
        .from(missionDeliveryGrantActs)
        .where(eq(missionDeliveryGrantActs.missionId, missionId))
        .orderBy(missionDeliveryGrantActs.actedAt)
    )

  const recordOf = (repoBindingId: string, tag = '1.1.0') =>
    Effect.map(
      inDb(db =>
        db
          .select()
          .from(releases)
          .where(and(eq(releases.repoBindingId, repoBindingId), eq(releases.tag, tag)))
      ),
      ([row]) => row
    )

  const failureOf = <A, E>(result: Result.Result<A, E>) => Option.getOrUndefined(Result.getFailure(result))

  /** Refused for want of a grant, with nothing sent to the forge since `before` publishes. */
  const expectRefused = (
    result: Effect.Success<ReturnType<typeof tagWith>>,
    before: number,
    why = "needs a person's approval or a live delivery grant"
  ) => {
    const refused = failureOf(result)

    expect(refused).toBeInstanceOf(DeliveryGrantRequired)
    expect(refused).toMatchObject({ code: 'DeliveryGrantRequired', message: expect.stringContaining(why) })
    expect(host.published.length).toBe(before)
  }

  /** The tag reached the forge and nothing was recorded of any grant. */
  const expectNoGrantNeeded = (missionId: string, result: Effect.Success<ReturnType<typeof tagWith>>) =>
    Effect.gen(function* () {
      expect(result).toMatchObject({ success: { revision: head } })
      expect(yield* actsOf(missionId)).toEqual([])
    })

  /** A Mission with a grant up to `tag`, and a Release of it in a repository of its own. */
  const granted = (options: { readonly input?: JsonObject; readonly teamId?: string } = {}) =>
    Effect.gen(function* () {
      const repoBindingId = yield* repositoryOf
      const missionId = yield* missionOf()
      const grantId = yield* grantOf(missionId)
      const release = yield* releaseOf({ missionId, repoBindingId, ...options })

      return { repoBindingId, missionId, grantId, history: histories.of(repoBindingId), ...release }
    })

  describe('under a live grant', () => {
    it.effect.each(['tag', 'deploy'] as const)(
      'records the act before the forge tags, how it ended, and what the Release holds, up to %s',
      ceiling =>
        Effect.gen(function* () {
          const repoBindingId = yield* repositoryOf
          const missionId = yield* missionOf()

          const grantId = yield* grantOf(missionId, {
            ceiling,
            deployTargetsJson: ceiling === 'deploy' ? ['production'] : []
          })

          const { runId, lease } = yield* releaseOf({ missionId, repoBindingId })
          const shipped = [sha('one'), head]

          histories.of(repoBindingId).commits.set(`1.0.0..${head}`, shipped)

          expect(yield* tagWith(lease)).toMatchObject({ success: { tag: '1.1.0', revision: head } })
          expect(seenByForge.at(-1)).toContain(missionId)
          expect(yield* actsOf(missionId)).toEqual([
            expect.objectContaining({
              grantId,
              runId,
              stepKey: 'publish',
              act: 'tag',
              outcome: 'tagged',
              repoBindingId,
              tag: '1.1.0',
              revision: head
            })
          ])

          const record = yield* recordOf(repoBindingId)

          expect(record).toMatchObject({ state: 'read', adopted: false, source: 'run', runId })

          const held = yield* inDb(db =>
            db
              .select({ revision: releaseCommits.revision })
              .from(releaseCommits)
              .where(eq(releaseCommits.releaseId, record?.id ?? ''))
          )

          expect(held.map(({ revision }) => revision).toSorted()).toEqual(shipped.toSorted())
        })
    )

    it.effect('settles a tag whose answer was lost once its retry finds it, though the grant was revoked since', () =>
      Effect.gen(function* () {
        const { missionId, grantId, lease } = yield* granted()

        host.behaviour.loseResponse = true
        const lost = yield* tagWith(lease)
        host.behaviour.loseResponse = false

        expect(lost).toMatchObject({ failure: { code: 'effect_unconfirmed' } })
        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'started', revision: null }])

        yield* revoke(grantId)
        const before = host.published.length

        expect(yield* tagWith(lease)).toMatchObject({ success: { revision: head } })
        expect(host.published.length).toBe(before)
        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'tagged', revision: head, grantId }])

        expect(yield* tagWith(lease)).toMatchObject({ success: { revision: head } })
        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'tagged', revision: head, grantId }])
      })
    )

    it.effect('refuses the retry of a tag that never reached the forge once the grant is revoked', () =>
      Effect.gen(function* () {
        const { missionId, grantId, lease } = yield* granted()

        host.behaviour.unreached = true
        yield* tagWith(lease)
        host.behaviour.unreached = false
        yield* revoke(grantId)

        expectRefused(yield* tagWith(lease), host.published.length, 'was revoked')
        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'refused' }])
      })
    )

    it.effect('records as failed a tag the forge refuses', () =>
      Effect.gen(function* () {
        const { missionId, lease } = yield* granted()

        host.behaviour.refuse = true
        const refused = yield* tagWith(lease)
        host.behaviour.refuse = false

        expect(refused).toMatchObject({ failure: { code: 'step_refused' } })
        expect(yield* actsOf(missionId)).toMatchObject([
          { outcome: 'failed', detail: expect.stringContaining('Tags are protected') }
        ])
      })
    )

    it.effect('publishes though the commits cannot be read afterwards, leaving the Release to be read later', () =>
      Effect.gen(function* () {
        const { repoBindingId, history, runId, lease } = yield* granted()

        yield* answered(runId, { step: 'approve/ask' })
        history.unreadable = true

        expect(yield* tagWith(lease)).toMatchObject({ success: { revision: head } })
        expect(yield* recordOf(repoBindingId)).toMatchObject({ state: 'pending' })
      })
    )

    it.effect('tags the commit it checked when only the branch is named, whose head may move meanwhile', () =>
      Effect.gen(function* () {
        const { history, lease } = yield* granted()

        history.heads.set('main', head)

        const tagged = yield* run(
          Effect.flatMap(HostEffects, effects =>
            effects.release(lease, {
              step: 'publish',
              tag: '1.1.0',
              title: 'Release',
              notes: '',
              previousTag: '1.0.0'
            })
          )
        )

        expect(tagged).toMatchObject({ revision: head })
        expect(host.published.at(-1)).toMatchObject({ ref: head })
        expect(history.asked).toContain(`1.0.0..${head}`)
      })
    )
  })

  describe('without one', () => {
    const refusals: readonly (readonly [
      string,
      Partial<typeof missions.$inferInsert>,
      Partial<typeof missionDeliveryGrants.$inferInsert> | undefined
    ])[] = [
      ['goes up to merge, not tag', {}, { ceiling: 'merge' }],
      ['has no delivery grant', {}, undefined],
      ['was revoked', {}, { revokedAt: ago(1) }],
      ['has expired', {}, { expiresAt: ago(1) }],
      ['is completed', { status: 'completed' }, {}],
      ['is canceled', { status: 'canceled' }, {}]
    ]

    it.effect.each(refusals)('refuses, before the forge, what %s', ([why, mission, grant]) =>
      Effect.gen(function* () {
        const repoBindingId = yield* repositoryOf
        const missionId = yield* missionOf(mission)

        if (grant !== undefined) yield* grantOf(missionId, grant)

        const { lease } = yield* releaseOf({ missionId, repoBindingId })

        expectRefused(yield* tagWith(lease), host.published.length, why)
        expect(yield* actsOf(missionId)).toMatchObject([
          { act: 'tag', tag: '1.1.0', outcome: 'refused', detail: expect.stringContaining(why) }
        ])
        expect(yield* recordOf(repoBindingId)).toBeUndefined()
        expect(histories.of(repoBindingId).reads).toBe(0)
      })
    )

    it.effect('tags for a Run in no Mission, and for a Team in full auto whose releases are not manual', () =>
      Effect.gen(function* () {
        const unscoped = yield* releaseOf({ repoBindingId: yield* repositoryOf })

        expect(yield* tagWith(unscoped.lease)).toMatchObject({ success: { revision: head } })

        const missionId = yield* missionOf({ releaseTrigger: 'mission' })
        const flowing = yield* releaseOf({ missionId, repoBindingId: yield* repositoryOf, teamId: autoTeam })

        yield* expectNoGrantNeeded(missionId, yield* tagWith(flowing.lease))
      })
    )
  })

  describe('a tag already on the repository', () => {
    it.effect('is recorded as adopted though no webhook came first, and needs no grant', () =>
      Effect.gen(function* () {
        const repoBindingId = yield* repositoryOf
        const missionId = yield* missionOf()
        const { runId, lease } = yield* releaseOf({ missionId, repoBindingId })
        const tag = `9.0.${++numbered}`

        host.byHand.set(tag, head)
        yield* run(
          Effect.flatMap(HostEffects, effects =>
            effects.recordRelease(lease, { step: 'adopt', tag, revision: head, title: tag, notes: '' })
          )
        )

        expect(yield* recordOf(repoBindingId, tag)).toMatchObject({ adopted: true, source: 'run', runId })
        expect(yield* actsOf(missionId)).toEqual([])
      })
    )

    it.effect("is a published one again once a Run's publish takes over the webhook's record of it", () =>
      Effect.gen(function* () {
        const { repoBindingId, runId, lease } = yield* granted()

        yield* inDb(db =>
          db.insert(releases).values({
            id: createId(),
            workspaceId,
            repoBindingId,
            tag: '1.1.0',
            version: '1.1.0',
            prerelease: false,
            source: 'forge',
            adopted: true,
            publishedAt: ago(1)
          })
        )
        yield* tagWith(lease)

        expect(yield* recordOf(repoBindingId)).toMatchObject({ adopted: false, source: 'run', runId })
      })
    )
  })

  describe("another Mission's work", () => {
    const land = sha('land')
    const direct = sha('direct')

    /** Another Mission's Task on its integration branch, which a ChangeRequest of no Task then landed on `main`. */
    const integrated = (repoBindingId: string) =>
      Effect.gen(function* () {
        const taskId = yield* taskOf(yield* missionOf({ name: 'Billing' }))

        yield* mergedInto(repoBindingId, {
          revision: direct,
          source: 'feature/invoice',
          target: 'mission/billing',
          minutesAgo: 30,
          taskId
        })
        yield* mergedInto(repoBindingId, { revision: land, source: 'mission/billing', minutesAgo: 20 })
      })

    it.effect.each([
      ['with a merge commit', [direct, land, head]],
      ['squashed or rebased', [land, head]]
    ] as const)('is refused when its integration branch landed %s', ([, commits]) =>
      Effect.gen(function* () {
        const { repoBindingId, missionId, history, lease } = yield* granted()

        yield* integrated(repoBindingId)
        history.commits.set(`1.0.0..${head}`, commits)

        expectRefused(yield* tagWith(lease), host.published.length, '1 in the Mission "Billing"')
        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'refused', act: 'tag' }])
      })
    )

    it.effect(
      'passes once a full Release shipped it, though its shared branch lands again, but not for a candidate',
      () =>
        Effect.gen(function* () {
          const { repoBindingId, missionId, history, lease } = yield* granted()
          const firstLanding = sha('develop-1')
          const secondLanding = sha('develop-2')

          yield* mergedInto(repoBindingId, {
            revision: sha('theirs'),
            source: 'feature/theirs',
            target: 'develop',
            minutesAgo: 50,
            taskId: yield* taskOf(yield* missionOf())
          })
          yield* mergedInto(repoBindingId, { revision: firstLanding, source: 'develop', minutesAgo: 40 })
          yield* mergedInto(repoBindingId, {
            revision: sha('ours'),
            source: 'feature/ours',
            target: 'develop',
            minutesAgo: 30,
            taskId: yield* taskOf(missionId)
          })
          yield* mergedInto(repoBindingId, { revision: secondLanding, source: 'develop', minutesAgo: 20 })
          history.commits.set(`1.0.0..${head}`, [secondLanding, head])

          yield* releasedAs(repoBindingId, '1.0.0-rc.1', [firstLanding])
          expectRefused(yield* tagWith(lease, { step: 'early' }), host.published.length)

          yield* releasedAs(repoBindingId, '1.0.0', [firstLanding])
          expect(yield* tagWith(lease)).toMatchObject({ success: { revision: head } })
        })
    )

    it.effect('does not hold back a tag that ships none of it, or whose ChangeRequest was reverted or unlinked', () =>
      Effect.gen(function* () {
        const { repoBindingId, missionId, history, lease } = yield* granted()
        const theirs = yield* missionOf()
        const unlinked = yield* taskOf(theirs)

        yield* integrated(repoBindingId)
        yield* mergedInto(repoBindingId, {
          revision: sha('ours'),
          source: 'feature/ours',
          minutesAgo: 10,
          taskId: yield* taskOf(missionId)
        })
        yield* mergedInto(repoBindingId, {
          revision: sha('reverted'),
          source: 'feature/reverted',
          minutesAgo: 10,
          taskId: yield* taskOf(theirs),
          values: { revertedAt: ago(5) }
        })
        yield* mergedInto(repoBindingId, {
          revision: sha('unlinked'),
          source: 'feature/unlinked',
          minutesAgo: 10,
          taskId: unlinked
        })
        yield* inDb(db =>
          db
            .update(changeRequestTasks)
            .set({ unlinkedAt: ago(5) })
            .where(eq(changeRequestTasks.taskId, unlinked))
        )
        history.commits.set(`1.0.0..${head}`, [sha('ours'), sha('reverted'), sha('unlinked'), head])

        expect(yield* tagWith(lease)).toMatchObject({ success: { revision: head } })
      })
    )

    it.effect("holds a Task in no Mission back unless its Team's own releases wait for nobody", () =>
      Effect.gen(function* () {
        const { repoBindingId, history, lease } = yield* granted()

        yield* mergedInto(repoBindingId, {
          revision: sha('flowing'),
          source: 'feature/flowing',
          minutesAgo: 10,
          taskId: yield* taskOf(null, flowingTeam)
        })
        history.commits.set(`1.0.0..${head}`, [sha('flowing'), head])
        expect(yield* tagWith(lease)).toMatchObject({ success: { revision: head } })

        yield* mergedInto(repoBindingId, {
          revision: sha('loose'),
          source: 'feature/loose',
          minutesAgo: 10,
          taskId: yield* taskOf(null, autoTeam)
        })
        history.tags.set('1.1.0', sha('1.1.0'))
        history.commits.set(`1.1.0..${head}`, [sha('loose'), head])
        expectRefused(
          yield* tagWith(lease, { step: 'next', tag: '1.2.0', previousTag: '1.1.0' }),
          host.published.length,
          '1 in no Mission'
        )
      })
    )

    it.effect('is refused when the Release Scope names it, though no commit does', () =>
      Effect.gen(function* () {
        const theirs = yield* taskOf(yield* missionOf({ name: 'Search' }))

        const { lease } = yield* granted({
          input: { releaseScope: { tasks: [{ id: theirs, key: 'GAT-1', title: 'Search' }] } }
        })

        expectRefused(yield* tagWith(lease), host.published.length, '1 in the Mission "Search"')
      })
    )

    it.effect.each(['incomplete', 'unreadable'] as const)('is taken to be there when the commits are %s', how =>
      Effect.gen(function* () {
        const { history, lease } = yield* granted()

        if (how === 'incomplete') history.complete = false
        else history.unreadable = true

        expectRefused(
          yield* tagWith(lease),
          host.published.length,
          how === 'incomplete' ? 'could not read the full range of commits' : 'could not tell which commits it ships'
        )
      })
    )

    it.effect('is looked for since the newest full tag the commit reaches when no previous tag is given', () =>
      Effect.gen(function* () {
        const { repoBindingId, history, lease } = yield* granted()

        yield* integrated(repoBindingId)
        history.tags.set('1.0.9', sha('1.0.9'))
        history.tags.set('1.1.0-rc.1', sha('1.1.0-rc.1'))
        history.unreachable = new Set([sha('1.0.9')])
        history.commits.set(`1.0.0..${head}`, [land, head])

        expectRefused(yield* tagWith(lease, { previousTag: undefined }), host.published.length, 'Billing')
        expect(history.asked).toEqual([`1.0.0..${head}`])
      })
    )

    it.effect.each([
      ['the commit itself', { previousTag: head }],
      ['a branch', { previousTag: 'main' }],
      ['a later version', { previousTag: '1.2.0' }],
      ['the tag itself', { previousTag: '1.1.0' }],
      ['a version the commit does not reach', { previousTag: '1.0.9' }],
      ['a prerelease', { previousTag: '1.1.0-rc.1' }],
      ['a prerelease, for a prerelease', { tag: '1.1.0-rc.2', previousTag: '1.1.0-rc.1', prerelease: true }],
      ['a full version its forge marks as a prerelease', { previousTag: '1.0.5', prerelease: true }]
    ] as const)(
      'is looked for since the newest full tag the commit reaches when the previous tag names %s',
      ([, tag]) =>
        Effect.gen(function* () {
          const { repoBindingId, history, lease } = yield* granted()

          yield* integrated(repoBindingId)

          for (const name of ['1.0.5', '1.0.9', '1.1.0', '1.1.0-rc.1', '1.2.0']) history.tags.set(name, sha(name))
          history.unreachable = new Set([sha('1.0.9')])
          yield* inDb(db =>
            db.insert(releases).values(
              ['1.0.5', '1.1.0-rc.1'].map(name => ({
                id: createId(),
                workspaceId,
                repoBindingId,
                tag: name,
                version: name,
                prerelease: true,
                source: 'forge' as const,
                publishedAt: ago(60)
              }))
            )
          )
          history.commits.set(`1.0.0..${head}`, [land, head])

          expectRefused(yield* tagWith(lease, tag), host.published.length, 'Billing')
          expect(history.asked).toEqual([`1.0.0..${head}`])
        })
    )

    it.effect('is looked for since an older full version when the previous tag names one', () =>
      Effect.gen(function* () {
        const { repoBindingId, history, lease } = yield* granted()

        yield* integrated(repoBindingId)
        history.tags.set('1.0.9', sha('1.0.9'))
        history.commits.set(`1.0.0..${head}`, [land, head])

        expectRefused(yield* tagWith(lease), host.published.length, 'Billing')
        expect(history.asked).toEqual([`1.0.0..${head}`])
      })
    )

    it.effect.each(['Mission', 'Vision'] as const)('is counted, not named, when its %s is private', hidden =>
      Effect.gen(function* () {
        const { repoBindingId, missionId, history, lease } = yield* granted()
        const visionId = createId()

        yield* inDb(db =>
          db.insert(visions).values({
            id: visionId,
            workspaceId,
            name: `Secret ${visionId}`,
            status: 'active',
            visibility: hidden === 'Vision' ? 'private' : 'workspace'
          })
        )

        const theirs = yield* missionOf({
          name: 'Acquisition',
          visionId,
          visibility: hidden === 'Mission' ? 'private' : 'workspace'
        })

        yield* mergedInto(repoBindingId, {
          revision: sha(`acquired-${visionId}`),
          source: 'feature/acquire',
          minutesAgo: 10,
          taskId: yield* taskOf(theirs)
        })
        history.commits.set(`1.0.0..${head}`, [sha(`acquired-${visionId}`), head])

        const refused = yield* tagWith(lease)
        const [act] = yield* actsOf(missionId)

        expectRefused(refused, host.published.length, '1 in another Mission')
        expect(failureOf(refused)?.message).not.toContain('Acquisition')
        expect(act?.detail).toContain('1 in another Mission')
        expect(act?.detail).not.toContain('Acquisition')
      })
    )

    it.effect('for a deploy, is skipped only when a Release its target runs holds it', () =>
      Effect.gen(function* () {
        const { repoBindingId, missionId } = yield* granted()

        yield* integrated(repoBindingId)
        const undeployed = yield* releasedAs(repoBindingId, '1.0.0', [land])

        const carries = (releaseIds: readonly string[]) =>
          inDb(db =>
            db.transaction(tx =>
              releaseCarriesOtherMissionsIn(tx, {
                workspaceId,
                repoBindingId,
                branches: ['main'],
                missionId,
                commits: [land, head],
                complete: true,
                releaseScope: [],
                skipAlreadyShipped: { kind: 'release_ids', releaseIds }
              })
            )
          )

        expect(yield* carries([])).toContain('Billing')
        expect(yield* carries([undeployed])).toBeUndefined()
      })
    )
  })

  describe('approved by a person', () => {
    /** A Release in a Mission with no grant. */
    const ungranted = Effect.gen(function* () {
      const repoBindingId = yield* repositoryOf
      const missionId = yield* missionOf()

      return { repoBindingId, missionId, ...(yield* releaseOf({ missionId, repoBindingId })) }
    })

    it.effect.each([
      { step: 'approve/ask' },
      { step: 'approve/ask:2' },
      { step: 'approve#2/ask' },
      { step: 'approve#2/ask:3' },
      { step: 'publish/grant-fallback:1.1.0', head },
      { step: 'publish/grant-fallback:1.1.0#2', head: head.toUpperCase() },
      { step: 'publish#2/grant-fallback:1.1.0', head }
    ])('tags on $step, without a grant', approval =>
      Effect.gen(function* () {
        const { missionId, runId, lease } = yield* ungranted

        yield* answered(runId, approval)
        yield* expectNoGrantNeeded(missionId, yield* tagWith(lease))
      })
    )

    it.effect.each(['publish', 'publish#2'])(
      "tags on the retry a person approves after %s was refused, as Release's fallback asks",
      step =>
        Effect.gen(function* () {
          const { missionId, runId, lease } = yield* ungranted

          expectRefused(yield* tagWith(lease, { step: `${step}/tag` }), host.published.length)
          yield* answered(runId, { step: `${step}/grant-fallback:1.1.0`, head })

          expect(yield* tagWith(lease, { step: `${step}/tag:2` })).toMatchObject({ success: { revision: head } })
          expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'refused', stepKey: `${step}/tag` }])
        })
    )

    it.effect.each<readonly [string, Approval]>([
      ['another tag', { step: 'publish/grant-fallback:1.1.0-rc.1', head }],
      ['a tag this one starts with', { step: 'publish/grant-fallback:1.1', head }],
      ['another revision', { step: 'publish/grant-fallback:1.1.0', head: sha('other') }],
      ['no revision', { step: 'publish/grant-fallback:1.1.0' }],
      ['another Question', { step: 'approve/notes' }],
      ['another answer', { step: 'approve/ask', value: 'Cancel' }],
      ["a person's agent", { step: 'approve/ask', by: { answeredByUserId: person, answeredByAgent: 'run:pm' } }],
      ['a default', { step: 'approve/ask', by: { byDefault: true } }],
      ['full auto on the fallback', { step: 'publish/grant-fallback:1.1.0', head, by: { byAuto: true } }]
    ])('refuses on the answer of %s', ([, approval]) =>
      Effect.gen(function* () {
        const { runId, lease } = yield* ungranted

        yield* answered(runId, approval)
        expectRefused(yield* tagWith(lease), host.published.length)
      })
    )

    it.effect.each(['setApproved/ask', 'setApproved#2/ask'])('tags on %s of the Release Set above it', step =>
      Effect.gen(function* () {
        const { repoBindingId, missionId, runId, lease } = yield* ungranted

        yield* answered(yield* inSet(runId, repoBindingId), { step })
        yield* expectNoGrantNeeded(missionId, yield* tagWith(lease))
      })
    )

    it.effect('refuses on the approval of a Release Set that ships other repositories, or is not its parent', () =>
      Effect.gen(function* () {
        const elsewhere = yield* ungranted

        yield* answered(yield* inSet(elsewhere.runId, yield* repositoryOf), { step: 'setApproved/ask' })
        expectRefused(yield* tagWith(elsewhere.lease), host.published.length)

        const nested = yield* ungranted
        const parent = yield* inSet(nested.runId, nested.repoBindingId, { loopId: 'plan' })

        yield* answered(yield* inSet(parent, nested.repoBindingId), { step: 'setApproved/ask' })
        expectRefused(yield* tagWith(nested.lease), host.published.length)
      })
    )
  })

  describe('approved by full auto under a manual trigger', () => {
    const byAuto = { byAuto: true } as const

    const started = (actorType: 'human' | 'delegated_agent') =>
      Effect.gen(function* () {
        const repoBindingId = yield* repositoryOf
        const missionId = yield* missionOf()
        const release = yield* releaseOf({ missionId, repoBindingId, teamId: autoTeam, actorType })

        return { repoBindingId, missionId, ...release }
      })

    /** Release now of a Mission's one merged Task, previewed and then confirmed. */
    const releasedNow = (actorType: 'human' | 'delegated_agent') =>
      Effect.gen(function* () {
        const repoBindingId = yield* repositoryOf
        const missionId = yield* missionOf()

        yield* mergedInto(repoBindingId, {
          revision: sha(`now-${missionId}`),
          source: 'feature/now',
          minutesAgo: 10,
          taskId: yield* taskOf(missionId, autoTeam),
          values: { teamId: autoTeam }
        })

        const releaseNow = (request: { readonly preview: boolean; readonly confirm?: string }) =>
          run(
            Effect.flatMap(MissionReleases, service =>
              service.release(
                { workspaceId, hiddenTeamIds: new Set() },
                {
                  projectId: missionId,
                  actor: { actorType, actorId: person },
                  requestedByUserId: person,
                  ...request
                }
              )
            )
          )

        const { plan } = yield* releaseNow({ preview: true })
        const { repositories } = yield* releaseNow({ preview: false, confirm: plan })
        const runId = repositories[0]?.runId

        if (runId === undefined) throw new Error(`Release now started nothing: ${encodeJsonStringSync(repositories)}`)

        return { missionId, runId, lease: yield* leaseOf(runId, autoTeam) }
      })

    it.effect('tags in a Release a person started, though the Mission has no grant', () =>
      Effect.gen(function* () {
        const { missionId, runId, lease } = yield* started('human')

        yield* answered(runId, { step: 'approve/ask', by: byAuto })
        yield* expectNoGrantNeeded(missionId, yield* tagWith(lease))
      })
    )

    it.effect('tags in a Release a person started with Release now', () =>
      Effect.gen(function* () {
        const { missionId, runId, lease } = yield* releasedNow('human')
        const { contextJson, triggerJson } = yield* runRow(runId)

        expect(contextJson?.startedBy).toMatchObject({ kind: 'event' })
        expect(triggerJson.metadata).toMatchObject({ requestedByUserId: person, releaseNowByHuman: true })

        yield* answered(runId, { step: 'approve/ask', by: byAuto })
        yield* expectNoGrantNeeded(missionId, yield* tagWith(lease))
      })
    )

    it.effect("tags in a person's retry of their Release now, and refuses in their agent's", () =>
      Effect.gen(function* () {
        const { missionId, runId } = yield* releasedNow('human')

        yield* inDb(db => db.update(runs).set({ status: 'failed', claimable: false }).where(eq(runs.id, runId)))

        const retriedBy = (actorType: 'human' | 'delegated_agent') =>
          Effect.gen(function* () {
            const retried = yield* run(
              Effect.flatMap(RunOperations, operations =>
                operations.action({
                  runId,
                  actionId: 'retry',
                  actor: { actorType, actorId: person },
                  requestedByUserId: person
                })
              )
            )

            yield* answered(retried.run.id, { step: 'approve/ask', by: byAuto })

            return { row: yield* runRow(retried.run.id), lease: yield* leaseOf(retried.run.id, autoTeam) }
          })

        const theirs = yield* retriedBy('human')

        expect(theirs.row.triggerJson.metadata).toMatchObject({ releaseNowByHuman: true })
        expect(theirs.row.triggerJson.metadata).not.toHaveProperty('inputGivenBy')
        expect(theirs.row.contextJson?.mission).toMatchObject({ id: missionId })
        yield* expectNoGrantNeeded(missionId, yield* tagWith(theirs.lease))

        const agents = yield* retriedBy('delegated_agent')

        expect(agents.row.triggerJson.metadata).not.toHaveProperty('releaseNowByHuman')
        expectRefused(yield* tagWith(agents.lease, { tag: '1.2.0' }), host.published.length)
      })
    )

    it.effect('tags in a Release Set a person started', () =>
      Effect.gen(function* () {
        const { repoBindingId, missionId, runId, lease } = yield* started('human')

        yield* answered(yield* inSet(runId, repoBindingId), { step: 'setApproved/ask', by: byAuto })
        yield* expectNoGrantNeeded(missionId, yield* tagWith(lease))
      })
    )

    it.effect("refuses in a Release a person's agent started, itself or with Release now", () =>
      Effect.gen(function* () {
        const direct = yield* started('delegated_agent')

        yield* answered(direct.runId, { step: 'approve/ask', by: byAuto })
        expect((yield* runRow(direct.runId)).triggerJson.metadata).toMatchObject({ requestedByUserId: person })
        expectRefused(yield* tagWith(direct.lease), host.published.length)

        const now = yield* releasedNow('delegated_agent')

        yield* answered(now.runId, { step: 'approve/ask', by: byAuto })
        expect((yield* runRow(now.runId)).triggerJson.metadata).not.toHaveProperty('releaseNowByHuman')
        expectRefused(yield* tagWith(now.lease), host.published.length)
      })
    )

    it.effect('refuses in a Release or a Release Set the PM started', () =>
      Effect.gen(function* () {
        const alone = yield* started('human')

        yield* byPm(alone.runId)
        yield* answered(alone.runId, { step: 'approve/ask', by: byAuto })
        expectRefused(yield* tagWith(alone.lease), host.published.length)

        const { repoBindingId, runId, lease } = yield* started('human')
        const setId = yield* inSet(runId, repoBindingId)

        yield* byPm(setId)
        yield* answered(setId, { step: 'setApproved/ask', by: byAuto })
        expectRefused(yield* tagWith(lease), host.published.length)
      })
    )
  })

  describe('completing merge on a completed Mission', () => {
    const setupCompletingMerge = (grantValues: Partial<typeof missionDeliveryGrants.$inferInsert> = {}) =>
      Effect.gen(function* () {
        const repoBindingId = yield* repositoryOf
        const missionId = yield* missionOf({ status: 'completed', releaseTrigger: 'manual' })
        const grantId = yield* grantOf(missionId, { ceiling: 'tag', ...grantValues })
        const taskId = yield* taskOf(missionId)

        yield* mergedInto(repoBindingId, { revision: head, source: 'feat/final', minutesAgo: 1, taskId })

        const admitted = yield* releaseOf({
          missionId,
          repoBindingId,
          input: { revision: head }
        })

        const pmId = yield* runBeside(admitted.runId, { loopId: 'pm-mission', inputJson: {} })

        yield* inDb(db =>
          db
            .update(runs)
            .set({
              purpose: 'pm:release',
              startedByRunId: pmId,
              startKey: `owner:${person}:pm-release:${missionId}:${repoBindingId}:${head}`
            })
            .where(eq(runs.id, admitted.runId))
        )

        return { repoBindingId, missionId, grantId, pmId, ...admitted }
      })

    it.effect('allows the completing-merge pm:release to tag its revision and closes the grant when it finishes', () =>
      Effect.gen(function* () {
        const { missionId, grantId, runId, lease, repoBindingId } = yield* setupCompletingMerge()

        expect(yield* tagWith(lease, { revision: head })).toMatchObject({ success: { revision: head } })
        expect(yield* actsOf(missionId)).toMatchObject([
          { act: 'tag', grantId, runId, outcome: 'tagged', repoBindingId }
        ])

        const now = toDate(wallClockMillis())

        const ended = yield* inDb(db =>
          db
            .update(runs)
            .set({ status: 'completed', outputJson: { status: 'published', tag: '1.1.0' }, completedAt: now })
            .where(eq(runs.id, runId))
            .returning()
        )

        const [finishedRun] = ended

        if (finishedRun === undefined) throw new Error('Release run missing')

        yield* run(Effect.flatMap(KitmanDb, db => db.transaction(tx => releaseFinishedIn(tx, finishedRun))))

        const [closed] = yield* inDb(db =>
          db.select().from(missionDeliveryGrants).where(eq(missionDeliveryGrants.id, grantId))
        )

        expect(closed).toMatchObject({ revokedByUserId: null, revokedReason: 'The Mission ended' })
        expect(closed?.revokedAt).not.toBeNull()
      })
    )

    it.effect('refuses a completing-merge pm:release tagging a different revision or an unrelated release Run', () =>
      Effect.gen(function* () {
        const { repoBindingId, missionId, lease } = yield* setupCompletingMerge()
        const otherRevision = sha('other')

        expectRefused(
          yield* tagWith(lease, { revision: otherRevision }),
          host.published.length,
          'the Mission is completed'
        )

        const unrelated = yield* releaseOf({ missionId, repoBindingId, input: { revision: head } })

        expectRefused(
          yield* tagWith(unrelated.lease, { revision: head }),
          host.published.length,
          'the Mission is completed'
        )
      })
    )

    it.effect('refuses a forged/suffixed startKey and a pm-mission starter belonging to a different Mission', () =>
      Effect.gen(function* () {
        const forged = yield* setupCompletingMerge()

        yield* inDb(db =>
          db
            .update(runs)
            .set({
              startKey: `owner:other-user:spoofed:pm-release:${forged.missionId}:${forged.repoBindingId}:${head}`
            })
            .where(eq(runs.id, forged.runId))
        )
        expectRefused(
          yield* tagWith(forged.lease, { revision: head }),
          host.published.length,
          'the Mission is completed'
        )

        const wrongMission = yield* setupCompletingMerge()
        const otherMissionId = yield* missionOf({ status: 'active' })

        yield* inDb(db =>
          db
            .update(runs)
            .set({
              contextJson: sql`jsonb_set(${runs.contextJson}, '{mission}', ${JSON.stringify({ id: otherMissionId, name: 'Other' })}::jsonb)`
            })
            .where(eq(runs.id, wrongMission.pmId))
        )
        expectRefused(
          yield* tagWith(wrongMission.lease, { revision: head }),
          host.published.length,
          'the Mission is completed'
        )
      })
    )

    it.effect(
      'closes the grant when store.stop cancels the completing-merge pm:release or when pm-mission exits with none',
      () =>
        Effect.gen(function* () {
          const stopped = yield* setupCompletingMerge()

          yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(stopped.runId, 'Canceled by operator')))

          const [closedStopped] = yield* inDb(db =>
            db.select().from(missionDeliveryGrants).where(eq(missionDeliveryGrants.id, stopped.grantId))
          )

          expect(closedStopped).toMatchObject({ revokedByUserId: null, revokedReason: 'The Mission ended' })
          expect(closedStopped?.revokedAt).not.toBeNull()

          // pm-mission ending with no unsettled pm:release closes the grant immediately.
          const noRelease = yield* setupCompletingMerge()

          yield* inDb(db =>
            db
              .update(runs)
              .set({ status: 'canceled', completedAt: toDate(wallClockMillis()) })
              .where(eq(runs.id, noRelease.runId))
          )
          yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(noRelease.pmId, 'PM drained and exited')))

          const [closedByPm] = yield* inDb(db =>
            db.select().from(missionDeliveryGrants).where(eq(missionDeliveryGrants.id, noRelease.grantId))
          )

          expect(closedByPm).toMatchObject({ revokedByUserId: null, revokedReason: 'The Mission ended' })
          expect(closedByPm?.revokedAt).not.toBeNull()
        })
    )

    it.effect('refuses immediately when the completed Mission is canceled, or the grant is revoked or expired', () =>
      Effect.gen(function* () {
        const canceled = yield* setupCompletingMerge()

        yield* inDb(db => db.update(missions).set({ status: 'canceled' }).where(eq(missions.id, canceled.missionId)))
        expectRefused(
          yield* tagWith(canceled.lease, { revision: head }),
          host.published.length,
          'the Mission is canceled'
        )

        const revoked = yield* setupCompletingMerge()

        yield* revoke(revoked.grantId)
        expectRefused(
          yield* tagWith(revoked.lease, { revision: head }),
          host.published.length,
          "the Mission's delivery grant was revoked"
        )

        const expired = yield* setupCompletingMerge({ expiresAt: ago(1) })

        expectRefused(
          yield* tagWith(expired.lease, { revision: head }),
          host.published.length,
          "the Mission's delivery grant has expired"
        )
      })
    )
  })

  describe('commands.release transactional act: tag lease check and post-run violation revocation', () => {
    const startReleaseCommand = (
      lease: ProgramLease,
      options: {
        readonly step?: string
        readonly tag?: string
        readonly revision?: string
        readonly previousTag?: string
        readonly releaseShips?: ReleaseShippedCommits
      } = {}
    ) => {
      const step = options.step ?? 'publish-command'
      const tag = options.tag ?? '1.1.0'
      const revision = options.revision ?? head

      return run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, {
            step,
            deferredName: `command/${step}`,
            revision,
            command: { run: releaseCommandName },
            release: {
              tag,
              revision,
              ...(options.previousTag === undefined ? undefined : { previousTag: options.previousTag })
            },
            releaseShips: options.releaseShips ?? { branches: ['main'], commits: [revision], complete: true }
          })
        )
      )
    }

    const claimReleaseCommand = (targetVerificationId: string, now?: Date) =>
      run(
        Effect.gen(function* () {
          const store = yield* ProgramRunStore

          for (let tries = 0; tries < 30; tries++) {
            const claim = yield* store.claimVerification({
              workspaceId,
              teamIds: [gatedTeam],
              everyTeam: true,
              runnerId,
              runnerReplicaId: replicaId,
              pool: 'compute',
              capacitySlot: createId(),
              idempotencyKey: createId(),
              leaseDurationSeconds: 60,
              runsCommands: true,
              readsProfiles: true,
              ...(now === undefined ? undefined : { now })
            })

            if (claim === undefined) return undefined

            if (claim.verification.id === targetVerificationId) return claim

            if (
              claim.unit.leaseOwnerId === null ||
              claim.unit.leaseRunnerReplicaId === null ||
              claim.unit.fencingToken === null
            )
              return yield* Effect.die('Claimed verification has no lease owner')

            yield* store.releaseVerification({
              workUnitId: claim.unit.id,
              leaseOwnerId: claim.unit.leaseOwnerId,
              runnerReplicaId: claim.unit.leaseRunnerReplicaId,
              leaseId: claim.unit.leaseId ?? '',
              attempt: claim.unit.leaseAttempt,
              fencingToken: claim.unit.fencingToken,
              capacitySlot: claim.unit.capacitySlot ?? ''
            })
          }

          return undefined
        })
      )

    const grantRow = (grantId: string) =>
      Effect.map(
        inDb(db => db.select().from(missionDeliveryGrants).where(eq(missionDeliveryGrants.id, grantId))),
        ([row]) => {
          if (row === undefined) throw new Error(`No grant ${grantId}`)

          return row
        }
      )

    const verificationRow = (verificationId: string) =>
      Effect.map(
        inDb(db => db.select().from(runVerifications).where(eq(runVerifications.id, verificationId))),
        ([row]) => {
          if (row === undefined) throw new Error(`No verification ${verificationId}`)

          return row
        }
      )

    it.effect('refuses lease when grant is revoked between Release start and Runner lease', () =>
      Effect.gen(function* () {
        const { repoBindingId, missionId, grantId, lease, runId } = yield* granted()
        const { verificationId } = yield* startReleaseCommand(lease)

        yield* revoke(grantId)

        expect(yield* claimReleaseCommand(verificationId)).toBeUndefined()

        const verification = yield* verificationRow(verificationId)

        expect(verification.status).toBe('failed')
        expect(verification.failureSummary).toContain('revoked')

        expect(yield* actsOf(missionId)).toEqual([
          expect.objectContaining({
            grantId: null,
            runId,
            stepKey: 'publish-command',
            act: 'tag',
            outcome: 'refused',
            repoBindingId,
            tag: '1.1.0',
            detail: expect.stringContaining('revoked')
          })
        ])
      })
    )

    it.effect('writes an atomic started row before leasing commands.release', () =>
      Effect.gen(function* () {
        const { repoBindingId, missionId, grantId, lease, runId } = yield* granted()
        const { verificationId } = yield* startReleaseCommand(lease)
        const claimed = yield* claimReleaseCommand(verificationId)

        expect(claimed?.verification.id).toBe(verificationId)
        expect(claimed?.verification.commandJson?.release).toEqual({ tag: '1.1.0', revision: head })
        expect(yield* actsOf(missionId)).toEqual([
          expect.objectContaining({
            grantId,
            runId,
            stepKey: 'publish-command',
            act: 'tag',
            outcome: 'started',
            repoBindingId,
            tag: '1.1.0'
          })
        ])
      })
    )

    it.effect.each([
      [
        'wrong-revision',
        [{ kind: 'wrong-revision' as const, tag: '1.1.0', expectedRevision: head, actualRevision: sha('bad') }],
        'tag "1.1.0" points at wrong commit'
      ],
      [
        'branch-moved',
        [{ kind: 'branch-moved' as const, branch: 'main', expectedHead: head, actualHead: sha('moved') }],
        'branch "main" moved'
      ],
      [
        'extra-tag',
        [{ kind: 'extra-tag' as const, tags: [{ name: '1.1.0-dup', revision: head }] }],
        'unexpected extra tag(s): 1.1.0-dup'
      ]
    ] as const)('records violation detail and revokes the live grant on %s', ([label, violations, reason]) =>
      Effect.gen(function* () {
        const { missionId, grantId, lease, runId } = yield* granted()
        const { verificationId } = yield* startReleaseCommand(lease, { step: `publish-${label}` })

        expect((yield* claimReleaseCommand(verificationId))?.verification.id).toBe(verificationId)

        const settled = yield* inDb(db =>
          db.transaction(tx =>
            settleCommandReleaseTagActIn(tx, {
              runId,
              stepKey: `publish-${label}`,
              outcome: { status: 'violation', tag: '1.1.0', violations, reason }
            })
          )
        )

        expect(settled).toEqual({ settled: true, revoked: true })
        expect(yield* actsOf(missionId)).toEqual([
          expect.objectContaining({
            grantId,
            runId,
            stepKey: `publish-${label}`,
            act: 'tag',
            outcome: 'failed',
            detail: reason
          })
        ])

        const grant = yield* grantRow(grantId)

        expect(grant.revokedAt).not.toBeNull()
        expect(grant.revokedByUserId).toBeNull()
        expect(grant.revokedReason).toBe(reason)
      })
    )

    it.effect('does not revoke on unrelated new tag or tag-missing failure', () =>
      Effect.gen(function* () {
        const { missionId, grantId, lease, runId } = yield* granted()
        const olderCommit = sha('older-existing')

        const { verificationId: missingId } = yield* startReleaseCommand(lease, { step: 'publish-missing' })

        expect((yield* claimReleaseCommand(missingId))?.verification.id).toBe(missingId)

        const missingOutcome = yield* verifyCommandRelease(
          {
            tag: '1.1.0',
            expectedRevision: head,
            branch: 'main',
            preRunBranchHead: head,
            preRunTags: { '1.0.0': sha('1.0.0') },
            commandStatus: 'failed'
          },
          {
            releases: {
              tagged: () => Effect.succeed(null),
              listTags: () => Effect.succeed({ '1.0.0': sha('1.0.0'), 'unrelated-tag': olderCommit })
            },
            changeRequests: {
              branchHead: () => Effect.succeed(head),
              contains: ({ ancestor }) => Effect.succeed(ancestor === olderCommit)
            },
            recordRelease: () => Effect.void
          }
        )

        if (missingOutcome.status !== 'tag-missing')
          return yield* Effect.die(`Expected tag-missing, got ${missingOutcome.status}`)

        const missingSettled = yield* inDb(db =>
          db.transaction(tx =>
            settleCommandReleaseTagActIn(tx, { runId, stepKey: 'publish-missing', outcome: missingOutcome })
          )
        )

        expect(missingSettled).toEqual({ settled: true, revoked: false })
        expect((yield* grantRow(grantId)).revokedAt).toBeNull()
        expect(yield* actsOf(missionId)).toEqual([
          expect.objectContaining({ stepKey: 'publish-missing', outcome: 'failed', detail: missingOutcome.reason })
        ])

        const { verificationId: unrelatedId } = yield* startReleaseCommand(lease, {
          step: 'publish-unrelated',
          tag: '1.1.1'
        })

        expect((yield* claimReleaseCommand(unrelatedId))?.verification.id).toBe(unrelatedId)

        const publishedOutcome = yield* verifyCommandRelease(
          {
            tag: '1.1.1',
            expectedRevision: head,
            branch: 'main',
            preRunBranchHead: head,
            preRunTags: { '1.0.0': sha('1.0.0') },
            commandStatus: 'succeeded'
          },
          {
            releases: {
              tagged: () => Effect.succeed({ revision: head }),
              listTags: () => Effect.succeed({ '1.0.0': sha('1.0.0'), '1.1.1': head, 'unrelated-tag': olderCommit })
            },
            changeRequests: {
              branchHead: () => Effect.succeed(head),
              contains: ({ ancestor }) => Effect.succeed(ancestor === olderCommit)
            },
            recordRelease: () => Effect.void
          }
        )

        expect(publishedOutcome.status).toBe('published')

        const publishedSettled = yield* inDb(db =>
          db.transaction(tx =>
            settleCommandReleaseTagActIn(tx, { runId, stepKey: 'publish-unrelated', outcome: publishedOutcome })
          )
        )

        expect(publishedSettled).toEqual({ settled: true, revoked: false })
        expect((yield* grantRow(grantId)).revokedAt).toBeNull()
      })
    )

    it.effect('leaves started unsettled and does not revoke when verification is unverifiable', () =>
      Effect.gen(function* () {
        const { missionId, grantId, lease, runId } = yield* granted()
        const { verificationId } = yield* startReleaseCommand(lease, { step: 'publish-unverifiable' })

        expect((yield* claimReleaseCommand(verificationId))?.verification.id).toBe(verificationId)

        const outcome = yield* inDb(db =>
          db.transaction(tx =>
            settleCommandReleaseTagActIn(tx, {
              runId,
              stepKey: 'publish-unverifiable',
              outcome: {
                status: 'unverifiable',
                tag: '1.1.0',
                reason: 'Unable to verify release tag "1.1.0" on the forge',
                detail: 'network unreachable'
              }
            })
          )
        )

        expect(outcome).toEqual({ settled: false, revoked: false })
        expect((yield* grantRow(grantId)).revokedAt).toBeNull()
        expect(yield* actsOf(missionId)).toEqual([
          expect.objectContaining({
            grantId,
            runId,
            stepKey: 'publish-unverifiable',
            act: 'tag',
            outcome: 'started',
            detail: null
          })
        ])
      })
    )

    it.effect('marks a lost Runner interrupted without re-running commands.release and leaves act started', () =>
      Effect.gen(function* () {
        const { missionId, grantId, lease, runId } = yield* granted()
        const { verificationId } = yield* startReleaseCommand(lease, { step: 'publish-lost' })
        const claimed = yield* claimReleaseCommand(verificationId)

        if (claimed === undefined) return yield* Effect.die('Expected release command claim')

        // Simulate Runner lease expiry and a subsequent Runner claim arriving.
        const past = ago(10)

        yield* inDb(db => db.update(workUnits).set({ leaseExpiresAt: past }).where(eq(workUnits.id, verificationId)))

        expect(yield* claimReleaseCommand(verificationId)).toBeUndefined()

        const verification = yield* verificationRow(verificationId)

        expect(verification.status).toBe('completed')
        expect(verification.resultJson).toEqual({ status: 'interrupted' })
        expect(verification.attempt).toBe(1)
        expect((yield* grantRow(grantId)).revokedAt).toBeNull()
        expect(yield* actsOf(missionId)).toEqual([
          expect.objectContaining({
            grantId,
            runId,
            stepKey: 'publish-lost',
            act: 'tag',
            outcome: 'started'
          })
        ])
      })
    )

    it.effect('fails closed with ReleaseCommandRefused when release metadata is missing', () =>
      Effect.gen(function* () {
        const { missionId, grantId, lease } = yield* granted()

        const { verificationId } = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.startVerification(lease, {
              step: 'publish-no-metadata',
              deferredName: 'command/publish-no-metadata',
              revision: head,
              command: { run: releaseCommandName }
            })
          )
        )

        expect(yield* claimReleaseCommand(verificationId)).toBeUndefined()

        const verification = yield* verificationRow(verificationId)

        expect(verification.status).toBe('failed')
        expect(verification.failureSummary).toContain('requires release metadata')
        expect((yield* grantRow(grantId)).revokedAt).toBeNull()
        expect(yield* actsOf(missionId)).toEqual([])
      })
    )

    it.effect('fails closed with DeliveryGrantRequired and records refused when releaseShips is missing', () =>
      Effect.gen(function* () {
        const { repoBindingId, missionId, grantId, lease, runId } = yield* granted()

        const { verificationId } = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.startVerification(lease, {
              step: 'publish-no-ships',
              deferredName: 'command/publish-no-ships',
              revision: head,
              command: { run: releaseCommandName },
              release: { tag: '1.1.0', revision: head }
            })
          )
        )

        expect(yield* claimReleaseCommand(verificationId)).toBeUndefined()

        const verification = yield* verificationRow(verificationId)

        expect(verification.status).toBe('failed')
        expect(verification.failureSummary).toContain('could not tell which commits it ships')
        expect((yield* grantRow(grantId)).revokedAt).toBeNull()
        expect(yield* actsOf(missionId)).toEqual([
          expect.objectContaining({
            grantId,
            runId,
            stepKey: 'publish-no-ships',
            act: 'tag',
            outcome: 'refused',
            repoBindingId,
            tag: '1.1.0',
            detail: expect.stringContaining('could not tell which commits it ships')
          })
        ])
      })
    )

    it.effect('does not revoke a live grant on violation when the act has grantId === null', () =>
      Effect.gen(function* () {
        const { missionId, grantId, lease, runId } = yield* granted()
        const { verificationId } = yield* startReleaseCommand(lease, { step: 'publish-no-grant' })

        expect((yield* claimReleaseCommand(verificationId))?.verification.id).toBe(verificationId)

        // Simulate an act recorded without a grant (e.g. auto / human-approved path).
        yield* inDb(db =>
          db
            .update(missionDeliveryGrantActs)
            .set({ grantId: null })
            .where(
              and(
                eq(missionDeliveryGrantActs.runId, runId),
                eq(missionDeliveryGrantActs.stepKey, 'publish-no-grant'),
                eq(missionDeliveryGrantActs.act, 'tag')
              )
            )
        )

        const settled = yield* inDb(db =>
          db.transaction(tx =>
            settleCommandReleaseTagActIn(tx, {
              runId,
              stepKey: 'publish-no-grant',
              outcome: {
                status: 'violation',
                tag: '1.1.0',
                violations: [{ kind: 'wrong-revision' }],
                reason: 'tag "1.1.0" points at wrong commit'
              }
            })
          )
        )

        expect(settled).toEqual({ settled: true, revoked: false })
        expect((yield* grantRow(grantId)).revokedAt).toBeNull()
        expect(yield* actsOf(missionId)).toEqual([
          expect.objectContaining({ stepKey: 'publish-no-grant', grantId: null, outcome: 'failed' })
        ])
      })
    )

    it.effect('does not revoke a newer replacement grant G2 when an act authorized under G1 violates', () =>
      Effect.gen(function* () {
        const { missionId, grantId: oldGrantId, lease, runId } = yield* granted()
        const { verificationId } = yield* startReleaseCommand(lease, { step: 'publish-replaced-grant' })

        expect((yield* claimReleaseCommand(verificationId))?.verification.id).toBe(verificationId)

        // Replace G1 with a new live grant G2 after the Runner already leased under G1.
        yield* revoke(oldGrantId)
        const replacementGrantId = yield* grantOf(missionId)

        const settled = yield* inDb(db =>
          db.transaction(tx =>
            settleCommandReleaseTagActIn(tx, {
              runId,
              stepKey: 'publish-replaced-grant',
              outcome: {
                status: 'violation',
                tag: '1.1.0',
                violations: [{ kind: 'branch-moved' }],
                reason: 'branch "main" moved'
              }
            })
          )
        )

        expect(settled).toEqual({ settled: true, revoked: false })
        expect((yield* grantRow(replacementGrantId)).revokedAt).toBeNull()
        expect(yield* actsOf(missionId)).toEqual([
          expect.objectContaining({
            stepKey: 'publish-replaced-grant',
            grantId: oldGrantId,
            outcome: 'failed',
            detail: 'branch "main" moved'
          })
        ])
      })
    )

    it.effect(
      'settles command-failed-after-push as tagged with revision and detail without revoking, and is idempotent',
      () =>
        Effect.gen(function* () {
          const { missionId, grantId, lease, runId } = yield* granted()
          const { verificationId } = yield* startReleaseCommand(lease, { step: 'publish-failed-after-push' })

          expect((yield* claimReleaseCommand(verificationId))?.verification.id).toBe(verificationId)

          const reason = `The release command failed after pushing tag "1.1.0" at ${head}`

          const first = yield* inDb(db =>
            db.transaction(tx =>
              settleCommandReleaseTagActIn(tx, {
                runId,
                stepKey: 'publish-failed-after-push',
                outcome: {
                  status: 'command-failed-after-push',
                  tag: '1.1.0',
                  revision: head,
                  reason
                }
              })
            )
          )

          expect(first).toEqual({ settled: true, revoked: false })
          expect((yield* grantRow(grantId)).revokedAt).toBeNull()
          expect(yield* actsOf(missionId)).toEqual([
            expect.objectContaining({
              stepKey: 'publish-failed-after-push',
              grantId,
              outcome: 'tagged',
              revision: head,
              detail: reason
            })
          ])

          // Second call (including a later violation report) is a safe no-op.
          const second = yield* inDb(db =>
            db.transaction(tx =>
              settleCommandReleaseTagActIn(tx, {
                runId,
                stepKey: 'publish-failed-after-push',
                outcome: {
                  status: 'violation',
                  tag: '1.1.0',
                  violations: [{ kind: 'wrong-revision' }],
                  reason: 'late violation'
                }
              })
            )
          )

          expect(second).toEqual({ settled: false, revoked: false })
          expect((yield* grantRow(grantId)).revokedAt).toBeNull()
          expect(yield* actsOf(missionId)).toEqual([
            expect.objectContaining({
              stepKey: 'publish-failed-after-push',
              outcome: 'tagged',
              revision: head,
              detail: reason
            })
          ])
        })
    )
  })
})
