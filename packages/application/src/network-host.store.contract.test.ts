import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, type NetworkHostScope } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  auditEvents,
  members,
  organizations,
  questions,
  runners,
  runnerWorkspaceAttachments,
  runs,
  teamMembers,
  teams,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { and, asc, eq, inArray, like } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationError } from './errors'
import {
  NeverBlockedHosts,
  NetworkHostStore,
  NetworkHostStoreLive,
  networkHostsRevision,
  type NetworkHostChange
} from './network-host.store'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `network-host-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const otherTeamId = `${id}-other-team`

const person = (name: string, workspaceRole: string) => {
  const userId = `${id}-${name}`

  return { actorType: 'human' as const, actorId: userId, userId, workspaceRole }
}

/** A member of `teamId`, not of `otherTeamId`. */
const member = person('member', 'member')

const outsider = person('outsider', 'member')

const admin = person('admin', 'admin')

/** Who requested every Run here, and is no member of its Team. */
const requester = person('requester', 'member')

const people = [member, outsider, admin, requester].map(actor => actor.userId)

/** A Workspace whose Runners serve `workspaceId` only where their owner attached them to it. */
const elsewhere = `${id}-elsewhere`

const runnersSeeded = [
  { name: 'own', workspaceId, status: 'active', harnesses: ['claude', 'codex'], disabledHarnesses: ['codex'] },
  { name: 'switched-off', workspaceId, status: 'disabled', harnesses: ['antigravity'] },
  { name: 'attached', workspaceId: elsewhere, status: 'active', harnesses: ['pi'], ownerUserId: requester.userId },
  { name: 'unattached', workspaceId: elsewhere, status: 'active', harnesses: ['opencode'] }
] as const

const seedRunners = Effect.fnUntraced(function* (now: Date) {
  const db = yield* KitmanDb
  const hostId = `${id}-host`

  yield* db.insert(organizations).values({ id: elsewhere, name: elsewhere, slug: elsewhere, createdAt: now })
  yield* db.insert(agentHosts).values({ id: hostId, createdAt: now, updatedAt: now })

  for (const organizationId of [workspaceId, elsewhere])
    yield* db.insert(members).values({
      id: `${organizationId}-requester`,
      organizationId,
      userId: requester.userId,
      createdAt: now
    })

  for (const runner of runnersSeeded) {
    const runnerId = `${id}-runner-${runner.name}`

    yield* db.insert(agents).values({
      id: `${runnerId}-agent`,
      name: runnerId,
      hostId,
      mode: 'autonomous',
      publicKey: '{}',
      createdAt: now,
      updatedAt: now
    })
    yield* db.insert(runners).values({
      id: runnerId,
      workspaceId: runner.workspaceId,
      agentIdentityId: `${runnerId}-agent`,
      ...('ownerUserId' in runner
        ? { scopeKind: 'personal', ownerUserId: runner.ownerUserId }
        : { scopeKind: 'workspace' }),
      teamAccessMode: 'all',
      name: runnerId,
      status: runner.status,
      capabilitiesJson: {
        harnesses: [...runner.harnesses],
        configWriters: [],
        sandboxBackends: [],
        deliveryTools: [],
        bun: { available: true },
        secretProviderTypes: []
      },
      ...('disabledHarnesses' in runner
        ? { settingsJson: { disabledHarnesses: [...runner.disabledHarnesses] } }
        : undefined),
      createdAt: now,
      updatedAt: now
    })
  }

  yield* db
    .insert(runnerWorkspaceAttachments)
    .values({ runnerId: `${id}-runner-attached`, workspaceId, createdAt: now })
})

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })

  for (const team of [teamId, otherTeamId])
    yield* db
      .insert(teams)
      .values({ id: team, organizationId: workspaceId, name: team, createdAt: now, updatedAt: now })

  for (const userId of people)
    yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.com` })

  yield* db.insert(teamMembers).values({ id: `${id}-membership`, teamId, userId: member.userId, createdAt: now })
  yield* seedRunners(now)
})

