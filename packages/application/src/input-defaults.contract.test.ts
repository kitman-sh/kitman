import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { canonicalSha256, createId, type TriggerIngress } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, wallClockMillis } from '@kitman/core/time'
import type { JsonObject } from '@kitman/core/runtime-type'
import {
  loopInputDefaults,
  members,
  missionMembers,
  missions as projects,
  organizations,
  runs,
  tasks,
  teams,
  users
} from '@kitman/db'
import { TeamReader } from '@kitman/db/team-reader'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import type { Notifications } from '@kitman/tasks/application'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { EventService, EventServiceLive } from './event.service'
import { defaultedFields, inputDefaultSettings, updateInputDefault, type InputDefaultScope } from './input-defaults'
import { setTeamWhenClause } from './when-clause-switches'
import { programLoopDetail } from './loop-catalog'
import { ProgramEventsLive } from './program-events'
import { admitIn, ProgramRunStore, ProgramRunStoreLive } from './program-run.store'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `input-defaults-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const ownerId = `${id}-owner`

const teamA = `${id}-team-a`

const teamB = `${id}-team-b`

const projectA = `${id}-project-a`

const projectB = `${id}-project-b`

const taskA = `${id}-task-a`

const taskB = `${id}-task-b`

const taskOther = `${id}-task-other`

const loop = `${id}-release`

const privateTeam = `${id}-team-private`

const privateLoop = `${id}-private-loop`

const planLoop = `${id}-plan`

const memberId = `${id}-member`

const privateProject = `${id}-project-private`

const otherWorkspaceId = `${id}-other-workspace`

const otherProject = `${id}-other-project`

const manifest = (prerelease: JsonObject) => ({
  id: loop,
  title: 'Release',
  capabilities: [],
  checkout: 'none',
  input: {
    type: 'object',
    properties: {
      taskId: { type: 'string' },
      prerelease: { ...prerelease, description: 'The prerelease identifier.' },
      rounds: { type: 'integer', minimum: 1 },
      autoFix: { type: 'boolean' },
      channel: { type: 'string' },
      releaseScope: { type: 'object' }
    }
  },
  when: [
    {
      name: 'milestone-done',
      event: 'milestone.done',
      input: { taskId: 'taskId' },
      values: { autoFix: true, channel: 'kit' }
    },
    { name: 'project-done', event: 'project.done', input: { taskId: 'taskId' } },
    { name: 'release-due', event: 'release.due', input: { releaseScope: 'releaseScope' } }
  ]
})

const planManifest = {
  id: planLoop,
  title: 'Plan',
  capabilities: [],
  checkout: 'none',
  input: {
    type: 'object',
    properties: {
      taskId: { type: 'string' },
      missionId: { type: 'string' },
      approval: { type: 'string' },
      releaseScope: { type: 'object' }
    },
    required: ['approval']
  },
  when: [
    {
      name: 'plan-asked',
      event: 'plan.asked',
      input: { taskId: 'taskId', missionId: 'missionId' },
      values: { approval: 'kit' }
    },
    {
      name: 'release-due',
      event: 'release.due',
      input: { releaseScope: 'releaseScope', missionId: 'missionId' },
      optIn: true
    }
  ]
}

const releaseManifest = manifest({ type: 'string', pattern: '^[a-z]+$' })

const deploy = (version: JsonObject, digest: string) =>
  deployedLoop({
    workspaceId,
    digest: digestSha256(`${id}:${digest}`, 'hex'),
    loopSlug: loop,
    manifest: version,
    bundle: digest,
    deployedForUserId: ownerId
  })

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db.insert(users).values({ id: ownerId, name: 'Owner', email: `${ownerId}@example.com` })
  yield* db
    .insert(members)
    .values({ id: `${ownerId}-member`, organizationId: workspaceId, userId: ownerId, role: 'owner', createdAt: now })
  yield* seedTeam(db, { workspaceId, teamId: teamA, key: 'IDA' })
  yield* seedTeam(db, { workspaceId, teamId: teamB, key: 'IDB' })

  for (const project of [projectA, projectB])
    yield* db.insert(projects).values({ id: project, workspaceId, name: project, status: 'active' })

  for (const [task, team, key, number, project] of [
    [taskA, teamA, 'IDA', 1, projectA],
    [taskB, teamA, 'IDA', 2, projectB],
    [taskOther, teamB, 'IDB', 1, projectA]
  ] as const) {
    yield* seedTask(db, { id: task, workspaceId, teamId: team, key, number })
    yield* db.update(tasks).set({ missionId: project }).where(eq(tasks.id, task))
  }

  yield* deploy(releaseManifest, 'v1')
  yield* deployedLoop({
    workspaceId,
    digest: digestSha256(`${id}:plan`, 'hex'),
    loopSlug: planLoop,
    manifest: planManifest,
    bundle: 'plan',
    deployedForUserId: ownerId
  })

  yield* db.insert(users).values({ id: memberId, name: 'Member', email: `${memberId}@example.com` })
  yield* db.insert(members).values({
    id: `${memberId}-member`,
    organizationId: workspaceId,
    userId: memberId,
    role: 'member',
    createdAt: now
  })
  yield* db
    .insert(projects)
    .values({ id: privateProject, workspaceId, name: privateProject, status: 'active', visibility: 'private' })
  yield* db.insert(missionMembers).values({ missionId: privateProject, userId: memberId })

  yield* db
    .insert(organizations)
    .values({ id: otherWorkspaceId, name: otherWorkspaceId, slug: otherWorkspaceId, createdAt: now })
  yield* db
    .insert(projects)
    .values({ id: otherProject, workspaceId: otherWorkspaceId, name: otherProject, status: 'active' })
  yield* db.insert(loopInputDefaults).values({
    workspaceId: otherWorkspaceId,
    missionId: otherProject,
    loopSlug: planLoop,
    valuesJson: { approval: 'other' },
    changedByUserId: ownerId
  })

  yield* seedTeam(db, { workspaceId, teamId: privateTeam, key: 'IDP' })
  yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeam))
  yield* deployedLoop({
    workspaceId,
    teamId: privateTeam,
    digest: digestSha256(`${id}:private`, 'hex'),
    loopSlug: privateLoop,
    manifest: { ...releaseManifest, id: privateLoop },
    bundle: 'private',
    deployedForUserId: ownerId
  })
})

const ingress = (eventType: string, teamId: string, taskId: string, extra: JsonObject = {}): TriggerIngress => {
  const key = createId()
  const at = toDate(wallClockMillis()).toISOString()

  const data = {
    ...(eventType === 'release.due' ? { releaseScope: { kind: 'mission', missionId: taskId, tasks: [] } } : { taskId }),
    ...extra
  }

  const bodyDigest = canonicalSha256({ key })
  const signature = { scheme: 'hmac' as const, keyRef: 'tracker', verified: true as const, verifiedAt: at, bodyDigest }

  const eventId = `${id}-event-${key}`
  const producer = { kind: 'task_management', id: workspaceId }

  // Kitman records release.due itself; a webhook stands for the Events a tracker sends.
  const origin =
    eventType === 'release.due'
      ? ({
          sourceKind: 'domain',
          source: {
            kind: 'domain',
            producer,
            transactionId: eventId,
            eventId,
            aggregate: { kind: 'mission', id: taskId },
            aggregateVersion: 1
          },
          auth: { mode: 'transactional_outbox', producer, transactionId: eventId }
        } as const)
      : ({
          sourceKind: 'webhook',
          source: {
            kind: 'webhook',
            integrationId: `${id}-tracker`,
            provider: 'linear',
            normalizedEventName: eventType,
            bodyDigest,
            signature
          },
          auth: { mode: 'verified_signature', signature }
        } as const)

  return {
    event: {
      contractVersion: 'run.v1',
      id: eventId,
      workspaceId,
      teamId,
      eventType,
      ...origin,
      correlation: {},
      occurredAt: at,
      receivedAt: at,
      ordering: { key, guarantee: 'arrival', gapPolicy: 'process_arrival' },
      payload: {
        schema: { kind: 'typebox_ref', name: 'Fixture', version: '1', sha256: 'b'.repeat(64) },
        data,
        digest: canonicalSha256(data)
      },
      deduplication: { scope: 'tracker', keyDigest: canonicalSha256({ id, key }), basis: 'provider_delivery' },
      createdAt: at
    }
  }
}

contract('Input Defaults reach the Runs of a Loop in their Workspace, Team or Project', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))
  const store = ProgramRunStoreLive.pipe(Layer.provide(database))
  const programEvents = ProgramEventsLive.pipe(Layer.provide(database))
  const events = EventServiceLive.pipe(Layer.provide(Layer.mergeAll(programEvents, database)))
  const runtime = ManagedRuntime.make(Layer.mergeAll(database, store, events))

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb | ProgramRunStore | EventService | Notifications>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const ingest = (eventType: string, teamId: string, taskId: string, extra?: JsonObject) =>
    run(
      Effect.flatMap(EventService, service =>
        service.ingest({
          ingress: ingress(eventType, teamId, taskId, extra),
          authorization: { workspaceId, teamId, trustedSource: true, canWrite: true }
        })
      )
    ).pipe(Effect.map(ingested => ingested.starts))

  const startedRunId = (eventType: string, teamId: string, taskId: string, extra?: JsonObject) =>
    Effect.gen(function* () {
      const [start] = yield* ingest(eventType, teamId, taskId, extra)

      if (start === undefined || !('runId' in start))
        return yield* Effect.die(start === undefined ? 'started nothing' : `started nothing: ${start.rejection}`)

      return start.runId
    })

  const startedRun = (eventType: string, teamId: string, taskId: string) =>
    Effect.flatMap(startedRunId(eventType, teamId, taskId), runRow)

  const runRow = (runId: string) =>
    run(
      Effect.flatMap(KitmanDb, db =>
        db
          .select({ input: runs.inputJson, sources: runs.inputSourcesJson, context: runs.contextJson })
          .from(runs)
          .where(eq(runs.id, runId))
          .pipe(Effect.map(([row]) => row))
      )
    )

  const setDefault = (
    scope: Omit<InputDefaultScope, 'workspaceId'>,
    values: JsonObject,
    options: { readonly loop?: string; readonly when?: string; readonly off?: boolean } = {}
  ) =>
    run(
      Effect.flatMap(KitmanDb, db =>
        updateInputDefault(db, { workspaceId, ...scope }, { loop, values, ...options, clear: true, userId: ownerId })
      )
    )

  beforeAll(() => runtime.runPromise(seed))
  afterAll(() => runtime.dispose())

  it.live("a Project's default for a When Clause reaches the Runs it starts for that Project, and no other", () =>
    Effect.gen(function* () {
      yield* setDefault({ projectId: projectA }, { prerelease: 'rc' }, { when: 'milestone-done' })

      expect((yield* startedRun('milestone.done', teamA, taskA))?.input).toMatchObject({ prerelease: 'rc' })
      expect((yield* startedRun('milestone.done', teamA, taskB))?.input).not.toHaveProperty('prerelease')
      expect((yield* startedRun('project.done', teamA, taskA))?.input).not.toHaveProperty('prerelease')

      const byPerson = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.admit({
            workspaceId,
            teamId: teamA,
            taskId: taskA,
            loop,
            input: { taskId: taskA },
            actor: { actorType: 'human', actorId: ownerId },
            requestedByUserId: ownerId
          })
        )
      )

      expect((yield* runRow(byPerson.id))?.input).not.toHaveProperty('prerelease')

      yield* setDefault({ projectId: projectA }, {}, { when: 'milestone-done' })
    })
  )

  it.live("a Release a release-set Run calls takes its Project's default for the clause it would start on alone", () =>
    Effect.gen(function* () {
      yield* setDefault({ projectId: projectA }, { prerelease: 'rc' }, { when: 'release-due' })

      const setRun = yield* startedRunId('release.due', teamA, projectA, { missionId: projectA, releaseSet: true })

      const child = (parentRunId: string, projectId: string, deferredName: string) =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              admitIn(tx, {
                workspaceId,
                teamId: teamA,
                loop,
                input: { releaseScope: { kind: 'mission', missionId: projectId, tasks: [] } },
                actor: { actorType: 'human', actorId: ownerId },
                requestedByUserId: ownerId,
                parent: { runId: parentRunId, deferredName, granted: [] }
              })
            )
          )
        ).pipe(Effect.flatMap(admitted => runRow(admitted.id)))

      expect((yield* child(setRun, projectA, 'setDrafted[a]/release'))?.input).toMatchObject({ prerelease: 'rc' })
      // Another Project's scope, or a parent no release.due Kitman recorded started, takes no Project's default.
      expect((yield* child(setRun, projectB, 'setDrafted[b]/release'))?.input).not.toHaveProperty('prerelease')

      const byPerson = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.admit({
            workspaceId,
            teamId: teamA,
            loop,
            input: {},
            actor: { actorType: 'human', actorId: ownerId },
            requestedByUserId: ownerId
          })
        )
      )

      expect((yield* child(byPerson.id, projectA, 'setDrafted[a]/release'))?.input).not.toHaveProperty('prerelease')

      yield* setDefault({ projectId: projectA }, {}, { when: 'release-due' })
    })
  )

  it.live("a Project's default reaches a Release its scope ships, which names no Task", () =>
    Effect.gen(function* () {
      yield* setDefault({ projectId: projectA }, { prerelease: 'rc' }, { when: 'release-due' })

      expect((yield* startedRun('release.due', teamA, projectA))?.input).toMatchObject({ prerelease: 'rc' })
      expect((yield* startedRun('release.due', teamA, projectB))?.input).not.toHaveProperty('prerelease')

      yield* setDefault({ projectId: projectA }, {}, { when: 'release-due' })
    })
  )

  it.live('a When Clause given a name takes the settings kept under its Event’s name until it has its own', () =>
    Effect.gen(function* () {
      const named = {
        ...releaseManifest,
        when: releaseManifest.when.map(clause =>
          clause.name === 'release-due' ? { ...clause, name: 'milestone' } : clause
        )
      }

      yield* setDefault({ projectId: projectA }, { prerelease: 'rc' }, { when: 'release-due' })
      yield* run(deploy(named, 'v-named'))

      expect((yield* startedRun('release.due', teamA, projectA))?.input).toMatchObject({ prerelease: 'rc' })

      yield* setDefault({ projectId: projectA }, { prerelease: 'beta' }, { when: 'milestone' })
      expect((yield* startedRun('release.due', teamA, projectA))?.input).toMatchObject({ prerelease: 'beta' })

      yield* setDefault({ teamId: teamA }, {}, { when: 'release-due', off: true })
      expect(yield* ingest('release.due', teamA, projectA)).toEqual([])

      yield* setDefault({ teamId: teamA }, { prerelease: 'team' }, { when: 'milestone' })
      expect((yield* startedRun('release.due', teamA, projectA))?.input).toMatchObject({ prerelease: 'beta' })

      yield* setDefault({ teamId: teamA }, {}, { when: 'milestone' })
      yield* setDefault({ teamId: teamA }, {}, { when: 'release-due' })
      yield* setDefault({ projectId: projectA }, {}, { when: 'milestone' })
      yield* setDefault({ projectId: projectA }, {}, { when: 'release-due' })
      yield* run(deploy(releaseManifest, 'v-unnamed'))
    })
  )

  it.live('each layer falls back to its own settings under a When Clause’s former name, not to another layer’s', () =>
    Effect.gen(function* () {
      const named = {
        ...releaseManifest,
        when: releaseManifest.when.map(clause =>
          clause.name === 'release-due' ? { ...clause, name: 'milestone' } : clause
        )
      }

      const settingsOf = (scope: Omit<InputDefaultScope, 'workspaceId'>) =>
        run(Effect.flatMap(KitmanDb, db => inputDefaultSettings(db, { workspaceId, ...scope }, loop)))

      yield* setDefault({}, { channel: 'stable' }, { when: 'release-due' })
      yield* run(deploy(named, 'v-layered'))
      yield* setDefault({ teamId: teamA }, { prerelease: 'rc' }, { when: 'milestone' })

      // The Workspace keeps its channel for the clause, though the Team set one of its own under the new name.
      expect((yield* startedRun('release.due', teamA, projectA))?.input).toMatchObject({
        channel: 'stable',
        prerelease: 'rc'
      })

      const workspaceSettings = yield* settingsOf({})

      expect(workspaceSettings.defaults.find(entry => entry.when === 'milestone')).toMatchObject({
        values: { channel: 'stable' }
      })
      expect(workspaceSettings.defaults.find(entry => entry.when === 'release-due')?.problems).toEqual([])
      expect(
        (yield* settingsOf({ teamId: teamA })).defaults.find(entry => entry.when === 'milestone')?.inherited
      ).toEqual(
        expect.arrayContaining([expect.objectContaining({ field: 'channel', value: 'stable', layer: 'workspace' })])
      )

      yield* run(deploy(releaseManifest, 'v-layered-unnamed'))
      yield* setDefault({ projectId: projectA }, {}, { when: 'release-due', off: true })
      yield* run(deploy(named, 'v-layered'))

      // A Project's off under the former name still stops the clause, whatever its Team sets under the new one.
      const [refused] = yield* ingest('release.due', teamA, projectA)

      expect(refused).toMatchObject({ rejection: expect.stringContaining('off') })
      expect(
        (yield* settingsOf({ teamId: teamA, projectId: projectA })).defaults.find(entry => entry.when === 'milestone')
          ?.starts
      ).toMatchObject({ on: false })

      // A change to the clause where only its former name holds a setting moves that setting to it first.
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          updateInputDefault(db, { workspaceId }, { loop, when: 'milestone', values: { rounds: 2 }, userId: ownerId })
        )
      )

      const moved = (yield* settingsOf({})).defaults

      expect(moved.find(entry => entry.when === 'milestone')?.values).toEqual({ channel: 'stable', rounds: 2 })
      expect(moved.find(entry => entry.when === 'release-due')).toBeUndefined()

      yield* setDefault({}, {}, { when: 'milestone' })
      yield* setDefault({ teamId: teamA }, {}, { when: 'milestone' })
      yield* setDefault({ projectId: projectA }, {}, { when: 'release-due' })
      yield* run(deploy(releaseManifest, 'v-layered-unnamed'))
    })
  )

  it.live("a person's start that names a Project's Release scope takes nothing from that Project", () =>
    Effect.gen(function* () {
      yield* setDefault({ projectId: projectA }, { prerelease: 'rc' })

      const byPerson = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.admit({
            workspaceId,
            teamId: teamA,
            loop,
            input: { releaseScope: { kind: 'mission', missionId: projectA, tasks: [] } },
            actor: { actorType: 'human', actorId: ownerId },
            requestedByUserId: ownerId
          })
        )
      )

      expect((yield* runRow(byPerson.id))?.input).not.toHaveProperty('prerelease')

      yield* setDefault({ projectId: projectA }, {})
    })
  )

  it.live("a person's start that names a Project's Release scope takes no Release Trigger from that Project", () =>
    Effect.gen(function* () {
      const conductor = `${id}-conductor`

      yield* run(
        deployedLoop({
          workspaceId,
          digest: digestSha256(`${id}:conductor`, 'hex'),
          loopSlug: conductor,
          manifest: {
            id: conductor,
            capabilities: [],
            checkout: 'none',
            input: { type: 'object', properties: { releaseScope: { type: 'object' } } }
          },
          bundle: 'conductor',
          deployedForUserId: ownerId
        })
      )
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.update(projects).set({ releaseTrigger: 'merge' }).where(eq(projects.id, projectA))
        )
      )

      const byPerson = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.admit({
            workspaceId,
            teamId: teamA,
            loop: conductor,
            input: { releaseScope: { kind: 'mission', missionId: projectA, tasks: [] } },
            actor: { actorType: 'human', actorId: ownerId },
            requestedByUserId: ownerId
          })
        )
      )

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.update(projects).set({ releaseTrigger: null }).where(eq(projects.id, projectA))
        )
      )

      expect((yield* runRow(byPerson.id))?.context).toMatchObject({
        releaseTrigger: { layer: expect.not.stringMatching('mission') }
      })
    })
  )

  it.live("a When Clause entry inherits its own layer's Loop-wide default over a lower layer's for that clause", () =>
    Effect.gen(function* () {
      yield* setDefault({ projectId: projectA }, { prerelease: 'mission' })
      yield* setDefault({ teamId: teamA }, { prerelease: 'team' }, { when: 'milestone-done' })

      expect((yield* startedRun('milestone.done', teamA, taskA))?.input).toMatchObject({ prerelease: 'mission' })

      const settings = yield* run(
        Effect.flatMap(KitmanDb, db =>
          inputDefaultSettings(db, { workspaceId, teamId: teamA, projectId: projectA }, loop)
        )
      )

      expect(settings.defaults.find(entry => entry.when === 'milestone-done')?.inherited).toEqual(
        expect.arrayContaining([{ field: 'prerelease', value: 'mission', layer: 'mission' }])
      )

      yield* setDefault({ projectId: projectA }, {})
      yield* setDefault({ teamId: teamA }, {}, { when: 'milestone-done' })
    })
  )

  it.live('a Loop-wide default a person need not give counts as given', () =>
    Effect.gen(function* () {
      yield* setDefault({ teamId: teamA }, { rounds: 3 })
      yield* setDefault({ projectId: projectB }, { prerelease: 'rc' }, { when: 'milestone-done' })

      const fields = yield* run(
        Effect.flatMap(KitmanDb, db =>
          defaultedFields(db, {
            workspaceId,
            teamId: teamA,
            taskId: taskB,
            loop,
            schema: releaseManifest.input,
            input: {},
            requestedByUserId: ownerId
          })
        )
      )

      expect([...fields]).toEqual(['rounds'])

      yield* setDefault({ teamId: teamA }, {})
      yield* setDefault({ projectId: projectB }, {}, { when: 'milestone-done' })
    })
  )

  it.live('a When Clause a later deploy drops can still be cleared, and is marked until it is', () =>
    Effect.gen(function* () {
      yield* setDefault({ teamId: teamA }, { prerelease: 'rc' }, { when: 'project-done', off: true })

      const dropped = manifest({ type: 'string', pattern: '^[a-z]+$' })

      yield* run(deploy({ ...dropped, when: dropped.when.filter(clause => clause.name !== 'project-done') }, 'v-drop'))

      const marked = yield* run(
        Effect.flatMap(KitmanDb, db => inputDefaultSettings(db, { workspaceId, teamId: teamA }, loop))
      )

      expect(marked.defaults.find(entry => entry.when === 'project-done')?.problems).toEqual([
        { field: '', problem: 'the Loop has no When Clause named project-done' }
      ])

      const cleared = yield* run(
        Effect.flatMap(KitmanDb, db =>
          updateInputDefault(
            db,
            { workspaceId, teamId: teamA },
            { loop, when: 'project-done', clear: true, userId: ownerId }
          )
        )
      )

      expect(cleared.defaults.some(entry => entry.when === 'project-done')).toBe(false)

      yield* run(deploy(releaseManifest, 'v-back'))
    })
  )

  it.live("a member outside a private Team does not read its Loop through the Workspace's Input Defaults", () =>
    Effect.gen(function* () {
      const asKitman = yield* run(
        Effect.flatMap(KitmanDb, db => inputDefaultSettings(db, { workspaceId }, privateLoop))
      )

      const asOwner = yield* run(
        Effect.flatMap(KitmanDb, db => inputDefaultSettings(db, { workspaceId }, privateLoop)).pipe(
          Effect.provideService(TeamReader, { person: ownerId })
        )
      )

      expect(asKitman.resolved).toBe(true)
      expect(asOwner).toMatchObject({ resolved: false, fields: [], when: [] })
    })
  )

  it.live('each When Clause entry says whether it starts Runs here, and what stops it', () =>
    Effect.gen(function* () {
      yield* setDefault({}, {}, { when: 'milestone-done', off: true })
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx =>
            setTeamWhenClause(tx, {
              workspaceId,
              teamId: teamA,
              loop,
              event: 'project.done',
              on: false,
              userId: ownerId
            })
          )
        )
      )

      const settings = yield* run(
        Effect.flatMap(KitmanDb, db => inputDefaultSettings(db, { workspaceId, teamId: teamA }, loop))
      )

      const starts = (name: string) => settings.defaults.find(entry => entry.when === name)?.starts

      expect(starts('milestone-done')).toEqual({ on: false, why: 'it is off for the Workspace' })
      expect(starts('project-done')).toEqual({ on: false, why: 'its Team turned it off under Starts when' })
      expect(starts('release-due')).toEqual({ on: true })

      const detail = yield* run(
        Effect.flatMap(KitmanDb, db => programLoopDetail(db, { workspaceId, teamId: teamA, loop }))
      )

      // The Starts when switches say the same: a clause an Input Default turns off starts nothing whatever its switch.
      expect(detail?.when.map(clause => [clause.name, 'on' in clause ? clause.on : undefined, clause.offBy])).toEqual([
        ['milestone-done', true, 'workspace'],
        ['project-done', false, undefined],
        ['release-due', true, undefined]
      ])

      yield* setDefault({}, {}, { when: 'milestone-done' })
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx =>
            setTeamWhenClause(tx, {
              workspaceId,
              teamId: teamA,
              loop,
              event: 'project.done',
              on: true,
              userId: ownerId
            })
          )
        )
      )
    })
  )

  it.live("resolves each field from the Project, the Team, the Workspace and the Kit's values, and records where", () =>
    Effect.gen(function* () {
      yield* setDefault({}, { rounds: 2, prerelease: 'ws', autoFix: false })
      yield* setDefault({ teamId: teamA }, { rounds: 5, prerelease: 'team' })
      yield* setDefault({ projectId: projectA }, { prerelease: 'mission' })

      const started = yield* startedRun('milestone.done', teamA, taskA)

      expect(started?.input).toMatchObject({
        taskId: taskA,
        prerelease: 'mission',
        rounds: 5,
        autoFix: false,
        channel: 'kit'
      })
      expect(started?.sources).toHaveLength(5)
      expect(started?.sources).toEqual(
        expect.arrayContaining([
          { field: 'taskId', layer: 'run' },
          { field: 'prerelease', layer: 'mission' },
          { field: 'rounds', layer: 'team' },
          { field: 'autoFix', layer: 'workspace' },
          { field: 'channel', layer: 'kit' }
        ])
      )

      const settings = yield* run(
        Effect.flatMap(KitmanDb, db => inputDefaultSettings(db, { workspaceId, teamId: teamA }, loop))
      )

      expect(settings.defaults[0]).toMatchObject({
        values: { rounds: 5, prerelease: 'team' },
        inherited: expect.arrayContaining([
          { field: 'prerelease', value: 'ws', layer: 'workspace' },
          { field: 'rounds', value: 2, layer: 'workspace' },
          { field: 'autoFix', value: false, layer: 'workspace' }
        ])
      })
      expect(settings.fields.find(field => field.name === 'prerelease')?.description).toBe('The prerelease identifier.')

      yield* setDefault({}, {})
      yield* setDefault({ teamId: teamA }, {})
      yield* setDefault({ projectId: projectA }, {})
    })
  )

  it.live('refuses a value the Input schema refuses, and starts nothing on one a later deploy refuses', () =>
    Effect.gen(function* () {
      const refused = yield* run(
        Effect.flatMap(KitmanDb, db =>
          updateInputDefault(db, { workspaceId, teamId: teamA }, { loop, values: { rounds: 0 }, userId: ownerId }).pipe(
            Effect.flip
          )
        )
      )

      expect(refused.message).toContain('rounds')

      yield* setDefault({ teamId: teamA }, { prerelease: 'beta' })
      yield* run(deploy(manifest({ type: 'string', pattern: '^[0-9]+$' }), 'v2'))

      const [start] = yield* ingest('milestone.done', teamA, taskA)

      expect(start).toEqual({ loop, rejection: expect.stringContaining('prerelease') })

      const settings = yield* run(
        Effect.flatMap(KitmanDb, db => inputDefaultSettings(db, { workspaceId, teamId: teamA }, loop))
      )

      expect(settings.defaults[0]?.problems).toEqual([{ field: 'prerelease', problem: expect.any(String) }])

      yield* run(deploy(releaseManifest, 'v3'))
      yield* setDefault({ teamId: teamA }, {})
    })
  )

  it.live('a Team that turns a When Clause off gets no Run from it, and another Team still does', () =>
    Effect.gen(function* () {
      yield* setDefault({ teamId: teamA }, {}, { when: 'milestone-done', off: true })

      expect(yield* ingest('milestone.done', teamA, taskA)).toEqual([])
      expect(yield* ingest('milestone.done', teamB, taskOther)).toEqual([{ loop, runId: expect.any(String) }])

      yield* setDefault({ teamId: teamA }, {}, { when: 'milestone-done', off: false })
      expect(yield* ingest('milestone.done', teamA, taskA)).toEqual([{ loop, runId: expect.any(String) }])
    })
  )

  it.live("an Event in one Team for another Team's Task keeps to that Task's Team's off", () =>
    Effect.gen(function* () {
      yield* setDefault({ teamId: teamA }, {}, { when: 'milestone-done', off: true })

      expect(yield* ingest('milestone.done', teamB, taskA)).toEqual([
        { loop, rejection: 'When Clause milestone-done is off for its Team' }
      ])

      yield* setDefault({ teamId: teamA }, {}, { when: 'milestone-done' })
    })
  )

  it.live('a Project that turns a When Clause off starts nothing from it, and says why', () =>
    Effect.gen(function* () {
      yield* setDefault({ projectId: projectA }, {}, { when: 'project-done', off: true })

      expect(yield* ingest('project.done', teamA, taskA)).toEqual([
        { loop, rejection: 'When Clause project-done is off for its Mission' }
      ])
      expect(yield* ingest('project.done', teamA, taskB)).toEqual([{ loop, runId: expect.any(String) }])

      yield* setDefault({ projectId: projectA }, {}, { when: 'project-done' })
    })
  )

  describe('for a Run whose Input names a Mission', () => {
    const setPlanDefault = (
      scope: Omit<InputDefaultScope, 'workspaceId'>,
      values: JsonObject,
      options: { readonly when?: string; readonly off?: boolean } = {}
    ) => setDefault(scope, values, { ...options, loop: planLoop })

    const planned = (
      input: JsonObject,
      options: { readonly taskId?: string; readonly requestedByUserId?: string; readonly loop?: string } = {}
    ) =>
      run(
        Effect.flatMap(ProgramRunStore, store =>
          store.admit({
            workspaceId,
            teamId: teamA,
            loop: planLoop,
            input,
            actor: { actorType: 'human', actorId: ownerId },
            requestedByUserId: ownerId,
            ...options
          })
        )
      ).pipe(Effect.flatMap(admitted => runRow(admitted.id)))

    const approvalFrom = (layer: string) => expect.arrayContaining([{ field: 'approval', layer }])

    beforeAll(() =>
      Effect.runPromise(
        Effect.gen(function* () {
          yield* setPlanDefault({ projectId: projectA }, { approval: 'mission-a' })
          yield* setPlanDefault({ projectId: projectB }, { approval: 'mission-b' })
          yield* setPlanDefault({ projectId: privateProject }, { approval: 'private' })
        })
      )
    )

    it.live("a Run with no Task takes the named Mission's default, recorded with the Mission layer", () =>
      Effect.gen(function* () {
        const started = yield* planned({ missionId: projectA })

        expect(started?.input).toEqual({ missionId: projectA, approval: 'mission-a' })
        expect(started?.sources).toHaveLength(2)
        expect(started?.sources).toEqual(
          expect.arrayContaining([
            { field: 'missionId', layer: 'run' },
            { field: 'approval', layer: 'mission' }
          ])
        )
      })
    )

    it.live("the named Mission's default wins over the one of the Task's Mission", () =>
      Effect.gen(function* () {
        const started = yield* planned({ missionId: projectB }, { taskId: taskA })

        expect(started?.input).toMatchObject({ approval: 'mission-b' })
        expect(started?.sources).toEqual(approvalFrom('mission'))
        expect((yield* planned({}, { taskId: taskA }))?.input).toMatchObject({ approval: 'mission-a' })
      })
    )

    it.live('a Mission of another Workspace gives no default, like one that does not exist', () =>
      Effect.gen(function* () {
        const missing = `${id}-no-project`
        const unknown = yield* planned({ missionId: missing }, { taskId: taskA })
        const other = yield* planned({ missionId: otherProject }, { taskId: taskA })

        expect(unknown?.input).toEqual({ missionId: missing })
        expect(other?.input).toEqual({ missionId: otherProject })
        expect(other?.sources).toEqual(unknown?.sources)
      })
    )

    it.live('a private Mission gives its default to a member alone, and looks missing to anyone else', () =>
      Effect.gen(function* () {
        const missing = `${id}-no-project`
        const unknown = yield* planned({ missionId: missing })
        const outsider = yield* planned({ missionId: privateProject })

        expect(outsider?.input).toEqual({ missionId: privateProject })
        expect(outsider?.sources).toEqual(unknown?.sources)

        const member = yield* planned({ missionId: privateProject }, { requestedByUserId: memberId })

        expect(member?.input).toMatchObject({ approval: 'private' })
      })
    )

    it.live("a required field counts as given by the named Mission's default only for a requester who sees it", () =>
      Effect.gen(function* () {
        const fields = (missionId: string, requestedByUserId: string) =>
          run(
            Effect.flatMap(KitmanDb, db =>
              defaultedFields(db, {
                workspaceId,
                teamId: teamA,
                loop: planLoop,
                schema: planManifest.input,
                input: { missionId },
                requestedByUserId
              })
            )
          )

        expect([...(yield* fields(projectA, ownerId))]).toEqual(['approval'])
        expect([...(yield* fields(privateProject, memberId))]).toEqual(['approval'])
        expect([...(yield* fields(privateProject, ownerId))]).toEqual([])
      })
    )

    it.live("a Child Run called with `missionId` takes that Mission's default for a field its parent left out", () =>
      Effect.gen(function* () {
        const parent = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.admit({
              workspaceId,
              teamId: teamA,
              taskId: taskA,
              loop,
              input: { taskId: taskA },
              actor: { actorType: 'human', actorId: ownerId },
              requestedByUserId: ownerId
            })
          )
        )

        const child = (input: JsonObject, deferredName: string) =>
          run(
            Effect.flatMap(KitmanDb, db =>
              db.transaction(tx =>
                admitIn(tx, {
                  workspaceId,
                  teamId: teamA,
                  taskId: taskA,
                  loop: planLoop,
                  input,
                  actor: { actorType: 'agent', actorId: parent.id },
                  requestedByUserId: ownerId,
                  parent: { runId: parent.id, deferredName, granted: [], byId: true }
                })
              )
            )
          ).pipe(Effect.flatMap(admitted => runRow(admitted.id)))

        const left = yield* child({ missionId: projectB }, 'call/left')

        expect(left?.input).toEqual({ missionId: projectB, approval: 'mission-b' })
        expect(left?.sources).toEqual(approvalFrom('mission'))
        expect((yield* child({ missionId: projectB, approval: 'parent' }, 'call/given'))?.input).toMatchObject({
          approval: 'parent'
        })
      })
    )

    it.live("a Loop that does not declare `missionId` still takes its Task's Mission's default", () =>
      Effect.gen(function* () {
        yield* setDefault({ projectId: projectA }, { prerelease: 'a' })
        yield* setDefault({ projectId: projectB }, { prerelease: 'b' })

        const started = yield* planned({ taskId: taskA, missionId: projectB }, { taskId: taskA, loop })

        expect(started?.input).toMatchObject({ prerelease: 'a' })
        expect(started?.sources).toEqual(expect.arrayContaining([{ field: 'prerelease', layer: 'mission' }]))

        yield* setDefault({ projectId: projectA }, {})
        yield* setDefault({ projectId: projectB }, {})
      })
    )

    it.live('a `missionId` that comes from an Input Default does not choose the Mission', () =>
      Effect.gen(function* () {
        yield* setPlanDefault({ teamId: teamA }, { missionId: projectB })

        expect((yield* planned({}, { taskId: taskA }))?.input).toEqual({ missionId: projectB, approval: 'mission-a' })
        expect((yield* planned({}))?.input).toEqual({ missionId: projectB })

        yield* setPlanDefault({ teamId: teamA }, {})
      })
    )

    it.live('a When Clause the named Mission turned off starts nothing, whatever the Mission of the Task sets', () =>
      Effect.gen(function* () {
        yield* setPlanDefault({ projectId: projectB }, {}, { when: 'plan-asked', off: true })

        expect(yield* ingest('plan.asked', teamA, taskA, { missionId: projectB })).toEqual([
          { loop: planLoop, rejection: 'When Clause plan-asked is off for its Mission' }
        ])
        expect(yield* ingest('plan.asked', teamA, taskB, { missionId: projectA })).toEqual([
          { loop: planLoop, runId: expect.any(String) }
        ])

        yield* setPlanDefault({ projectId: projectB }, {}, { when: 'plan-asked' })
      })
    )

    it.live('a `release.due` Event takes the Mission its Release scope ships, not the `missionId` it binds', () =>
      Effect.gen(function* () {
        const switchReleaseDue = (on: boolean) =>
          run(
            Effect.flatMap(KitmanDb, db =>
              db.transaction(tx =>
                setTeamWhenClause(tx, {
                  workspaceId,
                  teamId: teamA,
                  loop: planLoop,
                  event: 'release.due',
                  on,
                  userId: ownerId
                })
              )
            )
          )

        yield* switchReleaseDue(true)
        const starts = yield* ingest('release.due', teamA, projectA, { missionId: projectB })
        yield* switchReleaseDue(false)

        const started = starts.find(start => start.loop === planLoop)

        if (started === undefined || !('runId' in started)) return yield* Effect.die('Plan did not start')

        expect((yield* runRow(started.runId))?.input).toMatchObject({ missionId: projectB, approval: 'mission-a' })
      })
    )
  })
})
