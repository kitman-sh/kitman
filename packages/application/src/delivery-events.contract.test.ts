import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { canonicalSha256, createId, type ChangeRequestProviderMetadata, type TriggerIngress } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import {
  agentHosts,
  agents,
  changeRequests,
  events,
  members,
  milestones,
  organizations,
  missionMembers as projectMembers,
  missions as projects,
  repoBindings,
  runnerReplicas,
  runners,
  runs,
  tasks,
  teamMembers,
  teams,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { InboxQueries } from '@kitman/tasks/application'
import { UserId } from '@kitman/tasks/domain'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, asc, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { recordDeliveryEventsIn, type ForgeDelivery } from './delivery-events'
import { EventService, EventServiceLive } from './event.service'
import { setInputDefault } from './input-defaults'
import { ProgramEventsLive } from './program-events'
import { ProgramRunStore, ProgramRunStoreLive, type ClaimedOrchestration } from './program-run.store'
import { setTeamWhenClause } from './when-clause-switches'

const postgresUrl = testPostgresUrl

const contract = postgresUrl === undefined ? describe.skip : describe

const id = `delivery-events-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const ownerId = `${id}-owner`

const leadId = `${id}-lead`

const runnerId = `${id}-runner`

const landSlug = `${id}-land`

const between = { source: 'branch', target: 'base', repoBindingId: 'repository' }

/** Land's Input and automatic starts, as the software-engineering Kit declares them. */
const landManifest = {
  id: landSlug,
  title: 'Land',
  capabilities: ['change_request', 'read_change_request', 'verify', 'call'],
  checkout: 'read',
  input: {
    type: 'object',
    properties: {
      source: { type: 'string' },
      target: { type: 'string' },
      hold: { type: 'boolean' },
      title: { type: 'string' },
      repoBindingId: { type: 'string' },
      changeRequestId: { type: 'string' },
      deliversInto: { type: 'string' }
    },
    required: ['source']
  },
  when: [
    { name: 'open-delivery', event: 'delivery.missing', input: between, values: { hold: true } },
    {
      name: 'level-delivery',
      event: 'delivery.conflicted',
      input: { ...between, changeRequestId: 'changeRequestId' },
      values: { hold: true }
    }
  ]
}

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const hostId = `${id}-host`

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })

  for (const userId of [ownerId, leadId]) {
    yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.com` })
    yield* db.insert(members).values({ id: `${userId}-member`, organizationId: workspaceId, userId, createdAt: now })
  }

  yield* db.insert(agentHosts).values({ id: hostId, createdAt: now, updatedAt: now })
  yield* db.insert(agents).values({
    id: `${runnerId}-agent`,
    name: 'runner',
    hostId,
    mode: 'autonomous',
    publicKey: '{}',
    metadata: encodeJsonStringSync({ workspaceId, runnerId }),
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runners).values({
    id: runnerId,
    workspaceId,
    agentIdentityId: `${runnerId}-agent`,
    scopeKind: 'workspace',
    teamAccessMode: 'all',
    name: runnerId,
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
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runnerReplicas).values({
    id: `${runnerId}-replica`,
    workspaceId,
    runnerId,
    name: runnerId,
    status: 'active',
    healthStatus: 'healthy',
    drainState: 'accepting',
    capacityJson: {},
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })

  yield* deployedLoop({
    workspaceId,
    digest: digestSha256(`${id}:land`, 'hex'),
    loopSlug: landSlug,
    manifest: landManifest,
    bundle: 'land',
    deployedForUserId: ownerId
  })
})

let fixtures = 0