contract('Network hosts against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

  const runtime = ManagedRuntime.make(
    NetworkHostStoreLive.pipe(
      Layer.provide(
        Layer.succeed(NeverBlockedHosts, {
          kitman: ['api.kitman.example'],
          modelsOf: harnesses => harnesses.map(harness => `api.${harness}.example`)
        })
      ),
      Layer.provideMerge(KitmanDbLive.pipe(Layer.provide(client)))
    )
  )

  const run = <A, E>(effect: Effect.Effect<A, E, NetworkHostStore | KitmanDb>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const refusal = <A>(effect: Effect.Effect<A, Error, NetworkHostStore>) =>
    run(Effect.flip(effect)).pipe(Effect.map(error => (error instanceof ApplicationError ? error.code : error.message)))

  const refusedWith = <A>(effect: Effect.Effect<A, Error, NetworkHostStore>) => run(Effect.flip(effect))

  const change = (kind: 'add' | 'remove', input: Omit<NetworkHostChange, 'workspaceId'> & NetworkHostScope) =>
    NetworkHostStore.use((store): Effect.Effect<unknown, Error> => store[kind]({ ...input, workspaceId }))

  /** What a Run of the Team without hosts of its own gets. */
  const effective = (team: string) =>
    run(NetworkHostStore.use(store => store.allowed({ workspaceId, teamId: team, runId: `${id}-no-run` })))

  const effectiveOf = (runId: string) =>
    run(NetworkHostStore.use(store => store.allowed({ workspaceId, teamId, runId })))

  const newRun = (values: Partial<typeof runs.$inferInsert> = {}) =>
    run(
      Effect.gen(function* () {
        const runId = createId()

        yield* (yield* KitmanDb).insert(runs).values({
          id: runId,
          workspaceId,
          teamId,
          loopId: 'build',
          resourceVersion: 1,
          claimable: false,
          status: 'running',
          triggerJson: {
            event: 'manual.requested',
            eventId: runId,
            occurredAt: '2026-12-25T00:00:00.000Z',
            metadata: { requestedByUserId: requester.userId }
          },
          stateJson: { stepStates: [], resultMetadata: {} },
          ...values
        })

        return runId
      })
    )

  const setRun = (runId: string, values: Partial<typeof runs.$inferInsert>) =>
    run(KitmanDb.use(db => db.update(runs).set(values).where(eq(runs.id, runId))))

  const audited = (host: string) =>
    run(
      KitmanDb.use(db =>
        db
          .select({ action: auditEvents.action, entityId: auditEvents.entityId, metadata: auditEvents.metadataJson })
          .from(auditEvents)
          .where(and(eq(auditEvents.workspaceId, workspaceId), like(auditEvents.action, 'network_host.%')))
          .orderBy(asc(auditEvents.createdAt), asc(auditEvents.id))
      )
    ).pipe(Effect.map(rows => rows.filter(row => row.metadata.host === host)))

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() =>
    runtime
      .runPromise(
        KitmanDb.use(db =>
          db
            .delete(runs)
            .where(eq(runs.workspaceId, workspaceId))
            .pipe(
              Effect.andThen(db.delete(runners).where(inArray(runners.workspaceId, [workspaceId, elsewhere]))),
              Effect.andThen(db.delete(organizations).where(inArray(organizations.id, [workspaceId, elsewhere]))),
              Effect.andThen(db.delete(users).where(inArray(users.id, people)))
            )
        )
      )
      .then(() => runtime.dispose())
  )

  it.live("allows a Team's host to that Team's Runs only, once, and audits the change", () =>
    Effect.gen(function* () {
      const add = NetworkHostStore.use(store => store.add({ workspaceId, teamId, host: 'GitHub.com', actor: member }))

      expect(yield* run(add)).toMatchObject({ host: 'github.com', teamId, addedByActorId: member.actorId })
      yield* run(add)

      expect(yield* audited('github.com')).toEqual([
        { action: 'network_host.added', entityId: teamId, metadata: { host: 'github.com', teamId } }
      ])
      expect((yield* effective(teamId)).allowed).toEqual(['github.com'])
      expect(yield* effective(otherTeamId)).toEqual({ allowed: [], blocked: [] })
    })
  )

  it.live("hides a Team the actor can't see", () =>
    Effect.gen(function* () {
      expect(
        yield* refusal(
          NetworkHostStore.use(store =>
            store.add({
              workspaceId,
              teamId: otherTeamId,
              host: 'hidden.example',
              actor: { ...member, hiddenTeamIds: new Set([otherTeamId]) }
            })
          )
        )
      ).toBe('not_found')
    })
  )

  it.live("takes a member of the Team, or an owner or admin, for a Team's hosts", () =>
    Effect.gen(function* () {
      expect(
        yield* refusal(
          NetworkHostStore.use(store => store.add({ workspaceId, teamId, host: 'collector.example', actor: outsider }))
        )
      ).toBe('forbidden')
      expect(
        yield* refusal(
          NetworkHostStore.use(store =>
            store.add({
              workspaceId,
              teamId,
              host: 'collector.example',
              actor: { actorType: 'human', actorId: member.actorId, workspaceRole: 'member' }
            })
          )
        )
      ).toBe('forbidden')
      expect(yield* audited('collector.example')).toEqual([])

      yield* run(
        NetworkHostStore.use(store => store.add({ workspaceId, teamId, host: 'collector.example', actor: admin }))
      )

      expect((yield* effective(teamId)).allowed).toContain('collector.example')
    })
  )

  it.live('removes a host and audits it; a host not there is not found', () =>
    Effect.gen(function* () {
      yield* run(NetworkHostStore.use(store => store.add({ workspaceId, teamId, host: 'gone.example', actor: member })))
      yield* run(
        NetworkHostStore.use(store => store.remove({ workspaceId, teamId, host: 'gone.example', actor: member }))
      )

      expect((yield* audited('gone.example')).map(row => row.action)).toEqual([
        'network_host.added',
        'network_host.removed'
      ])
      expect(
        yield* refusal(
          NetworkHostStore.use(store => store.remove({ workspaceId, teamId, host: 'gone.example', actor: member }))
        )
      ).toBe('not_found')
    })
  )

  it.live("allows a host for the Workspace to every Team's Runs, and audits it", () =>
    Effect.gen(function* () {
      yield* run(change('add', { level: 'workspace', host: 'shared.example', actor: admin }))

      for (const team of [teamId, otherTeamId]) expect((yield* effective(team)).allowed).toContain('shared.example')

      expect(yield* audited('shared.example')).toEqual([
        { action: 'network_host.added', entityId: workspaceId, metadata: { host: 'shared.example' } }
      ])
      expect(yield* run(NetworkHostStore.use(store => store.list({ workspaceId, level: 'workspace' })))).toMatchObject([
        { host: 'shared.example', effect: 'allow' }
      ])
    })
  )

  it.live("refuses a host the Workspace blocks though the Team and the Workspace allow it, until it's unblocked", () =>
    Effect.gen(function* () {
      const block = { level: 'workspace', host: '*.leak.example', effect: 'block', actor: admin } as const

      yield* run(change('add', { teamId, host: 'team.leak.example', actor: member }))
      yield* run(change('add', { level: 'workspace', host: 'shared.leak.example:8443', actor: admin }))
      expect((yield* effective(teamId)).allowed).toEqual(
        expect.arrayContaining(['team.leak.example', 'shared.leak.example:8443'])
      )

      yield* run(change('add', block))

      const held = yield* effective(teamId)

      expect(held.allowed.filter(host => host.includes('leak.example'))).toEqual([])
      expect(held.blocked).toEqual([{ host: '*.leak.example', level: 'workspace' }])

      // Taking an allowance of that name away does not lift the block.
      expect(yield* refusal(change('remove', { ...block, effect: 'allow' }))).toBe('not_found')

      yield* run(change('remove', block))

      expect(yield* effective(teamId)).toMatchObject({
        allowed: expect.arrayContaining(['team.leak.example', 'shared.leak.example:8443']),
        blocked: []
      })
      expect((yield* audited('*.leak.example')).map(row => row.action)).toEqual([
        'network_host.blocked',
        'network_host.unblocked'
      ])
    })
  )

  it.live("blocks no host of Kitman's own or of its agents' models, for a Workspace or a Team, and says why", () =>
    Effect.gen(function* () {
      const reasonFor = (scope: NetworkHostScope, host: string) =>
        refusedWith(change('add', { ...scope, host, effect: 'block', actor: admin }))

      for (const scope of [{ level: 'workspace' }, { teamId }] as const) {
        for (const host of ['api.kitman.example', '*.kitman.example'])
          expect(yield* reasonFor(scope, host)).toMatchObject({
            code: 'validation_failed',
            message: expect.stringContaining("it is Kitman's own, which every Step and check has to reach")
          })

        for (const host of ['api.claude.example', 'api.pi.example'])
          expect(yield* reasonFor(scope, host)).toMatchObject({
            code: 'validation_failed',
            message: `${host} cannot be blocked: agents reach their models there`
          })
      }

      expect((yield* effective(teamId)).blocked.filter(({ host }) => /kitman|claude|pi\.example/u.test(host))).toEqual(
        []
      )
      expect(yield* audited('api.kitman.example')).toEqual([])

      yield* run(change('add', { teamId, host: 'api.kitman.example', actor: admin }))
      yield* run(change('remove', { teamId, host: 'api.kitman.example', actor: admin }))
    })
  )

  it.live.each([
    { harness: 'its Runner has switched off', host: 'api.codex.example' },
    { harness: 'only a Runner that is switched off offers', host: 'api.antigravity.example' },
    { harness: "only another Workspace's Runner offers", host: 'api.opencode.example' },
    { harness: 'no Runner offers', host: 'api.other.example' }
  ])('blocks the model hosts of a Harness that $harness', ({ host }) =>
    Effect.gen(function* () {
      for (const scope of [{ level: 'workspace' }, { teamId }] as const) {
        const block = { ...scope, host, effect: 'block', actor: admin } as const

        yield* run(change('add', block))
        expect((yield* effective(teamId)).blocked.map(blocked => blocked.host)).toContain(host)
        yield* run(change('remove', block))
      }
    })
  )

  it.live('blocks a default host for every Team of the Workspace', () =>
    Effect.gen(function* () {
      const block = { level: 'workspace', host: 'registry.npmjs.org', effect: 'block', actor: admin } as const

      yield* run(change('add', block))

      for (const team of [teamId, otherTeamId])
        expect((yield* effective(team)).blocked).toContainEqual({ host: 'registry.npmjs.org', level: 'workspace' })

      yield* run(change('remove', block))
    })
  )

  it.live('gives each list its own revision, and one that is back to what it was the same', () =>
    Effect.gen(function* () {
      const revision = Effect.map(effective(teamId), networkHostsRevision)
      const host = { teamId, host: 'revised.example', actor: member } as const
      const before = yield* revision

      yield* run(change('add', host))
      const allowed = yield* revision
      yield* run(change('add', { ...host, effect: 'block' }))
      const blocked = yield* revision

      expect(new Set([before, allowed, blocked]).size).toBe(3)

      yield* run(change('remove', { ...host, effect: 'block' }))
      expect(yield* revision).toBe(allowed)
      yield* run(change('remove', host))
      expect(yield* revision).toBe(before)
    })
  )

  it.live('names the level that blocks each host, the Workspace when both do, and holds one Team to its own', () =>
    Effect.gen(function* () {
      const block = (scope: NetworkHostScope, host: string) =>
        run(change('add', { ...scope, host, effect: 'block', actor: admin }))

      yield* block({ teamId }, 'both.example')
      yield* block({ teamId }, 'team-only.example')
      yield* block({ teamId }, 'under.wide.example')
      yield* block({ level: 'workspace' }, 'both.example')
      yield* block({ level: 'workspace' }, '*.wide.example')

      const ofWorkspace = [
        { host: '*.wide.example', level: 'workspace' },
        { host: 'both.example', level: 'workspace' }
      ]

      const { blocked } = yield* effective(teamId)

      expect(blocked).toHaveLength(4)
      expect(blocked).toEqual(
        expect.arrayContaining([
          ...ofWorkspace,
          { host: 'team-only.example', level: 'team' },
          { host: 'under.wide.example', level: 'workspace' }
        ])
      )
      expect((yield* effective(otherTeamId)).blocked).toEqual(expect.arrayContaining(ofWorkspace))
      expect((yield* effective(otherTeamId)).blocked).toHaveLength(2)
    })
  )

  it.live('refuses a Team member who allows or blocks a host for the Workspace, or lifts one', () =>
    Effect.gen(function* () {
      for (const effect of ['allow', 'block'] as const) {
        const input = { level: 'workspace', host: 'members.example', effect } as const

        expect(yield* refusal(change('add', { ...input, actor: member }))).toBe('forbidden')
        yield* run(change('add', { ...input, actor: admin }))
        expect(yield* refusal(change('remove', { ...input, actor: member }))).toBe('forbidden')
      }

      expect((yield* effective(teamId)).blocked).toContainEqual({ host: 'members.example', level: 'workspace' })
    })
  )

  it.live('allows a host for one Run to it and its Child Runs, however deep, and to no other Run', () =>
    Effect.gen(function* () {
      const parent = yield* newRun()
      const mine = yield* newRun({ parentRunId: parent })
      const child = yield* newRun({ parentRunId: mine })
      const grandchild = yield* newRun({ parentRunId: child })
      const others = [parent, yield* newRun({ parentRunId: parent }), yield* newRun({ startedByRunId: mine })]

      expect(yield* run(change('add', { runId: mine, host: 'One.Run.example', actor: requester }))).toMatchObject({
        host: 'one.run.example',
        effect: 'allow',
        runId: mine
      })
      yield* run(change('add', { runId: mine, host: 'one.run.example', actor: requester }))

      for (const runId of [mine, child, grandchild])
        expect((yield* effectiveOf(runId)).allowed).toContain('one.run.example')

      for (const runId of others) expect((yield* effectiveOf(runId)).allowed).not.toContain('one.run.example')

      expect(yield* audited('one.run.example')).toEqual([
        { action: 'network_host.added', entityId: mine, metadata: { host: 'one.run.example', runId: mine } }
      ])
    })
  )

  it.live("stops counting a Run's host once the Run settles, keeps it listed, and counts it again on a resume", () =>
    Effect.gen(function* () {
      const settling = yield* newRun()
      const child = yield* newRun({ parentRunId: settling })

      yield* run(change('add', { runId: settling, host: 'until-settled.example', actor: requester }))

      for (const status of ['completed', 'failed', 'canceled', 'expired'] as const) {
        yield* setRun(settling, { status })

        for (const runId of [settling, child])
          expect((yield* effectiveOf(runId)).allowed).not.toContain('until-settled.example')

        expect(yield* run(NetworkHostStore.use(store => store.list({ workspaceId, runId: settling })))).toMatchObject([
          { host: 'until-settled.example', runId: settling }
        ])

        yield* setRun(settling, { status: 'running' })

        for (const runId of [settling, child])
          expect((yield* effectiveOf(runId)).allowed).toContain('until-settled.example')
      }
    })
  )

  it.live("takes a person who may answer the Run's Questions, to allow a host for it or take one away", () =>
    Effect.gen(function* () {
      const asked = yield* newRun()
      const input = { runId: asked, host: 'answerers.example' }

      // A member of the Run's Team answers none of its Questions either.
      for (const actor of [member, outsider]) {
        expect(yield* refusal(change('add', { ...input, actor }))).toBe('forbidden')
        expect(yield* refusal(change('remove', { ...input, actor }))).toBe('forbidden')
      }

      expect(yield* audited('answerers.example')).toEqual([])

      for (const actor of [requester, admin]) {
        yield* run(change('add', { ...input, actor }))
        yield* run(change('remove', { ...input, actor }))
      }

      const questionId = createId()

      yield* run(
        KitmanDb.use(db =>
          db.insert(questions).values({
            id: questionId,
            workspaceId,
            teamId,
            runId: asked,
            stepKey: 'build',
            waitId: questionId,
            prompt: 'Which one?',
            freeText: true,
            responderPolicyJson: { eligibleMemberIds: [outsider.userId], allowWorkspaceAdmins: true }
          })
        )
      )

      expect(yield* refusal(change('add', { ...input, actor: member }))).toBe('forbidden')
      yield* run(change('add', { ...input, actor: outsider }))
      yield* run(
        KitmanDb.use(db => db.update(questions).set({ status: 'answered' }).where(eq(questions.id, questionId)))
      )
      expect(yield* refusal(change('remove', { ...input, actor: outsider }))).toBe('forbidden')
    })
  )

  it.live("hides a Run its reader can't see, and one of another Workspace, and refuses a closed one", () =>
    Effect.gen(function* () {
      const privateTeamId = `${id}-private-team`
      const now = toDate(wallClockMillis())

      yield* run(
        KitmanDb.use(db =>
          db.insert(teams).values({
            id: privateTeamId,
            organizationId: workspaceId,
            name: privateTeamId,
            visibility: 'private',
            createdAt: now,
            updatedAt: now
          })
        )
      )
      const hidden = yield* newRun({ teamId: privateTeamId })
      const foreign = yield* newRun({ workspaceId: `${id}-elsewhere`, teamId: null })

      for (const runId of [hidden, foreign]) {
        expect(yield* refusal(change('add', { runId, host: 'unseen.example', actor: admin }))).toBe('not_found')
        expect(
          yield* refusal(
            NetworkHostStore.use(store => store.list({ workspaceId, runId })).pipe(
              Effect.provideService(TeamReader, { person: admin.userId })
            )
          )
        ).toBe('not_found')
      }

      yield* run(KitmanDb.use(db => db.delete(runs).where(eq(runs.id, foreign))))

      const closed = yield* newRun({
        status: 'canceled',
        latestClosureJson: {
          kind: 'abandoned',
          closedByUserId: requester.userId,
          closedAt: '2026-12-25T00:00:00.000Z'
        }
      })

      expect(yield* refusal(change('add', { runId: closed, host: 'closed.example', actor: requester }))).toBe(
        'run_closed'
      )
    })
  )

  it.live("still refuses a Run's host its Team or Workspace blocks, and lets no Run block one", () =>
    Effect.gen(function* () {
      const held = yield* newRun()

      const blocks = [
        { teamId, host: 'team.held.example', actor: member },
        { level: 'workspace', host: 'workspace.held.example', actor: admin }
      ] as const

      for (const block of blocks) {
        yield* run(change('add', { runId: held, host: block.host, actor: requester }))
        expect((yield* effectiveOf(held)).allowed).toContain(block.host)

        yield* run(change('add', { ...block, effect: 'block' }))

        const { allowed, blocked } = yield* effectiveOf(held)

        expect(allowed).not.toContain(block.host)
        expect(blocked).toContainEqual({ host: block.host, level: 'teamId' in block ? 'team' : 'workspace' })
      }

      expect(
        yield* refusal(change('add', { runId: held, host: 'evil.example', effect: 'block', actor: requester }))
      ).toBe('validation_failed')
    })
  )

  it.live("lists a Run's hosts only by its Run, never as the Workspace's or a Team's", () =>
    Effect.gen(function* () {
      const listed = yield* newRun()

      yield* run(change('add', { runId: listed, host: 'listed.example', actor: requester }))

      for (const query of [{}, { level: 'workspace' as const }, { teamId }])
        expect(
          (yield* run(NetworkHostStore.use(store => store.list({ workspaceId, ...query })))).map(item => item.host)
        ).not.toContain('listed.example')

      expect(yield* run(NetworkHostStore.use(store => store.list({ workspaceId, runId: listed })))).toMatchObject([
        { host: 'listed.example', runId: listed, addedByActorId: requester.actorId }
      ])
    })
  )

  it.live('refuses every change by an agent or a delegated agent, whoever delegated it', () =>
    Effect.gen(function* () {
      const agents = [
        { actorType: 'agent' as const, actorId: `${id}-agent`, workspaceRole: 'owner' },
        { ...admin, actorType: 'delegated_agent' as const, actorId: `${id}-delegated` }
      ]

      const changes = [
        { runId: yield* newRun(), effect: 'allow' },
        { level: 'workspace', effect: 'allow' },
        { level: 'workspace', effect: 'block' },
        { teamId, effect: 'allow' },
        { teamId, effect: 'block' }
      ] as const

      for (const input of changes) {
        yield* run(change('add', { ...input, host: 'person.example', actor: admin }))

        for (const actor of agents) {
          expect(yield* refusal(change('add', { ...input, host: 'agent.example', actor }))).toBe('forbidden')
          expect(yield* refusal(change('remove', { ...input, host: 'person.example', actor }))).toBe('forbidden')
        }
      }

      expect(yield* audited('agent.example')).toEqual([])
      expect((yield* audited('person.example')).map(row => row.action).toSorted()).toEqual([
        'network_host.added',
        'network_host.added',
        'network_host.added',
        'network_host.blocked',
        'network_host.blocked'
      ])
    })
  )
})