contract('Kitman records delivery Events for target branches, and Land keeps them mergeable', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(postgresUrl ?? 'postgres://unused') })
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))
  const store = ProgramRunStoreLive.pipe(Layer.provide(database))
  const programEvents = ProgramEventsLive.pipe(Layer.provide(database))
  const eventService = EventServiceLive.pipe(Layer.provide(Layer.mergeAll(programEvents, database)))
  const runtime = ManagedRuntime.make(Layer.mergeAll(database, store, eventService))

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb | ProgramRunStore | EventService | InboxQueries>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const withDb = <A, E>(body: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => run(Effect.flatMap(KitmanDb, body))

  /** A Team of its own, with its repository and a Project whose and whose Milestone's target branches it names. */
  const fixture = (
    options: {
      readonly privateTeam?: boolean
      readonly privateProject?: boolean
      readonly projectBranch?: string
      /** Its Tasks name no repository, so they work in the one Run admission would choose. */
      readonly unbound?: boolean
    } = {}
  ) =>
    Effect.gen(function* () {
      fixtures += 1
      const key = `D${fixtures}`
      const at = `${id}-${key}`
      const teamId = `${at}-team`
      const repository = `${at}-repo`
      const projectId = `${at}-project`
      const milestoneId = `${at}-milestone`
      const now = toDate(wallClockMillis())

      yield* withDb(db =>
        Effect.gen(function* () {
          yield* seedTeam(db, { workspaceId, teamId, key })

          if (options.privateTeam === true) {
            yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, teamId))
            yield* db.insert(teamMembers).values({ id: `${teamId}-owner`, teamId, userId: ownerId, createdAt: now })
          }

          yield* db.insert(repoBindings).values({
            id: repository,
            workspaceId,
            teamId,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: `acme-${at}`,
            name: 'platform',
            defaultTargetBranch: 'master',
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(projects).values({
            id: projectId,
            workspaceId,
            name: `${key} - Release flows`,
            leadId,
            status: 'active',
            visibility: options.privateProject === true ? 'private' : 'workspace',
            targetBranch: options.projectBranch ?? 'release/next',
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(milestones).values({
            id: milestoneId,
            missionId: projectId,
            name: 'Beta',
            position: 1,
            targetBranch: 'release/next-beta',
            createdAt: now,
            updatedAt: now
          })
          const bound = options.unbound === true ? {} : { repoBindingId: repository }

          yield* seedTask(db, { id: `${at}-task`, workspaceId, teamId, key, number: 1, ...bound })
          yield* db
            .update(tasks)
            .set({ missionId: projectId })
            .where(eq(tasks.id, `${at}-task`))
          yield* seedTask(db, { id: `${at}-beta`, workspaceId, teamId, key, number: 2, ...bound })
          yield* db
            .update(tasks)
            .set({ missionId: projectId, milestoneId })
            .where(eq(tasks.id, `${at}-beta`))
        })
      )

      return { key, teamId, repository, projectId, milestoneId, taskId: `${at}-task` }
    })

  type Fixture = Effect.Success<ReturnType<typeof fixture>>

  const changeRequest = (
    at: Fixture,
    input: {
      readonly source: string
      readonly target: string
      readonly status: 'open' | 'merged'
      readonly metadata?: ChangeRequestProviderMetadata
    }
  ) =>
    withDb(db =>
      Effect.gen(function* () {
        const now = toDate(wallClockMillis())

        const [row] = yield* db
          .insert(changeRequests)
          .values({
            id: createId(),
            workspaceId,
            teamId: at.teamId,
            repoBindingId: at.repository,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: `acme-${at.key}`,
            repositoryName: 'platform',
            providerRepositoryId: 'platform',
            url: `https://gitlab.com/acme/platform/-/merge_requests/${createId()}`,
            externalId: createId(),
            title: 'A change',
            sourceBranch: input.source,
            targetBranch: input.target,
            status: input.status,
            providerMetadataJson: input.metadata ?? {},
            lastObservedAt: now,
            createdByActorType: 'agent',
            createdByActorId: 'run:builder',
            createdAt: now,
            updatedAt: now
          })
          .returning()

        if (row === undefined) return yield* Effect.die('No ChangeRequest')

        return row
      })
    )

  type Row = Effect.Success<ReturnType<typeof changeRequest>>

  /** A forge delivery about `row`, as the webhook adapter records it: its delivery Events, then their starts. */
  const delivered = (
    at: Fixture,
    row: Row,
    reported: ChangeRequestProviderMetadata = row.providerMetadataJson,
    options: { readonly forge?: ForgeDelivery; readonly taskIds?: readonly string[] } = {}
  ) =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb

        const recorded = yield* db.transaction(tx =>
          recordDeliveryEventsIn(tx, {
            changeRequest: row,
            reported,
            taskIds: options.taskIds ?? [],
            forge: options.forge,
            at: toDate(wallClockMillis()).toISOString()
          })
        )

        const service = yield* EventService

        const admissions = yield* Effect.forEach(recorded, event =>
          service.ingest({
            ingress: { event },
            authorization: { workspaceId, teamId: at.teamId, trustedSource: true, canWrite: true }
          })
        )

        return admissions.flatMap(admission => admission.starts.filter(start => 'runId' in start))
      })
    )

  const merge = (
    at: Fixture,
    target: string,
    options: { readonly forge?: ForgeDelivery; readonly taskIds?: readonly string[] } = {}
  ) =>
    Effect.gen(function* () {
      const row = yield* changeRequest(at, { source: `kitman/${at.key}-1/${createId()}`, target, status: 'merged' })

      return { row, started: yield* delivered(at, row, row.providerMetadataJson, options) }
    })

  const recorded = (at: Fixture, eventType: string) =>
    withDb(db =>
      db
        .select({ teamId: events.teamId, data: events.payloadJson })
        .from(events)
        .where(and(eq(events.workspaceId, workspaceId), eq(events.teamId, at.teamId), eq(events.eventType, eventType)))
        .orderBy(asc(events.receivedAt))
    )

  const lands = (at: Fixture) =>
    withDb(db =>
      db
        .select()
        .from(runs)
        .where(and(eq(runs.loopId, landSlug), eq(runs.teamId, at.teamId)))
        .orderBy(asc(runs.createdAt))
    )

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => runtime.dispose())

  it.live(
    'the first merge into a Project branch records delivery.missing and starts one held Land; later merges, with one open on the forge, record none',
    () =>
      Effect.gen(function* () {
        const at = yield* fixture()
        const first = yield* merge(at, 'release/next')

        expect(yield* recorded(at, 'delivery.missing')).toEqual([
          {
            teamId: at.teamId,
            data: { repository: at.repository, branch: 'release/next', base: 'master', projectId: at.projectId }
          }
        ])
        expect(first.started).toHaveLength(1)
        expect(yield* lands(at)).toEqual([
          expect.objectContaining({
            teamId: at.teamId,
            repoBindingId: at.repository,
            inputJson: expect.objectContaining({
              source: 'release/next',
              target: 'master',
              repoBindingId: at.repository,
              hold: true
            })
          })
        ])

        // The forge has one open, which Kitman does not hold: nothing more.
        const opened = { branch: 'release/next', base: 'master', open: true }
        const later = yield* merge(at, 'release/next', { forge: opened })

        expect(later.started).toEqual([])
        expect(yield* recorded(at, 'delivery.missing')).toHaveLength(1)

        // Kitman holds one open, and the forge did not say: nothing more either.
        yield* changeRequest(at, { source: 'release/next', target: 'master', status: 'open' })
        yield* merge(at, 'release/next')
        expect(yield* recorded(at, 'delivery.missing')).toHaveLength(1)

        // The one Kitman holds closed on the forge without a hook saying so: the forge's word stands.
        const closed = { branch: 'release/next', base: 'master', open: false }
        const after = yield* merge(at, 'release/next', { forge: closed })

        expect(after.started).toHaveLength(1)
        expect(yield* recorded(at, 'delivery.missing')).toHaveLength(2)

        // A merge into the default branch, or a branch no Project names, records none.
        yield* merge(at, 'master')
        yield* merge(at, 'feature/other')
        expect(yield* recorded(at, 'delivery.missing')).toHaveLength(2)
        expect(yield* lands(at)).toHaveLength(2)
      })
  )

  it.live(
    'a fork bearing the branch name delivers nothing, and a merge restated after its scope changed records once',
    () =>
      Effect.gen(function* () {
        const at = yield* fixture()

        yield* changeRequest(at, {
          source: 'release/next',
          target: 'master',
          status: 'open',
          metadata: { forked: true }
        })

        const { row, started } = yield* merge(at, 'release/next')

        expect(started).toHaveLength(1)

        yield* withDb(db => db.update(projects).set({ name: 'Renamed' }).where(eq(projects.id, at.projectId)))
        const other = `${at.projectId}-other`
        const now = toDate(wallClockMillis())

        yield* withDb(db =>
          db.insert(projects).values({
            id: other,
            workspaceId,
            name: 'Other',
            status: 'active',
            targetBranch: 'release/next',
            createdAt: now,
            updatedAt: now
          })
        )
        yield* withDb(db => db.update(tasks).set({ missionId: other }).where(eq(tasks.id, at.taskId)))

        expect(yield* delivered(at, row)).toEqual([])
        expect(yield* recorded(at, 'delivery.missing')).toEqual([
          expect.objectContaining({ data: expect.objectContaining({ projectId: at.projectId }) })
        ])
      })
  )

  it.live(
    "names a Milestone's branch with its Milestone and its Project's branch, and starts nothing a Team's Input Default turned off",
    () =>
      Effect.gen(function* () {
        const at = yield* fixture()

        yield* withDb(db =>
          db.transaction(tx =>
            setInputDefault(tx, {
              workspaceId,
              teamId: at.teamId,
              loop: landSlug,
              when: 'open-delivery',
              values: {},
              off: true,
              userId: ownerId
            })
          )
        )

        const { started } = yield* merge(at, 'release/next-beta')

        expect(yield* recorded(at, 'delivery.missing')).toEqual([
          {
            teamId: at.teamId,
            data: {
              repository: at.repository,
              branch: 'release/next-beta',
              base: 'release/next',
              projectId: at.projectId,
              milestoneId: at.milestoneId
            }
          }
        ])
        expect(started).toEqual([])
        expect(yield* lands(at)).toEqual([])
      })
  )

  it.live("a Milestone's branch is its own only in a repository its own Tasks work in", () =>
    Effect.gen(function* () {
      const at = yield* fixture()

      // Its Task moves to another repository, while the Project's other Task stays in this one.
      const elsewhere = `${at.repository}-elsewhere`
      const now = toDate(wallClockMillis())

      yield* withDb(db =>
        db.insert(repoBindings).values({
          id: elsewhere,
          workspaceId,
          teamId: at.teamId,
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: `acme-${at.key}`,
          name: 'elsewhere',
          defaultTargetBranch: 'master',
          createdAt: now,
          updatedAt: now
        })
      )
      yield* withDb(db =>
        db
          .update(tasks)
          .set({ repoBindingId: elsewhere })
          .where(eq(tasks.id, `${id}-${at.key}-beta`))
      )

      yield* merge(at, 'release/next-beta')
      expect(yield* recorded(at, 'delivery.missing')).toEqual([])
    })
  )

  it.live("a Task naming no repository works in the one its Team's Runs would, its Team's own before any ran", () =>
    Effect.gen(function* () {
      const at = yield* fixture({ unbound: true })

      yield* merge(at, 'release/next')

      expect(yield* recorded(at, 'delivery.missing')).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({ repository: at.repository, projectId: at.projectId })
        })
      ])
    })
  )

  it.live("a Project naming its Milestone's branch delivers it into the default branch", () =>
    Effect.gen(function* () {
      const at = yield* fixture({ projectBranch: 'release/next-beta' })

      yield* merge(at, 'release/next-beta')

      expect(yield* recorded(at, 'delivery.missing')).toEqual([
        expect.objectContaining({
          data: { repository: at.repository, branch: 'release/next-beta', base: 'master', projectId: at.projectId }
        })
      ])
    })
  )

  it.live('two Projects naming one branch record nothing, unless the Tasks the merge delivers say which', () =>
    Effect.gen(function* () {
      const at = yield* fixture()
      const other = `${at.projectId}-twin`
      const now = toDate(wallClockMillis())

      yield* withDb(db =>
        Effect.gen(function* () {
          yield* db.insert(projects).values({
            id: other,
            workspaceId,
            name: 'Twin',
            status: 'active',
            targetBranch: 'release/next',
            createdAt: now,
            updatedAt: now
          })
          yield* seedTask(db, {
            id: `${other}-task`,
            workspaceId,
            teamId: at.teamId,
            key: at.key,
            number: 3,
            repoBindingId: at.repository
          })
          yield* db
            .update(tasks)
            .set({ missionId: other })
            .where(eq(tasks.id, `${other}-task`))
        })
      )

      yield* merge(at, 'release/next')
      expect(yield* recorded(at, 'delivery.missing')).toEqual([])

      yield* merge(at, 'release/next', { taskIds: [`${other}-task`] })

      expect(yield* recorded(at, 'delivery.missing')).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ projectId: other }) })
      ])
    })
  )

  it.live("a Private Project's branch counts for a Team every member of which may read it, and for no other Team", () =>
    Effect.gen(function* () {
      const visible = yield* fixture({ privateTeam: true, privateProject: true })

      yield* withDb(db => db.insert(projectMembers).values({ missionId: visible.projectId, userId: ownerId }))

      const { started } = yield* merge(visible, 'release/next')

      expect(yield* recorded(visible, 'delivery.missing')).toHaveLength(1)
      expect(started).toHaveLength(1)

      const hidden = yield* fixture({ privateProject: true })

      yield* merge(hidden, 'release/next')
      expect(yield* recorded(hidden, 'delivery.missing')).toEqual([])
    })
  )

  it.live(
    'records delivery.conflicted once per conflicting head of the delivering ChangeRequest and starts a held Land on it, and nothing for a branch only behind',
    () =>
      Effect.gen(function* () {
        const at = yield* fixture()
        const [h1, h2, h3] = ['1'.repeat(40), '2'.repeat(40), '3'.repeat(40)] as const

        const delivering = yield* changeRequest(at, {
          source: 'release/next-beta',
          target: 'release/next',
          status: 'open',
          metadata: { headCommitSha: h1 }
        })

        // Only behind its base, or refused with no conflict bit: no Event, no Run.
        yield* delivered(at, delivering, { headCommitSha: h1, mergeState: 'need_rebase', mergeable: false })
        yield* delivered(at, delivering, { headCommitSha: h1, mergeState: 'cannot_be_merged', mergeable: false })
        expect(yield* recorded(at, 'delivery.conflicted')).toEqual([])

        // A report of a head it has moved past, or of none, starts nothing.
        yield* delivered(at, delivering, { headCommitSha: h2, mergeState: 'conflict' })
        yield* delivered(at, delivering, { mergeState: 'conflict' })
        expect(yield* recorded(at, 'delivery.conflicted')).toEqual([])

        // GitLab's conflict bit says it conflicts though its status only says rebase.
        const started = yield* delivered(at, delivering, {
          headCommitSha: h1,
          mergeState: 'need_rebase',
          conflicts: true
        })

        expect(yield* recorded(at, 'delivery.conflicted')).toEqual([
          {
            teamId: at.teamId,
            data: {
              repository: at.repository,
              branch: 'release/next-beta',
              base: 'release/next',
              projectId: at.projectId,
              milestoneId: at.milestoneId,
              changeRequestId: delivering.id,
              head: h1
            }
          }
        ])
        expect(started).toHaveLength(1)
        expect((yield* lands(at)).at(-1)?.inputJson).toMatchObject({
          source: 'release/next-beta',
          target: 'release/next',
          repoBindingId: at.repository,
          changeRequestId: delivering.id,
          hold: true
        })

        // The forge saying so again for the same head records nothing new.
        expect(yield* delivered(at, delivering, { headCommitSha: h1, mergeState: 'conflict' })).toEqual([])
        expect(yield* recorded(at, 'delivery.conflicted')).toHaveLength(1)
        expect(yield* lands(at)).toHaveLength(1)

        // A fork bearing the branch name, and a ChangeRequest that delivers no target branch, record none.
        const fork = yield* changeRequest(at, {
          source: 'release/next-beta',
          target: 'release/next',
          status: 'open',
          metadata: { headCommitSha: h1, forked: true }
        })

        yield* delivered(at, fork, { headCommitSha: h1, mergeState: 'conflict', forked: true })

        const feature = yield* changeRequest(at, {
          source: 'feature/x',
          target: 'master',
          status: 'open',
          metadata: { headCommitSha: h1 }
        })

        yield* delivered(at, feature, { headCommitSha: h1, mergeState: 'dirty' })
        expect(yield* recorded(at, 'delivery.conflicted')).toHaveLength(1)

        // A new conflicting head records again; a Team that turned the clause off gets no Run from it.
        const switched = (on: boolean) =>
          withDb(db =>
            db.transaction(tx =>
              setTeamWhenClause(tx, {
                workspaceId,
                teamId: at.teamId,
                loop: landSlug,
                event: 'delivery.conflicted',
                on,
                userId: ownerId
              })
            )
          )

        yield* switched(false)

        const moved = { ...delivering, providerMetadataJson: { headCommitSha: h2 } }

        expect(yield* delivered(at, moved, { headCommitSha: h2, mergeState: 'conflict' })).toEqual([])
        expect(yield* recorded(at, 'delivery.conflicted')).toHaveLength(2)
        expect(yield* lands(at)).toHaveLength(1)

        yield* switched(true)

        const again = { ...delivering, providerMetadataJson: { headCommitSha: h3 } }

        expect(yield* delivered(at, again, { headCommitSha: h3, mergeState: 'conflict' })).toHaveLength(1)
        expect(yield* recorded(at, 'delivery.conflicted')).toHaveLength(3)
      })
  )

  it.live('refuses delivery Events from anyone but Kitman, and derives none from a manual ChangeRequest Event', () =>
    Effect.gen(function* () {
      const at = yield* fixture()
      const merged = yield* changeRequest(at, { source: 'feature/y', target: 'release/next', status: 'merged' })
      const actor = { actorType: 'human' as const, actorId: ownerId }
      const now = toDate(wallClockMillis()).toISOString()

      const manual = (eventType: string, data: JsonObject): TriggerIngress => ({
        event: {
          contractVersion: 'run.v1',
          id: `${id}-manual-${createId()}`,
          workspaceId,
          teamId: at.teamId,
          sourceKind: 'manual',
          eventType,
          source: { kind: 'manual', actor, requestId: createId(), requestIdempotencyKey: createId() },
          auth: { mode: 'actor', actor },
          correlation: {},
          occurredAt: now,
          receivedAt: now,
          ordering: { key: createId(), guarantee: 'arrival', gapPolicy: 'process_arrival' },
          payload: {
            schema: { kind: 'typebox_ref', name: eventType, version: '1', sha256: 'b'.repeat(64) },
            data,
            digest: canonicalSha256(data)
          },
          deduplication: { scope: 'manual', keyDigest: canonicalSha256(createId()), basis: 'actor_idempotency' },
          createdAt: now
        }
      })

      const ingest = (ingress: TriggerIngress) =>
        run(
          Effect.flatMap(EventService, service =>
            service.ingest({ ingress, authorization: { workspaceId, teamId: at.teamId, actor, canWrite: true } })
          ).pipe(Effect.result)
        )

      const forged = yield* ingest(
        manual('delivery.missing', {
          repository: at.repository,
          branch: 'release/next',
          base: 'master',
          projectId: at.projectId
        })
      )

      expect(forged._tag).toBe('Failure')

      const closed = yield* ingest(
        manual('change_request.closed', { changeRequestId: merged.id, merged: true, head: null })
      )

      expect(closed._tag).toBe('Success')
      expect(yield* recorded(at, 'delivery.missing')).toEqual([])
      expect(yield* lands(at)).toEqual([])
    })
  )

  /** Finishes the Run, claiming the Team's offered orchestrations until it is the one offered. */
  const finish = (at: Fixture, runId: string, output: JsonObject) =>
    run(
      Effect.gen(function* () {
        const programs = yield* ProgramRunStore

        for (let tries = 0; tries < 20; tries++) {
          const claimed: ClaimedOrchestration | undefined = yield* programs.claimOrchestration({
            workspaceId,
            teamIds: [at.teamId],
            runnerId,
            runnerReplicaId: `${runnerId}-replica`,
            capacitySlot: 'slot-1',
            idempotencyKey: createId(),
            leaseDurationSeconds: 60
          })

          if (claimed === undefined) return yield* Effect.die(`Run ${runId} was not offered`)

          const lease = {
            workUnitId: claimed.id,
            leaseOwnerId: claimed.lease.leaseOwnerId,
            runnerReplicaId: claimed.lease.runnerReplicaId,
            leaseId: claimed.lease.leaseId,
            attempt: claimed.lease.attempt,
            fencingToken: claimed.lease.fencingToken,
            capacitySlot: claimed.lease.capacitySlot
          }

          if (claimed.runId === runId) return yield* programs.finish(lease, { status: 'completed', output })

          yield* programs.suspend(lease)
        }
      })
    )

  const inboxOf = (userId: string) =>
    run(
      Effect.flatMap(InboxQueries, inbox => inbox.items({ workspaceId, userId: UserId.make(userId), filter: 'inbox' }))
    )

  /** A held Land the delivering ChangeRequest's conflict started, from the files it names. */
  const conflictedLand = (at: Fixture) =>
    Effect.gen(function* () {
      const head = 'a'.repeat(40)

      const delivering = yield* changeRequest(at, {
        source: 'release/next-beta',
        target: 'release/next',
        status: 'open',
        metadata: { headCommitSha: head }
      })

      const [started] = yield* delivered(at, delivering, { headCommitSha: head, mergeState: 'conflict' })

      if (started === undefined || !('runId' in started)) return yield* Effect.die('No Land started')

      return { runId: started.runId, delivering }
    })

  const longFiles = Array.from({ length: 120 }, (_, index) => `src/${'deep/'.repeat(40)}file-${index}.ts`)

  it.live("tells the Project's lead, in their Inbox, every file a conflict's Land could not settle", () =>
    Effect.gen(function* () {
      const at = yield* fixture()
      const { runId, delivering } = yield* conflictedLand(at)

      yield* finish(at, runId, {
        status: 'needs_you',
        reason: 'Merging release/next in conflicts',
        conflicts: longFiles,
        changeRequest: { id: delivering.id, number: '9', url: 'https://evil.example/' + 'x'.repeat(3000) }
      })

      const items = (yield* inboxOf(leadId)).filter(item => item.subject.id === at.projectId)

      expect(items).toEqual([
        expect.objectContaining({
          subject: { kind: 'mission', id: at.projectId },
          notifications: [
            expect.objectContaining({
              kind: 'delivery_conflicted',
              payload: expect.objectContaining({
                projectId: at.projectId,
                branch: 'release/next-beta',
                base: 'release/next',
                files: longFiles.slice(0, 100),
                moreFiles: 20,
                runId,
                changeRequestUrl: delivering.url
              })
            })
          ]
        })
      ])
    })
  )

  it.live(
    "tells a lead outside the Run's private Team without naming its files, and a lead who may not read the Project nothing",
    () =>
      Effect.gen(function* () {
        const outside = yield* fixture({ privateTeam: true })
        const first = yield* conflictedLand(outside)

        yield* finish(outside, first.runId, { status: 'needs_you', reason: 'Conflicts', conflicts: ['src/a.ts'] })

        const [item] = (yield* inboxOf(leadId)).filter(entry => entry.subject.id === outside.projectId)
        const payload = item?.notifications[0]?.payload

        expect(payload).toMatchObject({ projectId: outside.projectId, branch: 'release/next-beta' })
        expect(payload?.files).toBeUndefined()
        expect(payload?.runId).toBeUndefined()
        expect(payload?.changeRequestUrl).toBeUndefined()

        // The Project turned private before the Land settled, and its lead is no member of it.
        const unreadable = yield* fixture()
        const second = yield* conflictedLand(unreadable)

        yield* withDb(db =>
          db.update(projects).set({ visibility: 'private' }).where(eq(projects.id, unreadable.projectId))
        )
        yield* finish(unreadable, second.runId, { status: 'needs_you', reason: 'Conflicts', conflicts: ['src/a.ts'] })

        expect((yield* inboxOf(leadId)).filter(entry => entry.subject.id === unreadable.projectId)).toEqual([])
      })
  )
})
